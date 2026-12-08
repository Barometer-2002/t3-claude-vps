import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { replaceFile } from './atomic-file.mjs';
import { loadBridgeConfig } from './config.mjs';
import { openSshSession, remotePath } from './ssh.mjs';
import { launchDetachedNode } from './detached-node.mjs';
import { JsonWriter, readJsonLines } from '../shared/mux-streams.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PROTOCOL = 2;
const BUILD = 'ssh-mux-v2-route';
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const AUTH_TIMEOUT_MS = 5_000;
const MAX_MUX_SOCKETS = 64;
const MAX_PREAUTH_BYTES = 16 * 1024;
const MAX_POSTAUTH_LINE_BYTES = 16 * 1024 * 1024;
const MAX_SOCKET_BACKLOG_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_LINES = 256;
const NONCE_RE = /^[a-f0-9]{32,64}$/;
const HEX_RE = /^[a-f0-9]+$/i;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const unavailableUntilByKey = new Map();

function computeServerProof(token, nonce) {
  return createHmac('sha256', token).update(`ssh-mux-server:${nonce}`).digest('hex');
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.length || a.length !== b.length) return false;
  if (!HEX_RE.test(a) || !HEX_RE.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function notDispatchedError(message, extra = {}) {
  return Object.assign(new Error(message), { notDispatched: true, ...extra });
}

export function isSshMuxEnabled(config = null, env = process.env) {
  return env?.CLAUDE_VPS_SSH_MUX !== '0' && config?.sshMux === true;
}

export function muxKeyForConfig(config = {}) {
  const routesSig = JSON.stringify(config.sshRoutes ?? null);
  const raw = [
    BUILD,
    os.homedir().toLowerCase(),
    here.toLowerCase(),
    String(config.sshHost ?? ''),
    String(config.remoteRoot ?? ''),
    routesSig,
    String(config.sshPath ?? ''),
    String(config.remoteNode ?? ''),
    String(config.stateDir ?? ''),
  ].join('\n');
  return createHash('sha256').update(raw).digest('hex').slice(0, 20);
}

export function muxEndpointFor(config = {}, { runtimeContextDir = path.join(config.stateDir ?? here, 'mux') } = {}) {
  const key = muxKeyForConfig(config);
  const descriptor = path.join(runtimeContextDir, `ssh-mux-v2-${key}.json`);
  const pipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\claude-vps-ssh-mux-v2-${key}`
    : path.join(os.tmpdir(), `claude-vps-ssh-mux-v2-${key}.sock`);
  return { key, descriptor, pipe };
}

function cleanDaemonEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/TOKEN|SECRET|API_KEY|ANTHROPIC|CLAUDE_CODE|CODEXHOST_RUNTIME/i.test(key)) delete env[key];
  }
  return env;
}

async function readDescriptor(descriptor) {
  const parsed = JSON.parse(await fs.readFile(descriptor, 'utf8'));
  if (!parsed || parsed.protocol !== PROTOCOL || parsed.build !== BUILD || typeof parsed.pipe !== 'string' || typeof parsed.token !== 'string' || parsed.token.length !== 64) {
    throw notDispatchedError('Invalid SSH mux descriptor');
  }
  return parsed;
}

function writeJsonLine(socket, payload) {
  if (!socket || socket.destroyed) return false;
  if (socket.writableLength > MAX_SOCKET_BACKLOG_BYTES) {
    socket.destroy();
    return false;
  }
  try {
    socket.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

export async function muxControlRequest(action, {
  config = null,
  endpoint = null,
  timeoutMs = 5000,
} = {}) {
  const ep = endpoint ?? muxEndpointFor(config ?? (await loadBridgeConfig()));
  const desc = await readDescriptor(ep.descriptor);
  if (desc.pipe !== ep.pipe) throw notDispatchedError('SSH mux pipe identity mismatch');
  const nonce = randomBytes(16).toString('hex');
  const expectedProof = computeServerProof(desc.token, nonce);

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(ep.pipe);
    let buf = '';
    let verifiedServer = false;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      socket.destroy();
      finish(notDispatchedError(`SSH mux ${action} timed out`));
    }, timeoutMs);

    socket.once('connect', () => {
      writeJsonLine(socket, { hello: BUILD, nonce });
    });

    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (buf.length > 65536) {
        socket.destroy();
        finish(notDispatchedError('SSH mux reply too large'));
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          socket.destroy();
          finish(notDispatchedError(`Invalid SSH mux reply: ${err.message}`));
          return;
        }
        if (!verifiedServer) {
          if (msg?.hello !== BUILD || !constantTimeHexEqual(msg?.serverProof, expectedProof)) {
            socket.destroy();
            finish(notDispatchedError('SSH mux server identity verification failed'));
            return;
          }
          verifiedServer = true;
          writeJsonLine(socket, { token: desc.token, action });
          continue;
        }
        socket.end();
        if (msg?.ok) finish(null, msg);
        else finish(notDispatchedError(msg?.error || `SSH mux ${action} failed`));
        return;
      }
    });
    socket.once('error', err => finish(notDispatchedError(err?.message || 'SSH mux socket error', { code: err?.code })));
    socket.once('close', () => finish(notDispatchedError('SSH mux closed before reply')));
  });
}

export async function muxStatus(options = {}) {
  try {
    return await muxControlRequest('ping', options);
  } catch (err) {
    return { ok: false, running: false, error: err?.message ?? 'SSH mux not running' };
  }
}

export async function stopMux(options = {}) {
  try {
    return await muxControlRequest('stop', options);
  } catch {
    return { ok: true, stopped: false };
  }
}

async function defaultSpawnUpstream(config) {
  const script = config.remoteRoot.replace(/\/+$/, '') + '/current/ssh-mux-server.mjs';
  const command = `exec ${remotePath(config.remoteNode ?? 'node')} ${remotePath(script)}`;
  const listeners = { onFrame: null, onClose: null };
  let reader;
  const startup = new AbortController();
  const timer = setTimeout(() => startup.abort(), DEFAULT_CONNECT_TIMEOUT_MS);
  const child = await openSshSession(config, command, {
    disableMux: true, connectTimeout: 12, env: cleanDaemonEnv(),
    signal: startup.signal,
    readyCheck: handle => new Promise((resolve, reject) => {
      let ready = false;
      const attemptReader = readJsonLines(handle.stdout, frame => {
        if (!ready) {
          if (frame?.type !== 'mux_ready') return reject(new Error('VPS SSH mux handshake was invalid'));
          ready = true;
          resolve(true);
        } else listeners.onFrame?.(frame);
      }, { onError: reject, onEnd: () => { if (!ready) reject(new Error('VPS SSH mux closed before readiness')); } });
      reader = attemptReader;
      void handle.closed.then(() => { if (!ready) attemptReader.dispose(); });
    }),
  }).finally(() => clearTimeout(timer));
  void child.closed.then(result => listeners.onClose?.(`SSH mux upstream exited (${result.category ?? result.code})`));
  return {
    child, reader, writer: new JsonWriter(child.stdin, { onError: () => child.kill() }),
    route: child.route,
    routeName: typeof child.route === 'string' ? child.route : child.route?.name ?? child.route?.host,
    setHandlers(onFrame, onClose) { listeners.onFrame = onFrame; listeners.onClose = onClose; },
  };
}

export async function startMuxServer({
  config = null,
  endpoint = null,
  idleMs = Number(process.env.CLAUDE_VPS_SSH_MUX_IDLE_MS) || DEFAULT_IDLE_MS,
  spawnUpstream = defaultSpawnUpstream,
} = {}) {
  const effectiveConfig = config ?? await loadBridgeConfig();
  const ep = endpoint ?? muxEndpointFor(effectiveConfig);
  const token = randomBytes(32).toString('hex');
  const activeChannels = new Map();
  const activeSockets = new Set();
  let upstream = null;
  let upstreamConnecting = null;
  let lastActivity = Date.now();
  let closed = false;

  const dropUpstream = reason => {
    const current = upstream;
    upstream = null;
    if (current) {
      try { current.reader?.dispose?.(); } catch {}
      try { current.writer?.dispose?.(); } catch {}
      try { current.child?.kill?.(); } catch {}
    }
    for (const [id, ch] of [...activeChannels.entries()]) {
      activeChannels.delete(id);
      writeJsonLine(ch.socket, { type: 'error', message: reason || 'SSH mux upstream disconnected' });
      writeJsonLine(ch.socket, { type: 'exit', code: 255, signal: null });
      ch.socket.end();
    }
  };

  async function ensureUpstream() {
    if (upstream) return upstream;
    if (!upstreamConnecting) {
      upstreamConnecting = Promise.resolve()
        .then(() => spawnUpstream(effectiveConfig))
        .then(conn => {
          if (closed) {
            try { conn.child?.kill?.(); } catch {}
            throw new Error('SSH mux server is closing');
          }
          upstream = conn;
          conn.setHandlers(
            frame => {
              lastActivity = Date.now();
              if (!frame || typeof frame !== 'object' || typeof frame.id !== 'string') return;
              const ch = activeChannels.get(frame.id);
              if (!ch) return;
              writeJsonLine(ch.socket, frame);
              if (frame.type === 'exit') {
                activeChannels.delete(frame.id);
                ch.socket.end();
              }
            },
            reason => {
              if (upstream === conn) dropUpstream(reason);
            },
          );
          return conn;
        })
        .finally(() => {
          upstreamConnecting = null;
        });
    }
    return upstreamConnecting;
  }

  function closeServer() {
    if (closed) return;
    closed = true;
    clearInterval(idleTimer);
    const hadUpstream = Boolean(upstream);
    if (upstream) {
      try { upstream.writer.send({ type: 'shutdown' }); } catch {}
    }
    for (const s of [...activeSockets]) {
      try { s.destroy(); } catch {}
    }
    activeSockets.clear();
    server.close();
    void fs.rm(ep.descriptor, { force: true }).catch(() => {});
    if (process.platform !== 'win32') {
      void fs.rm(ep.pipe, { force: true }).catch(() => {});
    }
    if (hadUpstream) {
      setTimeout(() => dropUpstream('SSH mux server stopped'), 200).unref();
    } else {
      dropUpstream('SSH mux server stopped');
    }
  }

  const server = net.createServer(socket => {
    socket.on('error', () => {});
    if (closed || activeSockets.size >= MAX_MUX_SOCKETS) {
      socket.destroy();
      return;
    }
    activeSockets.add(socket);

    let stage = 'hello'; // 'hello' -> 'auth' -> 'stream'
    let channelId = null;
    let clientClosed = false;
    let buffer = '';

    const authTimer = setTimeout(() => {
      if (stage !== 'stream') socket.destroy();
    }, AUTH_TIMEOUT_MS);
    authTimer.unref();

    const handleClientLine = async line => {
      if (clientClosed || socket.destroyed || !line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      lastActivity = Date.now();

      if (stage === 'hello') {
        if (msg?.hello !== BUILD || typeof msg?.nonce !== 'string' || !NONCE_RE.test(msg.nonce)) {
          socket.destroy();
          return;
        }
        stage = 'auth';
        writeJsonLine(socket, {
          hello: BUILD,
          serverProof: computeServerProof(token, msg.nonce),
          pid: process.pid,
          protocol: PROTOCOL,
          build: BUILD,
        });
        return;
      }

      if (stage === 'auth') {
        if (!constantTimeHexEqual(msg?.token, token)) {
          writeJsonLine(socket, { ok: false, notDispatched: true, error: 'SSH mux authentication failed' });
          socket.end();
          return;
        }
        clearTimeout(authTimer);
        stage = 'stream';
        if (msg.action === 'ping') {
          writeJsonLine(socket, {
            ok: true,
            running: true,
            pid: process.pid,
            protocol: PROTOCOL,
            build: BUILD,
            connected: Boolean(upstream),
            route: upstream?.routeName ?? null,
            activeChannels: activeChannels.size,
          });
          socket.end();
          return;
        }
        if (msg.action === 'stop') {
          writeJsonLine(socket, { ok: true, stopped: true });
          socket.end();
          setImmediate(closeServer);
          return;
        }
        if (msg.action === 'open') {
          if (typeof msg.command !== 'string' || !msg.command.trim()) {
            writeJsonLine(socket, { ok: false, notDispatched: true, error: 'Missing remote command' });
            socket.end();
            return;
          }
          let conn;
          try {
            conn = await ensureUpstream();
          } catch (err) {
            if (!clientClosed && !socket.destroyed) {
              writeJsonLine(socket, {
                ok: false,
                unavailable: true,
                notDispatched: true,
                error: err?.message ?? 'SSH mux upstream unavailable',
                sshFailure: err?.sshFailure ?? null,
              });
              socket.end();
            }
            return;
          }
          // Re-check client liveness after awaiting upstream connect so we never launch
          // a remote command for a client that already timed out or disconnected.
          if (clientClosed || socket.destroyed || closed || upstream !== conn) {
            return;
          }
          channelId = randomUUID();
          activeChannels.set(channelId, { socket });
          try {
            conn.writer.send({
              type: 'open',
              id: channelId,
              command: msg.command,
              stdinClosed: Boolean(msg.stdinClosed),
            });
          } catch (err) {
            activeChannels.delete(channelId);
            writeJsonLine(socket, { ok: false, notDispatched: false, error: err?.message ?? 'Failed to send mux open' });
            socket.end();
            return;
          }
          writeJsonLine(socket, { ok: true, id: channelId, route: conn.route ?? null });
          return;
        }
        writeJsonLine(socket, { ok: false, notDispatched: true, error: `Unsupported SSH mux action: ${msg.action}` });
        socket.end();
        return;
      }

      if (!channelId || !upstream) return;
      if (msg.type === 'stdin' && typeof msg.b64 === 'string') {
        try { upstream.writer.send({ type: 'stdin', id: channelId, b64: msg.b64 }); } catch {}
      } else if (msg.type === 'stdin_end') {
        try { upstream.writer.send({ type: 'stdin_end', id: channelId }); } catch {}
      } else if (msg.type === 'kill') {
        try { upstream.writer.send({ type: 'kill', id: channelId, signal: msg.signal }); } catch {}
      }
    };

    let lineChain = Promise.resolve();
    let pendingLines = 0;
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const maxBuf = stage === 'stream' ? MAX_POSTAUTH_LINE_BYTES : MAX_PREAUTH_BYTES;
      if (buffer.length > maxBuf) {
        socket.destroy();
        return;
      }
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        pendingLines += 1;
        if (pendingLines > MAX_PENDING_LINES) {
          socket.destroy();
          return;
        }
        lineChain = lineChain
          .then(() => handleClientLine(line))
          .catch(() => { socket.destroy(); })
          .finally(() => { pendingLines -= 1; });
      }
    });

    socket.once('close', () => {
      clientClosed = true;
      clearTimeout(authTimer);
      activeSockets.delete(socket);
      if (channelId && activeChannels.has(channelId)) {
        activeChannels.delete(channelId);
        if (upstream) {
          try { upstream.writer.send({ type: 'kill', id: channelId, signal: 'SIGTERM' }); } catch {}
        }
      }
    });
  });

  if (process.platform !== 'win32') {
    await fs.rm(ep.pipe, { force: true }).catch(() => {});
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(ep.pipe, resolve);
  });

  await fs.mkdir(path.dirname(ep.descriptor), { recursive: true, mode: 0o700 });
  const temp = `${ep.descriptor}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify({
    pipe: ep.pipe,
    token,
    pid: process.pid,
    protocol: PROTOCOL,
    build: BUILD,
  }), { mode: 0o600 });
  await replaceFile(temp, ep.descriptor);

  const idleTimer = setInterval(() => {
    if (activeChannels.size === 0 && activeSockets.size === 0 && Date.now() - lastActivity > idleMs) {
      closeServer();
    }
  }, Math.min(30_000, Math.max(250, Math.floor(idleMs / 2))));
  idleTimer.unref();

  return {
    endpoint: ep,
    close: closeServer,
    server,
  };
}

