import { spawn } from 'node:child_process';

const safe = value => {
  const s = String(value);
  if (!/^[\w.:%@/\\-]+$/.test(s)) throw new Error('Unsafe SSH route value');
  return s;
};

export function buildSshArgs(route, remoteCmd, options = {}) {
  if (typeof route === 'string') route = { kind: 'direct', host: route };
  const kind = route.kind ?? 'direct';
  const args = ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${Number(options.connectTimeout ?? 10)}`, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4'];
  if (kind === 'socks5') {
    if (route.username || route.password) throw new Error('SOCKS credentials are not supported');
    const host = safe(route.proxyHost ?? route.proxy?.host);
    const port = Number(route.proxyPort ?? route.proxy?.port ?? 1080);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid proxy port');
    args.push('-o', `ProxyCommand=nc -X 5 -x ${host}:${port} %h %p`);
  } else if (kind === 'cloudflared') {
    args.push('-o', 'ProxyCommand=cloudflared access ssh --hostname %h');
  } else if (kind !== 'direct') throw new Error('Unsupported SSH route');
  if (route.port) args.push('-p', String(route.port));
  if (route.identity ?? route.identityFile) args.push('-i', String(route.identity ?? route.identityFile));
  if (route.extraArgs) args.push(...route.extraArgs);
  const host = safe(route.host ?? route.target);
  args.push(route.user ? `${safe(route.user)}@${host}` : host, remoteCmd);
  return args;
}

export function classifySshFailure(stderrText, exitCode) {
  const s = String(stderrText ?? '').toLowerCase();
  if (/permission denied|authentication failed|too many authentication failures/.test(s)) return 'auth-failed';
  if (/host key verification failed|remote host identification has changed|host key is not trusted/.test(s)) return 'host-key-failed';
  if (/could not resolve hostname|name or service not known|temporary failure in name resolution/.test(s)) return 'dns-failed';
  if (/connection refused/.test(s)) return 'connection-refused';
  if (/timed out|connection timeout/.test(s)) return 'connection-timeout';
  if (/cloudflared|cloudflare access/.test(s)) return 'cloudflared-error';
  if (/proxycommand|proxy error|socks/.test(s)) return 'proxy-error';
  if (/network is unreachable|no route to host/.test(s)) return 'network-unreachable';
  return exitCode && exitCode !== 255 ? 'remote-command-failed' : 'unknown';
}

const abortError = () => Object.assign(new Error('SSH operation aborted'), { name: 'AbortError' });

export async function openSshSession(config, remoteCmd, options = {}) {
  const routes = config.sshRoutes?.length ? config.sshRoutes : [config.sshHost];
  const spawnImpl = options.spawnImpl ?? spawn;
  let lastError;
  for (const route of routes) {
    if (options.signal?.aborted) throw abortError();
    options.onRouteAttempt?.(route);
    const child = spawnImpl(options.sshPath ?? 'ssh', buildSshArgs(route, remoteCmd, options), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '', settled = false;
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-65536); });
    const closed = new Promise(resolve => {
      child.once('error', () => { if (!settled) { settled = true; resolve({ code: null, signal: null, category: 'unknown', unexpected: true }); } });
      child.once('close', (code, signal) => { if (!settled) { settled = true; resolve({ code, signal, category: code === 0 ? null : classifySshFailure(stderr, code), unexpected: code !== 0 || !!signal }); } });
    });
    const abort = () => child.kill();
    options.signal?.addEventListener('abort', abort, { once: true });
    closed.then(() => options.signal?.removeEventListener('abort', abort));
    const handle = { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, route, pid: child.pid, kill: () => child.kill(), closed };
    try {
      const ready = options.readyCheck ? Promise.resolve().then(() => options.readyCheck(handle)) : new Promise(resolve => setTimeout(() => resolve(true), options.startupGraceMs ?? 100));
      const outcome = await Promise.race([ready.then(value => ({ ready: value })), closed.then(result => ({ result }))]);
      if (options.signal?.aborted) throw abortError();
      if (outcome.ready) return handle;
      child.kill();
      lastError = new Error(`SSH startup failed: ${outcome.result?.category ?? 'readiness failed'}`);
    } catch (error) {
      child.kill();
      if (options.signal?.aborted || error.name === 'AbortError') throw abortError();
      lastError = error;
    }
  }
  throw lastError ?? new Error('No SSH routes configured');
}

export async function runSshOneShot(config, remoteCmd, options = {}) {
  const routes = config.sshRoutes?.length ? config.sshRoutes : [config.sshHost];
  const spawnImpl = options.spawnImpl ?? spawn;
  const limit = options.maxOutputBytes ?? 1024 * 1024;
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timer = setTimeout(abort, options.timeout ?? 10000);
  let lastResult = null;
  try {
    for (const route of routes) {
      if (controller.signal.aborted) throw abortError();
      options.onRouteAttempt?.(route);
      const child = spawnImpl(options.sshPath ?? 'ssh', buildSshArgs(route, remoteCmd, options), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '', stderr = '', settled = false;
      child.stdout?.on('data', c => { stdout = (stdout + c.toString()).slice(0, limit); });
      child.stderr?.on('data', c => { stderr = (stderr + c.toString()).slice(0, limit); });
      const onAbort = () => child.kill();
      controller.signal.addEventListener('abort', onAbort, { once: true });
      const result = await new Promise(resolve => {
        child.once('error', () => { if (!settled) { settled = true; resolve({ code: 255, signal: null, category: 'unknown', unexpected: true }); } });
        child.once('close', (code, signal) => { if (!settled) { settled = true; resolve({ code, signal, category: code === 0 ? null : classifySshFailure(stderr, code), unexpected: code !== 0 || !!signal }); } });
      });
      controller.signal.removeEventListener('abort', onAbort);
      if (controller.signal.aborted) throw abortError();
      lastResult = { ...result, route, stdout, stderr };
      // Only OpenSSH transport failure (exit code 255, before remote command ran) may safely fail over.
      if (result.code !== 255) return lastResult;
    }
    return lastResult;
  } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); }
}
