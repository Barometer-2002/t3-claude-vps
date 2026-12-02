import { spawn } from 'node:child_process';
import { JsonWriter, readJsonLines } from './transport-streams.mjs';

const MAX_ACTIVE_CHANNELS = 64;
const channels = new Map();
let shuttingDown = false;

const writer = new JsonWriter(process.stdout, {
  onError: () => shutdown(1),
});

function send(frame) {
  if (shuttingDown) return;
  try {
    writer.send(frame);
  } catch {
    shutdown(1);
  }
}

function signalProcessGroup(child, signal) {
  if (!child) return;
  if (process.platform !== 'win32' && Number.isSafeInteger(child.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to direct child signal if process group already gone.
    }
  }
  try {
    child.kill(signal);
  } catch {}
}

function killChannel(id, signal = 'SIGTERM') {
  const entry = channels.get(id);
  if (!entry || entry.exited) return;
  signalProcessGroup(entry.child, signal);
  if (!entry.killTimer) {
    entry.killTimer = setTimeout(() => {
      if (!entry.exited) {
        signalProcessGroup(entry.child, 'SIGKILL');
      }
    }, 1200);
    entry.killTimer.unref();
  }
}

let shutdownExitCode = 0;
let shutdownTimer = null;

function maybeFinishShutdown() {
  if (!shuttingDown || channels.size > 0) return;
  if (shutdownTimer) clearTimeout(shutdownTimer);
  process.exit(shutdownExitCode);
}

function isProcessGroupAlive(pid) {
  if (process.platform === 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function cleanupChannel(id) {
  const entry = channels.get(id);
  if (!entry) return;
  entry.exited = true;
  if (entry.killTimer) clearTimeout(entry.killTimer);
  if (isProcessGroupAlive(entry.child?.pid)) {
    signalProcessGroup(entry.child, 'SIGKILL');
  }
  channels.delete(id);
  maybeFinishShutdown();
}

function openChannel(frame) {
  if (shuttingDown) {
    send({ type: 'error', id: frame?.id ?? '', message: 'SSH mux server is shutting down' });
    send({ type: 'exit', id: frame?.id ?? '', code: 1, signal: null });
    return;
  }
  const { id, command, stdinClosed = false } = frame;
  if (typeof id !== 'string' || !id || typeof command !== 'string' || !command.trim()) {
    send({ type: 'error', id: id ?? '', message: 'Invalid mux open request' });
    send({ type: 'exit', id: id ?? '', code: 2, signal: null });
    return;
  }
  if (channels.has(id)) {
    send({ type: 'error', id, message: 'Duplicate mux channel ID' });
    return;
  }
  if (channels.size >= MAX_ACTIVE_CHANNELS) {
    send({ type: 'error', id, message: 'SSH mux server channel limit reached' });
    send({ type: 'exit', id, code: 1, signal: null });
    return;
  }

  let child;
  try {
    child = spawn('bash', ['-c', command], {
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    send({ type: 'error', id, message: err?.message ?? 'Failed to spawn remote command' });
    send({ type: 'exit', id, code: 127, signal: null });
    return;
  }

  const entry = { child, exited: false, killTimer: null };
  channels.set(id, entry);

  child.stdin.on('error', () => {});
  if (stdinClosed) {
    try { child.stdin.end(); } catch {}
  }

  child.stdout.on('data', chunk => {
    if (!chunk || !chunk.length) return;
    send({ type: 'stdout', id, b64: Buffer.from(chunk).toString('base64') });
  });

  child.stderr.on('data', chunk => {
    if (!chunk || !chunk.length) return;
    send({ type: 'stderr', id, b64: Buffer.from(chunk).toString('base64') });
  });

  child.on('error', err => {
    cleanupChannel(id);
    send({ type: 'error', id, message: err?.message ?? 'Remote command spawn error' });
    send({ type: 'exit', id, code: 127, signal: null });
  });

  child.on('close', (code, signal) => {
    cleanupChannel(id);
    send({ type: 'exit', id, code: code ?? (signal ? 128 : 0), signal: signal ?? null });
  });
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownExitCode = exitCode;
  if (channels.size === 0) {
    process.exit(exitCode);
    return;
  }
  for (const id of [...channels.keys()]) {
    killChannel(id, 'SIGTERM');
  }
  shutdownTimer = setTimeout(() => {
    for (const entry of channels.values()) {
      signalProcessGroup(entry.child, 'SIGKILL');
    }
    setTimeout(() => process.exit(exitCode), 200).unref();
  }, 2200);
  shutdownTimer.unref();
}

send({ type: 'mux_ready', version: 1, pid: process.pid });

readJsonLines(process.stdin, frame => {
  if (!frame || typeof frame !== 'object') return;
  if (frame.type === 'ping') {
    send({ type: 'pong', id: frame.id ?? null });
    return;
  }
  if (frame.type === 'open') {
    openChannel(frame);
    return;
  }
  if (frame.type === 'stdin' && typeof frame.id === 'string' && typeof frame.b64 === 'string') {
    const entry = channels.get(frame.id);
    if (entry && !entry.exited && !entry.child.stdin.destroyed) {
      try { entry.child.stdin.write(Buffer.from(frame.b64, 'base64')); } catch {}
    }
    return;
  }
  if (frame.type === 'stdin_end' && typeof frame.id === 'string') {
    const entry = channels.get(frame.id);
    if (entry && !entry.exited && !entry.child.stdin.destroyed) {
      try { entry.child.stdin.end(); } catch {}
    }
    return;
  }
  if (frame.type === 'kill' && typeof frame.id === 'string') {
    killChannel(frame.id, typeof frame.signal === 'string' ? frame.signal : 'SIGTERM');
    return;
  }
  if (frame.type === 'shutdown') {
    shutdown(0);
  }
}, {
  onEnd: () => shutdown(0),
  onError: () => shutdown(1),
});

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