const daemonStartPromises = new Map();

async function ensureMuxDaemon(config, endpoint) {
  try {
    const ping = await muxControlRequest('ping', { config, endpoint, timeoutMs: 2000 });
    if (ping?.ok) return endpoint;
  } catch {
    // Need to launch daemon.
  }
  const existing = daemonStartPromises.get(endpoint.key);
  if (existing) return existing;
  const starting = (async () => {
    const serveArgs = [fileURLToPath(import.meta.url), '--serve'];
    if (config.configPath) serveArgs.push('--config', config.configPath);
    if (process.env.CLAUDE_VPS_SSH_MUX_IDLE_MS) {
      serveArgs.push('--idle-ms', process.env.CLAUDE_VPS_SSH_MUX_IDLE_MS);
    }
    await launchDetachedNode(serveArgs, { cwd: here, env: cleanDaemonEnv() });
    let lastErr;
    for (let i = 0; i < 30; i++) {
      await sleep(120);
      try {
        const ping = await muxControlRequest('ping', { config, endpoint, timeoutMs: 1500 });
        if (ping?.ok) return endpoint;
      } catch (err) {
        lastErr = err;
      }
    }
    throw notDispatchedError(`SSH mux daemon failed to start: ${lastErr?.message ?? 'no reply'}`);
  })().finally(() => {
    daemonStartPromises.delete(endpoint.key);
  });
  daemonStartPromises.set(endpoint.key, starting);
  return starting;
}

