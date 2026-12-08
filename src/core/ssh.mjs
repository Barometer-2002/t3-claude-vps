import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const socksHelper = fileURLToPath(new URL('./socks-connect.mjs', import.meta.url));
export const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
export const remotePath = value => value === '~' ? '"$HOME"' : value.startsWith('~/')
  ? '"$HOME"/' + shellQuote(value.slice(2)) : shellQuote(value);

const safe = value => {
  if (typeof value !== 'string' || !/^[\w.:%@][\w.:%@-]*$/.test(value)) throw new Error('Unsafe SSH route value');
  return value;
};

export function validSocksHost(host) {
  if (typeof host !== 'string' || !host.length || host.length > 253 || /[^A-Za-z0-9.:-]/.test(host)) return false;
  return Boolean(isIP(host)) || host.replace(/\.$/, '').split('.').every(part => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(part));
}

function proxyCommandPath(file) {
  if (!path.isAbsolute(file) || /["'%!$&`|<>^\x00-\x1f]/.test(file)) throw new Error('Unsafe ProxyCommand executable or helper path');
  return '"' + file + '"';
}

export function normalizeSshRoutes(routes, sshHost) {
  if (routes === undefined) return undefined;
  if (!Array.isArray(routes)) throw new Error('SSH routes must be an array');
  return routes.map(route => {
    if (typeof route === 'string') return safe(route);
    if (!route || typeof route !== 'object' || Array.isArray(route)) throw new Error('Invalid SSH route');
    const host = route.host ?? route.target ?? sshHost ?? route.proxy?.hostname;
    return { ...route, kind: route.kind ?? route.proxy?.type ?? 'direct', host: safe(host) };
  });
}

function validPort(raw) {
  if (!/^\d{1,5}$/.test(String(raw))) return null;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

// Parses `<remotePort>:<localPort>`, `<remotePort>:<localHost>:<localPort>`, or
// `127.0.0.1:<remotePort>:<localHost>:<localPort>` into a loopback-bound SSH `-R` spec.
export function parsePortForward(spec) {
  if (typeof spec !== 'string' || !spec.trim() || /[\s\0]/.test(spec)) {
    throw new Error(`Invalid port forward specification: ${spec}`);
  }
  const value = spec.trim().startsWith('127.0.0.1:') ? spec.trim().slice('127.0.0.1:'.length) : spec.trim();
  let remotePortRaw, localHost, localPortRaw;
  const ipv6Match = /^(\d{1,5}):\[([0-9a-fA-F:]+)\]:(\d{1,5})$/.exec(value);
  if (ipv6Match) {
    [, remotePortRaw, localHost, localPortRaw] = ipv6Match;
  } else {
    const parts = value.split(':');
    if (parts.length === 2) [remotePortRaw, localPortRaw] = parts, localHost = '127.0.0.1';
    else if (parts.length === 3) [remotePortRaw, localHost, localPortRaw] = parts;
    else throw new Error(`Invalid port forward specification: ${spec}`);
  }
  const remotePort = validPort(remotePortRaw);
  const localPort = validPort(localPortRaw);
  if (!remotePort || !localPort || !validSocksHost(localHost)) {
    throw new Error(`Invalid port forward specification: ${spec}`);
  }
  const formattedHost = localHost.includes(':') ? `[${localHost}]` : localHost;
  return {
    remotePort,
    localHost,
    localPort,
    spec: `127.0.0.1:${remotePort}:${formattedHost}:${localPort}`,
  };
}

function buildTransportOptions(route, options = {}, { portFlag = '-p' } = {}) {
  const normalized = typeof route === 'string' ? { kind: 'direct', host: route } : route;
  const kind = normalized.kind ?? normalized.proxy?.type ?? 'direct';
  const args = ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${Number(options.connectTimeout ?? 10)}`, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4'];
  if (kind === 'socks5') {
    const proxy = normalized.proxy;
    if (normalized.username || normalized.password || proxy?.username || proxy?.password) throw new Error('SOCKS5 authentication is not supported');
    const host = normalized.proxyHost ?? proxy?.host;
    const port = Number(normalized.proxyPort ?? proxy?.port ?? 1080);
    if (!validSocksHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SOCKS5 endpoint');
    const command = [proxyCommandPath(process.execPath), proxyCommandPath(socksHelper), host, port, '"%h"', '%p'];
    args.push('-o', `ProxyCommand=${command.join(' ')}`);
  } else if (kind === 'cloudflared') {
    const endpoint = normalized.proxy?.hostname;
    if (endpoint !== undefined && !validSocksHost(endpoint)) throw new Error('Invalid cloudflared endpoint');
    const binary = normalized.proxy?.executable ? proxyCommandPath(normalized.proxy.executable) : 'cloudflared';
    args.push('-o', `ProxyCommand=${binary} access ssh --hostname ${endpoint ?? '%h'}`);
  } else if (kind !== 'direct') throw new Error('Unsupported SSH route');
  else if (normalized.direct === true) args.push('-o', 'ProxyCommand=none');
  if (normalized.port) args.push(portFlag, String(normalized.port));
  if (normalized.identity ?? normalized.identityFile) args.push('-i', String(normalized.identity ?? normalized.identityFile));
  if (normalized.extraArgs) args.push(...normalized.extraArgs);
  const host = safe(normalized.host ?? normalized.target);
  const destination = normalized.user ? `${safe(normalized.user)}@${host}` : host;
  return { args, destination };
}

export function buildSshArgs(route, remoteCmd, options = {}) {
  const { args, destination } = buildTransportOptions(route, options, { portFlag: '-p' });
  const forwards = Array.isArray(options.remoteForwards) ? options.remoteForwards : [];
  if (forwards.length) {
    args.push('-o', 'ExitOnForwardFailure=yes');
    for (const item of forwards) {
      const parsed = typeof item === 'string' ? parsePortForward(item) : parsePortForward(`${item.remotePort}:${item.localHost ?? '127.0.0.1'}:${item.localPort}`);
      args.push('-R', parsed.spec);
    }
  }
  if (options.tty) args.push('-tt');
  if (options.noCommand) args.push('-N');
  args.push(destination);
  if (!options.noCommand && remoteCmd !== undefined) args.push(remoteCmd);
  return args;
}

// Verifies on the Linux VPS (/proc/net/tcp & tcp6) that every reverse-forwarded port listens on a loopback
// address only. Any other listener (a wildcard from sshd `GatewayPorts yes`, or a specific public address),
// a port with no visible loopback listener, and any other situation where this cannot be verified end the
// session before the local port is exposed.
export function buildLoopbackCheckCommand(remotePorts = []) {
  const ports = [...new Set(remotePorts.filter(p => Number.isInteger(p) && p >= 1 && p <= 65535))];
  if (!ports.length) return '';
  const hexPorts = ports.map(p => p.toString(16).toUpperCase().padStart(4, '0')).join(',');
  // IPv4 loopback is 127.x.x.x (last hex byte 7F in little-endian), IPv6 loopback is ::1 or its IPv4-mapped form.
  const program = 'BEGIN{n=split(ports,w,",");for(i=1;i<=n;i++)want[w[i]]=1} '
    + 'FNR>1&&$4=="0A"{split($2,a,":");if(!(a[2] in want))next;h=a[1];'
    + 'lb=(length(h)==8)?(substr(h,7,2)=="7F"):(h=="00000000000000000000000001000000"'
    + '||(substr(h,1,24)=="0000000000000000FFFF0000"&&substr(h,31,2)=="7F"));'
    + 'if(lb)seen[a[2]]=1;else print h":"a[2]} '
    + 'END{for(p in want)if(!(p in seen))print "no-loopback-listener:"p}';
  const unverifiable = 'claude-vps: cannot verify that the reverse-forwarded ports are loopback-only; refusing to expose local port';
  return [
    `if ! command -v awk >/dev/null 2>&1 || [ ! -r /proc/net/tcp ]; then echo "${unverifiable}" >&2; exit 1; fi`,
    `_cvps_bad=$(awk -v ports=${hexPorts} '${program}' /proc/net/tcp $([ -r /proc/net/tcp6 ] && echo /proc/net/tcp6) 2>/dev/null) || { echo "${unverifiable}" >&2; exit 1; }`,
    'if [ -n "$_cvps_bad" ]; then echo "claude-vps: a reverse-forwarded port is not listening on loopback only ($_cvps_bad; '
      + 'check VPS sshd GatewayPorts); refusing to expose local port" >&2; exit 1; fi',
  ].join('; ');
}

export function classifySshFailure(stderrText, exitCode) {
  const s = String(stderrText ?? '').toLowerCase();
  if (/permission denied|authentication failed|too many authentication failures/.test(s)) return 'auth-failed';
  if (/host key verification failed|remote host identification has changed|host key is not trusted/.test(s)) return 'host-key-failed';
  if (/could not resolve hostname|name or service not known|temporary failure in name resolution/.test(s)) return 'dns-failed';
  if (/connection refused/.test(s)) return 'connection-refused';
  if (/timed out|connection timeout/.test(s)) return 'connection-timeout';
  if (/cloudflared|cloudflare access/.test(s)) return 'cloudflared-error';
  if (/proxycommand|proxy error|socks5?\s*(?:proxy|connect|error)|socks-connect|^socks_[a-z_0-9]+\s*$/m.test(s)) return 'proxy-error';
  if (/network is unreachable|no route to host/.test(s)) return 'network-unreachable';
  return exitCode && exitCode !== 255 ? 'remote-command-failed' : 'unknown';
}

const abortError = () => Object.assign(new Error('SSH operation aborted'), { name: 'AbortError' });

export async function openSshSession(config, remoteCmd, options = {}) {
  const routes = normalizeSshRoutes(config.sshRoutes, config.sshHost);
  const spawnImpl = options.spawnImpl ?? spawn;
  let multiplexed;
  const canMux = !options.remoteForwards?.length || options.muxRemoteCommand !== undefined;
  if (canMux && config.sshMux === true && config.configPath && !options.disableMux && !options.spawnImpl && !options.signal?.aborted) {
    const { trySpawnViaMux } = await import('./ssh-mux.mjs');
    multiplexed = await trySpawnViaMux(config, options.muxRemoteCommand ?? remoteCmd, { timeoutMs: options.muxTimeoutMs ?? 10000 });
    if (options.signal?.aborted) { multiplexed?.kill(); throw abortError(); }
  }
  let lastError;
  const attempts = (routes?.length ? routes : [config.sshHost]).map(route => ({ route }));
  if (multiplexed) attempts.unshift({ route: multiplexed.muxRoute, muxChild: multiplexed });
  for (const { route, muxChild } of attempts) {
    if (options.signal?.aborted) throw abortError();
    options.onRouteAttempt?.(route);
    const child = muxChild ?? spawnImpl(options.sshPath ?? config.sshPath ?? config.sshExecutable ?? 'ssh',
      buildSshArgs(route, remoteCmd, options), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: options.env });
    let stderr = '', settled = false;
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-65536); });
    const closed = new Promise(resolve => {
      child.once('error', () => { if (!settled) { settled = true; resolve({ code: null, signal: null, category: 'unknown', unexpected: true }); } });
      child.once('close', (code, signal) => { if (!settled) { settled = true; resolve({ code, signal, category: code === 0 ? null : classifySshFailure(stderr, code), unexpected: code !== 0 || !!signal }); } });
    });
    const abort = () => child.kill();
    options.signal?.addEventListener('abort', abort, { once: true });
    closed.then(() => options.signal?.removeEventListener('abort', abort));
    const handle = { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, route,
      transport: muxChild ? 'mux' : 'ssh', pid: child.pid, kill: () => child.kill(), closed };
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
  const routes = normalizeSshRoutes(config.sshRoutes, config.sshHost);
  const spawnImpl = options.spawnImpl ?? spawn;
  const limit = options.maxOutputBytes ?? 1024 * 1024;
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timer = setTimeout(abort, options.timeout ?? 10000);
  let lastResult = null;
  try {
    for (const route of routes?.length ? routes : [config.sshHost]) {
      if (controller.signal.aborted) throw abortError();
      options.onRouteAttempt?.(route);
      const child = spawnImpl(options.sshPath ?? config.sshPath ?? config.sshExecutable ?? 'ssh',
        buildSshArgs(route, remoteCmd, options), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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

// Wait for the remote shell before sending a body. Route failover is confined to
// startup, since a disconnect after stdin is sent cannot confirm the outcome.
export async function runSshInput(config, remoteCmd, body, { timeout = 30000, maxOutputBytes = 65536, ...options } = {}) {
  const marker = 'claude-vps-input-ready';
  const signal = AbortSignal.timeout(timeout);
  const session = await openSshSession(config, `printf '%s\\n' '${marker}'; ${remoteCmd}`, {
    sshPath: config.sshPath ?? config.sshExecutable, ...options, signal,
    readyCheck: handle => new Promise((resolve, reject) => {
      let prefix = '';
      function receive(chunk) {
        prefix += chunk.toString();
        if (!prefix.includes('\n') && prefix.length <= marker.length + 1) return;
        handle.stdout.pause();
        handle.stdout.off('data', receive);
        if (prefix.trim() === marker) resolve(true);
        else reject(new Error('Unexpected output before the VPS accepted input'));
      }
      handle.stdout.on('data', receive);
      void handle.closed.then(() => handle.stdout.off('data', receive));
    }),
  });
  const chunks = [];
  let size = 0, overflow = false;
  session.stdout.on('data', chunk => {
    size += chunk.length;
    if (size > maxOutputBytes) { overflow = true; session.kill(); }
    else chunks.push(chunk);
  });
  session.stdout.resume();
  const input = Buffer.isBuffer(body) ? body : Buffer.from(body);
  async function* blocks() {
    for (let offset = 0; offset < input.length; offset += 32768) yield input.subarray(offset, offset + 32768);
  }
  const sent = pipeline(Readable.from(blocks()), session.stdin).then(() => true, () => {
    session.kill();
    return false;
  });
  const result = await session.closed;
  const bodyWritten = await sent;
  if (overflow) throw new Error('VPS response exceeds the size limit');
  if (signal.aborted) throw new Error('VPS operation timed out after input was sent; remote outcome is unknown');
  if (!bodyWritten && result.code === 0) throw new Error('VPS command closed before accepting the full request');
  return { ...result, route: session.route, stdout: Buffer.concat(chunks).toString('utf8') };
}
