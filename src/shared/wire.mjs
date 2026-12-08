export const PROTOCOL_VERSION = 3;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const ErrorCode = Object.freeze(Object.fromEntries([
  'FRAME_TOO_LARGE', 'INVALID_FRAME', 'BACKPRESSURE_EXCEEDED', 'PROTOCOL_MISMATCH',
  'STREAM_CLOSED', 'INVALID_ARGUMENT', 'NOT_FOUND', 'CONFLICT', 'PATH_OUTSIDE_PROJECT',
  'TIMEOUT', 'CANCELLED', 'UNSUPPORTED_CLI_VERSION', 'UNAVAILABLE', 'INTERNAL_ERROR',
].map(code => [code, code])));

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

export function createFrameWriter(stream, options = {}) {
  const { maxFrameBytes = MAX_FRAME_BYTES, maxQueuedBytes = MAX_FRAME_BYTES * 2, onError = () => {} } = options;
  let queue = [], queuedBytes = 0, busy = false, ending = false, closed = false, failed = false;
  const fail = err => {
    if (failed) return;
    failed = true; closed = true; queue = []; queuedBytes = 0;
    onError(err);
  };
  stream.on('error', fail);
  stream.on('close', () => { if (!closed && !stream.writableFinished) fail(error(ErrorCode.STREAM_CLOSED, 'Stream closed')); else closed = true; });
  function pump() {
    if (busy || failed) return;
    if (!queue.length) {
      if (ending && !closed) { closed = true; stream.end(); }
      return;
    }
    const item = queue.shift(); busy = true;
    let callbackDone = false, drained = false, returned = false;
    const next = () => {
      if (!returned || !callbackDone || !drained || failed) return;
      busy = false; queuedBytes -= item.length; pump();
    };
    try {
      const writable = stream.write(item, err => {
        if (err) { fail(err); return; }
        callbackDone = true; next();
      });
      drained = writable;
      if (!writable) stream.once('drain', () => { drained = true; next(); });
      returned = true; next();
    } catch (err) { fail(err); }
  }
  return {
    send(frame) {
      if (ending || closed || failed || stream.destroyed || stream.writableEnded) throw error(ErrorCode.STREAM_CLOSED, 'Stream closed');
      let json;
      try { json = JSON.stringify(frame); } catch { throw error(ErrorCode.INVALID_FRAME, 'Frame is not JSON serializable'); }
      if (json === undefined) throw error(ErrorCode.INVALID_FRAME, 'Frame is not JSON serializable');
      const bytes = Buffer.from(json + '\n');
      if (bytes.length - 1 > maxFrameBytes) throw error(ErrorCode.FRAME_TOO_LARGE, 'Frame exceeds limit');
      if (queuedBytes + bytes.length > maxQueuedBytes) throw error(ErrorCode.BACKPRESSURE_EXCEEDED, 'Queue exceeds limit');
      queuedBytes += bytes.length; queue.push(bytes); pump();
    },
    end() { if (!ending && !closed) { ending = true; pump(); } },
    get closed() { return closed; },
    get queuedBytes() { return queuedBytes; },
  };
}

export function readFrames(stream, onFrame, options = {}) {
  const { maxFrameBytes = MAX_FRAME_BYTES, onError = () => {}, onEnd = () => {} } = options;
  let parts = [], length = 0, stopped = false;
  const fail = err => { if (!stopped) { stopped = true; parts = []; stream.pause(); onError(err); } };
  stream.on('error', fail);
  stream.on('data', chunk => {
    if (stopped) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < data.length) {
      const newline = data.indexOf(10, start);
      const end = newline < 0 ? data.length : newline;
      const size = end - start;
      if (length + size > maxFrameBytes) { fail(error(ErrorCode.FRAME_TOO_LARGE, 'Frame exceeds limit')); return; }
      if (size) { parts.push(data.subarray(start, end)); length += size; }
      if (newline < 0) return;
      if (length) {
        let frame;
        try { frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, length))); }
        catch { fail(error(ErrorCode.INVALID_FRAME, 'Invalid JSON or UTF-8')); return; }
        parts = []; length = 0;
        onFrame(frame);
        if (stopped) return;
      }
      start = newline + 1;
    }
  });
  stream.on('end', () => {
    if (stopped) return;
    if (length) { fail(error(ErrorCode.INVALID_FRAME, 'Unterminated frame')); return; }
    stopped = true; onEnd();
  });
}

export function createHandshakeFrame({ role, version = PROTOCOL_VERSION, cliVersion, capabilities } = {}) {
  return { type: 'handshake', role, version, cliVersion, capabilities };
}

export function validateHandshake(frame, { expectedVersion = PROTOCOL_VERSION } = {}) {
  if (!frame || frame.type !== 'handshake' || !Number.isInteger(frame.version) || typeof frame.role !== 'string' || !frame.role) throw error(ErrorCode.INVALID_FRAME, 'Invalid handshake');
  if (frame.version !== expectedVersion) throw error(ErrorCode.PROTOCOL_MISMATCH, 'Protocol version mismatch');
  return frame;
}