/**
 * Open a multiplexed remote command stream over the local Windows SSH mux daemon.
 * Errors before open dispatch carry `notDispatched: true`; post-open uncertain failures
 * carry `notDispatched: false` and `code: 'OUTCOME_UNKNOWN'` so callers never replay.
 */
export async function openMuxChannel(config, remoteCmd, {
  stdinClosed = false,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  endpoint = null,
  autoStart = true,
} = {}) {
  const ep = endpoint ?? muxEndpointFor(config);
  if (autoStart) {
    try {
      await ensureMuxDaemon(config, ep);
    } catch (err) {
      throw err?.notDispatched === true ? err : notDispatchedError(err?.message ?? 'SSH mux daemon unavailable', { code: err?.code });
    }
  }
  let desc;
  try {
    desc = await readDescriptor(ep.descriptor);
  } catch (err) {
    throw notDispatchedError(`SSH mux descriptor unavailable: ${err?.message ?? err}`, { code: err?.code });
  }
  if (desc.pipe !== ep.pipe) throw notDispatchedError('SSH mux pipe identity mismatch');
  const nonce = randomBytes(16).toString('hex');
  const expectedProof = computeServerProof(desc.token, nonce);

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(ep.pipe);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let verifiedServer = false;
    let openSent = false;
    let opened = false;
    let settled = false;
    let delivered = false;
    let exited = false;
    let exitCode = null;
    let pendingExit = null;
    let pendingError = null;
    let buffer = '';

    const proc = new EventEmitter();
    proc.pid = desc.pid ?? 0;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.mux = true;
    proc.killed = false;
    Object.defineProperty(proc, 'exitCode', { get: () => exitCode });

    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        if (exited || pendingExit || socket.destroyed) {
          callback();
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        writeJsonLine(socket, { type: 'stdin', b64: buf.toString('base64') });
        callback();
      },
      final(callback) {
        if (!exited && !pendingExit && !socket.destroyed) {
          writeJsonLine(socket, { type: 'stdin_end' });
        }
        callback();
      },
    });
    stdin.on('error', () => {});
    proc.stdin = stdin;

    proc.kill = (signal = 'SIGTERM') => {
      proc.killed = true;
      if (!exited && !pendingExit && !socket.destroyed) {
        writeJsonLine(socket, { type: 'kill', signal });
      }
      return true;
    };

    const emitExit = (code, signal = null) => {
      if (exited) return;
      exited = true;
      exitCode = code;
      stdout.end();
      stderr.end();
      stdin.destroy();
      proc.emit('exit', code, signal);
      proc.emit('close', code, signal);
    };

    const finishExit = (code, signal = null) => {
      if (exited || pendingExit) return;
      if (!delivered) {
        pendingExit = { code, signal };
        return;
      }
      emitExit(code, signal);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (openSent) {
        reject(Object.assign(new Error('SSH mux channel open timed out after dispatch; remote outcome is unknown and was not replayed'), {
          code: 'OUTCOME_UNKNOWN',
          notDispatched: false,
        }));
      } else {
        reject(notDispatchedError('SSH mux handshake timed out before open dispatch', { code: 'HANDSHAKE_TIMEOUT' }));
      }
    }, timeoutMs);

    socket.once('connect', () => {
      writeJsonLine(socket, { hello: BUILD, nonce });
    });

    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_POSTAUTH_LINE_BYTES) {
        clearTimeout(timer);
        socket.destroy();
        if (!settled) {
          settled = true;
          reject(Object.assign(new Error('SSH mux response exceeded maximum frame size'), {
            code: openSent ? 'OUTCOME_UNKNOWN' : 'INVALID_FRAME',
            notDispatched: !openSent,
          }));
        } else if (!exited) {
          finishExit(255, null);
        }
        return;
      }
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (!verifiedServer) {
          if (frame?.hello !== BUILD || !constantTimeHexEqual(frame?.serverProof, expectedProof)) {
            clearTimeout(timer);
            settled = true;
            socket.destroy();
            reject(notDispatchedError('SSH mux server identity verification failed'));
            return;
          }
          verifiedServer = true;
          openSent = true;
          writeJsonLine(socket, {
            token: desc.token,
            action: 'open',
            command: remoteCmd,
            stdinClosed,
          });
          continue;
        }
        if (!opened) {
          clearTimeout(timer);
          if (!frame?.ok) {
            settled = true;
            socket.destroy();
            const confirmedNotDispatched = frame?.notDispatched === true;
            reject(Object.assign(new Error(frame?.error || 'SSH mux open rejected'), {
              unavailable: Boolean(frame?.unavailable),
              notDispatched: confirmedNotDispatched,
              code: confirmedNotDispatched ? 'MUX_UNAVAILABLE' : 'OUTCOME_UNKNOWN',
              sshFailure: frame?.sshFailure ?? null,
            }));
            return;
          }
          opened = true;
          settled = true;
          proc.muxChannelId = frame.id;
          proc.muxRoute = frame.route ?? null;
          resolve(proc);
          setImmediate(() => {
            delivered = true;
            if (pendingError) {
              const err = pendingError;
              pendingError = null;
              proc.emit('error', err);
            }
            if (pendingExit) {
              const { code, signal } = pendingExit;
              pendingExit = null;
              emitExit(code, signal);
            }
          });
          continue;
        }
        if (frame.type === 'stdout' && typeof frame.b64 === 'string') {
          stdout.write(Buffer.from(frame.b64, 'base64'));
        } else if (frame.type === 'stderr' && typeof frame.b64 === 'string') {
          stderr.write(Buffer.from(frame.b64, 'base64'));
        } else if (frame.type === 'error' && typeof frame.message === 'string') {
          stderr.write(`${frame.message}\n`);
        } else if (frame.type === 'exit') {
          finishExit(typeof frame.code === 'number' ? frame.code : 0, frame.signal ?? null);
          socket.end();
        }
      }
    });

    socket.once('error', err => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        if (openSent) {
          reject(Object.assign(new Error(`SSH mux transport failed after open dispatch (${err?.message || 'error'}); outcome unknown`), {
            code: 'OUTCOME_UNKNOWN',
            notDispatched: false,
          }));
        } else {
          reject(notDispatchedError(err?.message || 'SSH mux connect error', { code: err?.code }));
        }
      } else if (!exited) {
        if (!delivered) pendingError = err;
        else proc.emit('error', err);
        finishExit(255, null);
      }
    });

    socket.once('close', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        if (openSent) {
          reject(Object.assign(new Error('SSH mux closed after open dispatch; remote outcome is unknown and was not replayed'), {
            code: 'OUTCOME_UNKNOWN',
            notDispatched: false,
          }));
        } else {
          reject(notDispatchedError('SSH mux closed before open dispatch'));
        }
      } else if (!exited) {
        finishExit(255, null);
      }
    });
  });
}

/**
 * Best-effort multiplexed remote spawn with strict non-replay fallback.
 * Returns null ONLY when confirmed not dispatched (safe to fall back to direct SSH).
 * Throws OUTCOME_UNKNOWN if open was already dispatched and outcome is uncertain.
 */
export async function trySpawnViaMux(config, remoteCmd, {
  stdinClosed = false,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  env = process.env,
  endpoint = null,
  autoStart = true,
  cooldownMs = DEFAULT_COOLDOWN_MS,
} = {}) {
  if (!isSshMuxEnabled(config, env)) return null;
  const ep = endpoint ?? muxEndpointFor(config);
  const blockedUntil = unavailableUntilByKey.get(ep.key) ?? 0;
  if (Date.now() < blockedUntil) return null;
  try {
    return await openMuxChannel(config, remoteCmd, { stdinClosed, timeoutMs, endpoint: ep, autoStart });
  } catch (err) {
    if (err?.notDispatched === true) {
      if (err?.unavailable || err?.code === 'HANDSHAKE_TIMEOUT') {
        unavailableUntilByKey.set(ep.key, Date.now() + cooldownMs);
      }
      return null;
    }
    throw err;
  }
}

export function resetMuxCooldown() {
  unavailableUntilByKey.clear();
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  if (process.argv[2] === '--serve') {
    const cfgIdx = process.argv.indexOf('--config');
    if (cfgIdx >= 0 && process.argv[cfgIdx + 1]) {
      process.env.CLAUDE_VPS_CONFIG = process.argv[cfgIdx + 1];
    }
    const idleIdx = process.argv.indexOf('--idle-ms');
    const idleOverride = idleIdx >= 0 && Number.isFinite(Number(process.argv[idleIdx + 1])) && Number(process.argv[idleIdx + 1]) > 0
      ? Number(process.argv[idleIdx + 1])
      : undefined;
    await startMuxServer(idleOverride ? { idleMs: idleOverride } : {});
  } else if (process.argv[2] === '--stop') {
    console.log(JSON.stringify(await stopMux()));
  } else {
    console.log(JSON.stringify(await muxStatus()));
  }
}
