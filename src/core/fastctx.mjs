import { spawn } from 'node:child_process';
import { existsSync as fsExistsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ErrorCode, MAX_FRAME_BYTES } from '../shared/wire.mjs';

const windows = process.platform === 'win32';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const RESPONSE_HEADROOM_BYTES = 256 * 1024;
export const ALLOWED_FASTCTX_TOOLS = new Set(['read', 'grep', 'glob']);

const failure = (code, message) => Object.assign(new Error(message), { code });
const invalid = message => failure(ErrorCode.INVALID_ARGUMENT, message);
const conflict = message => failure(ErrorCode.CONFLICT, message);

export const FASTCTX_TOOL_DEFS = [
  {
    name: 'read',
    uiKind: 'read',
    description: 'Read one file (text, image, or PDF) or a batch of text files from the local filesystem. Paths must be absolute. Text returns 1-based `N<tab>content` lines, as much of the file as the output budget holds. For several text files in one call, pass files=[{"path": ...}, ...] instead of file_path: one token budget, per-file problems reported inline without failing the batch, and a Partial note returns the exact files array for the next call. Images (PNG/JPG/GIF/WebP/BMP) are shown to you visually. PDFs return the selected pages\' text layer or those pages rendered as images; image mode defaults to 4 pages. view="hex" dumps any file\'s raw bytes. PDFs, images, and hex view are single-file only. Text output is always UTF-8; when auto-detection is not confident it returns an error listing candidate encodings instead of guessed text, so pass encoding only then. Text, PDF, and hex responses end with a Complete or Partial status — continue only with the exact parameters a Partial note provides.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              path: { type: 'string' },
              offset: { type: 'integer', minimum: 1 },
              limit: { type: 'integer', minimum: 1 },
              encoding: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
        offset: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1 },
        encoding: { type: 'string' },
        pages: { type: 'string', description: 'PDF pages, e.g. "1-5" or "3,8".' },
        pdf_mode: { type: 'string', enum: ['text', 'image'] },
        view: { type: 'string', enum: ['auto', 'hex'] },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'grep',
    uiKind: 'search',
    description: 'Fast regex content search (ripgrep engine; Rust regex, no lookaround). Output modes: "files_with_matches" (default, paths only), "content", "count" (total matches, not matching lines), "summary" (global totals). Respects .gitignore; searches hidden files; skips .git and binaries. Files are decoded to UTF-8 before searching; files whose encoding can\'t be determined, or that change during a directory search, are skipped and listed; a changing single-file target returns an error. Matching is line-by-line: `^` and `$` anchor line boundaries and are CRLF-aware. The last line of every successful result states Complete or Partial — continue only with the exact offset a Partial note provides; errors are self-contained.',
    inputSchema: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        glob: { type: 'string' },
        type: { type: 'string' },
        output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count', 'summary'] },
        case_insensitive: { type: 'boolean' },
        multiline: { type: 'boolean' },
        only_matching: { type: 'boolean' },
        line_numbers: { type: 'boolean' },
        context: { type: 'integer', minimum: 0 },
        before_context: { type: 'integer', minimum: 0 },
        after_context: { type: 'integer', minimum: 0 },
        head_limit: { type: 'integer', minimum: 1 },
        offset: { type: 'integer', minimum: 0 },
        encoding: { type: 'string' },
        fallback_encoding: { type: 'string' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'glob',
    uiKind: 'list',
    description: 'Find files by glob pattern, e.g. "**/*.rs" or "src/**/*.ts". Returns absolute paths sorted by path (or newest first with sort="modified"), 100 per page by default. filter_mode defaults to "project" (respects .gitignore, skips .git); "all" lists everything. Omit `path` entirely for the session working directory — never pass "null" or "undefined". The last line of every successful result states Complete or Partial — continue only with the exact offset a Partial note provides; errors are self-contained.',
    inputSchema: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        filter_mode: { type: 'string', enum: ['project', 'all'] },
        sort: { type: 'string', enum: ['path', 'modified'] },
        limit: { type: 'integer', minimum: 1 },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

function stripExtendedPrefix(value) {
  if (!windows || typeof value !== 'string') return value;
  if (/^\\\\\?\\UNC\\/i.test(value)) return '\\\\' + value.slice(8);
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

export function resolveLocalPath(baseDir, input) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) {
    throw invalid('A nonempty path is required');
  }
  const cleaned = stripExtendedPrefix(input.trim());
  if (/^[\\/]{2}[?.][\\/]/.test(cleaned)) {
    throw invalid('Device namespace paths are not supported');
  }
  const expanded = cleaned === '~'
    ? os.homedir()
    : cleaned.startsWith('~/') || cleaned.startsWith('~\\')
      ? path.join(os.homedir(), cleaned.slice(2))
      : cleaned;
  return path.resolve(baseDir, expanded);
}

export async function canonicalPathKey(baseDir, input) {
  const resolved = resolveLocalPath(baseDir, input);
  let target = resolved;
  try {
    target = stripExtendedPrefix(await fs.realpath(resolved));
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    try {
      const parentReal = stripExtendedPrefix(await fs.realpath(path.dirname(resolved)));
      target = path.join(parentReal, path.basename(resolved));
    } catch { /* parent may not exist yet for new files */ }
  }
  const normalized = path.normalize(target);
  return windows ? normalized.toLowerCase() : normalized;
}

export function createReadTracker({ baseDir }) {
  const records = new Map();

  async function statRegular(filePath) {
    try {
      const stat = await fs.stat(filePath);
      return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : null;
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
      throw error;
    }
  }

  return {
    async snapshot(input) {
      const resolved = resolveLocalPath(baseDir, input);
      const info = await statRegular(resolved);
      if (!info) return null;
      const key = await canonicalPathKey(baseDir, resolved);
      return { key, resolved, ...info };
    },
    async recordRead(input, beforeSnapshot) {
      const resolved = beforeSnapshot?.resolved ?? resolveLocalPath(baseDir, input);
      const after = await statRegular(resolved);
      if (!after) return false;
      if (beforeSnapshot && (after.mtimeMs !== beforeSnapshot.mtimeMs || after.size !== beforeSnapshot.size)) {
        return false; // File changed during read; do not record a stale snapshot.
      }
      const key = beforeSnapshot?.key ?? await canonicalPathKey(baseDir, resolved);
      records.set(key, after);
      return true;
    },
    async recordMutation(input, stat) {
      const resolved = resolveLocalPath(baseDir, input);
      const info = stat ? { mtimeMs: Number(stat.mtimeMs), size: Number(stat.size) } : await statRegular(resolved);
      if (!info) return;
      const key = await canonicalPathKey(baseDir, resolved);
      records.set(key, info);
    },
    async checkOverwrite(input) {
      const resolved = resolveLocalPath(baseDir, input);
      const current = await statRegular(resolved);
      if (!current) return { creating: true };
      const key = await canonicalPathKey(baseDir, resolved);
      const seen = records.get(key);
      if (!seen) {
        throw conflict(`Cannot overwrite existing file without reading it first: ${input}. Call read first.`);
      }
      if (seen.mtimeMs !== current.mtimeMs || seen.size !== current.size) {
        throw conflict(`File changed on disk since last read: ${input}. Call read again before overwriting.`);
      }
      return { creating: false, stat: current };
    },
    clear() {
      records.clear();
    },
  };
}

export function resolveFastctxBinary({
  fastctxPath,
  env = process.env,
  homeDir = env.USERPROFILE || os.homedir(),
  existsSync = fsExistsSync,
} = {}) {
  const explicit = fastctxPath || env.CLAUDE_VPS_FASTCTX;
  if (explicit) {
    if (!existsSync(explicit)) {
      throw failure(ErrorCode.NOT_FOUND, `Configured fastctx binary not found: ${explicit}`);
    }
    return { command: explicit, args: ['serve'], resolvedPath: explicit };
  }
  const binaryName = windows ? 'fastctx.exe' : 'fastctx';
  const candidates = [
    path.join(homeDir, '.fastctx', 'bin', binaryName),
  ];
  if (windows && env.APPDATA) {
    candidates.push(
      path.join(env.APPDATA, 'npm', 'node_modules', 'fastctx', 'node_modules', '@fastctx', 'win32-x64', 'fastctx.exe'),
      path.join(env.APPDATA, 'npm', 'node_modules', '@fastctx', 'win32-x64', 'fastctx.exe'),
    );
  }
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, binaryName));
    if (windows) candidates.push(path.join(dir, 'fastctx.cmd'));
  }
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    if (windows && candidate.toLowerCase().endsWith('.cmd')) {
      const launcher = path.join(path.dirname(candidate), 'node_modules', 'fastctx', 'launcher.js');
      if (existsSync(launcher)) {
        return { command: process.execPath, args: [launcher, 'serve'], resolvedPath: launcher };
      }
      return { command: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', candidate, 'serve'], resolvedPath: candidate };
    }
    return { command: candidate, args: ['serve'], resolvedPath: candidate };
  }
  throw failure(
    ErrorCode.NOT_FOUND,
    'fastctx binary not found. Install it with `npm install -g fastctx` or configure `fastctxPath`.',
  );
}

function extractJsonRpcId(prefixBuffer) {
  const sample = prefixBuffer.toString('utf8');
  const match = /"id"\s*:\s*(\d+|"(?:[^"\\]|\\.)*")/.exec(sample);
  if (!match) return undefined;
  try { return JSON.parse(match[1]); } catch { return undefined; }
}

function untilAbort(promise, signal) {
  if (!signal) return promise;
  let onAbort;
  return new Promise((resolve, reject) => {
    onAbort = () => reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject);
  }).finally(() => signal.removeEventListener('abort', onAbort));
}

export function createFastctxClient({
  cwd = process.cwd(),
  fastctxPath,
  env = process.env,
  homeDir = env.USERPROFILE || os.homedir(),
  spawnImpl = spawn,
  existsSync = fsExistsSync,
  discoveryTimeoutMs = 5000,
  callTimeoutMs = 60_000,
  maxFrameBytes = MAX_FRAME_BYTES,
} = {}) {
  const maxLineBytes = Math.max(1024, maxFrameBytes - RESPONSE_HEADROOM_BYTES);
  let closed = false;
  let nextId = 1;
  let state = null;
  let serverInfo = null;

  function syncRef(current) {
    const busy = current.pending.size > 0;
    const method = busy ? 'ref' : 'unref';
    current.child[method]?.();
    current.child.stdin?.[method]?.();
    current.child.stdout?.[method]?.();
    current.child.stderr?.[method]?.();
  }

  function dropState(current, reason) {
    if (state === current) state = null;
    if (current.onProcessExit) {
      process.off('exit', current.onProcessExit);
      current.onProcessExit = null;
    }
    for (const pending of current.pending.values()) {
      pending.reject(reason);
    }
    current.pending.clear();
    syncRef(current);
  }

  function startProcess() {
    const spec = resolveFastctxBinary({ fastctxPath, env, homeDir, existsSync });
    // Tool inputs are always resolved to absolute paths; run fastctx from tmpdir on Windows
    // so the long-lived child never holds a directory handle blocking worktree/temp removal.
    const childCwd = windows ? os.tmpdir() : cwd;
    const child = spawnImpl(spec.command, spec.args, {
      cwd: childCwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const onProcessExit = () => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch { /* ignore */ }
      }
    };
    process.once('exit', onProcessExit);
    const current = {
      spec,
      child,
      onProcessExit,
      pending: new Map(),
      ready: null,
      stderr: '',
      chunks: [],
      chunkBytes: 0,
      discarding: false,
      discardPrefix: Buffer.alloc(0),
      exited: new Promise(resolve => child.once('close', resolve)),
    };

    const handleLine = lineBuffer => {
      const text = lineBuffer.toString('utf8').trim();
      if (!text) return;
      let message;
      try { message = JSON.parse(text); } catch { return; }
      if (!Object.hasOwn(message, 'id')) return;
      const entry = current.pending.get(message.id);
      if (!entry) return;
      current.pending.delete(message.id);
      syncRef(current);
      if (message.error) {
        const code = message.error.code === -32602 ? ErrorCode.INVALID_ARGUMENT : ErrorCode.INTERNAL_ERROR;
        entry.reject(failure(code, message.error.message || 'fastctx tool error'));
      } else {
        entry.resolve(message.result);
      }
    };

    const rejectOversized = prefix => {
      const id = extractJsonRpcId(prefix);
      const err = invalid(
        `fastctx response exceeds the ${Math.floor(maxFrameBytes / (1024 * 1024))} MiB bridge frame budget. For text/batch/PDF, request fewer lines, fewer files, or fewer pages and retry; for a single image, downscale or compress it first.`,
      );
      if (id !== undefined && current.pending.has(id)) {
        const entry = current.pending.get(id);
        current.pending.delete(id);
        syncRef(current);
        entry.reject(err);
      } else if (current.pending.size === 1) {
        const [onlyId, entry] = current.pending.entries().next().value;
        current.pending.delete(onlyId);
        syncRef(current);
        entry.reject(err);
      }
    };

    child.stdout?.on('data', chunk => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < data.length) {
        const nl = data.indexOf(0x0a, offset);
        if (current.discarding) {
          if (current.discardPrefix.length < 512) {
            const take = data.subarray(offset, nl === -1 ? data.length : nl);
            current.discardPrefix = Buffer.concat([current.discardPrefix, take]).subarray(0, 512);
          }
          if (nl === -1) return;
          const prefix = current.discardPrefix;
          current.discarding = false;
          current.discardPrefix = Buffer.alloc(0);
          rejectOversized(prefix);
          offset = nl + 1;
          continue;
        }
        const slice = nl === -1 ? data.subarray(offset) : data.subarray(offset, nl);
        if (current.chunkBytes + slice.length > maxLineBytes) {
          const head = Buffer.concat([...current.chunks, slice.subarray(0, 512)]).subarray(0, 512);
          current.chunks = [];
          current.chunkBytes = 0;
          if (nl !== -1) {
            rejectOversized(head);
            offset = nl + 1;
            continue;
          }
          current.discarding = true;
          current.discardPrefix = head;
          return;
        }
        if (nl === -1) {
          current.chunks.push(slice);
          current.chunkBytes += slice.length;
          return;
        }
        const line = current.chunks.length ? Buffer.concat([...current.chunks, slice], current.chunkBytes + slice.length) : slice;
        current.chunks = [];
        current.chunkBytes = 0;
        handleLine(line);
        offset = nl + 1;
      }
    });

    child.stderr?.on('data', chunk => {
      current.stderr = (current.stderr + chunk.toString('utf8')).slice(-4096);
    });
    child.once('error', error => {
      dropState(current, failure(ErrorCode.UNAVAILABLE, `fastctx failed to start: ${error.message}`));
    });
    child.once('close', code => {
      const detail = current.stderr.trim();
      dropState(current, failure(ErrorCode.UNAVAILABLE, detail
        ? `fastctx exited (${code ?? 'signal'}): ${detail}`
        : `fastctx exited unexpectedly (${code ?? 'signal'}).`));
    });

    const sendRaw = payload => {
      const line = JSON.stringify(payload) + '\n';
      if (Buffer.byteLength(line) > maxLineBytes) {
        throw invalid('fastctx request exceeds the bridge frame budget.');
      }
      child.stdin.write(line);
    };

    current.sendRequest = (method, params, timeoutMs, signal) => {
      const id = nextId++;
      let timedOut = false;
      let timerId = null;
      const sendCancel = () => {
        if (!current.pending.has(id)) return;
        current.pending.delete(id);
        syncRef(current);
        try {
          if (child.exitCode === null && child.signalCode === null && !child.stdin.destroyed) {
            sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
          }
        } catch { /* ignore notification write failure */ }
      };
      const promise = new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(failure(ErrorCode.CANCELLED, 'fastctx request cancelled'));
          return;
        }
        current.pending.set(id, { resolve, reject });
        syncRef(current);
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          timerId = setTimeout(() => {
            timedOut = true;
            sendCancel();
            reject(failure(ErrorCode.TIMEOUT, 'fastctx request timed out'));
          }, timeoutMs);
          timerId.unref?.();
        }
        try {
          sendRaw({ jsonrpc: '2.0', id, method, params });
        } catch (error) {
          current.pending.delete(id);
          syncRef(current);
          reject(error);
        }
      });
      return untilAbort(promise, signal).catch(error => {
        sendCancel();
        if (signal?.aborted) throw failure(ErrorCode.CANCELLED, 'fastctx request cancelled');
        if (timedOut) throw failure(ErrorCode.TIMEOUT, 'fastctx request timed out');
        throw error;
      }).finally(() => {
        if (timerId !== null) clearTimeout(timerId);
      });
    };

    current.ready = current.sendRequest('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 't3-claude-vps', version: '2.0.0' },
    }, discoveryTimeoutMs).then(result => {
      serverInfo = result?.serverInfo ?? null;
      sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
      return current;
    }, error => {
      try { child.kill(); } catch { /* ignore */ }
      dropState(current, error);
      throw error;
    });

    state = current;
    return current;
  }

  async function ensureReady() {
    if (closed) throw failure(ErrorCode.UNAVAILABLE, 'fastctx client is closed');
    const current = state ?? startProcess();
    return current.ready;
  }

  async function listTools({ signal } = {}) {
    const current = await ensureReady();
    const result = await current.sendRequest('tools/list', {}, discoveryTimeoutMs, signal);
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async function callTool(name, args = {}, { signal } = {}) {
    if (!ALLOWED_FASTCTX_TOOLS.has(name)) {
      throw invalid(`fastctx tool is disabled by bridge policy: ${name}`);
    }
    const current = await ensureReady();
    return current.sendRequest('tools/call', { name, arguments: args }, callTimeoutMs, signal);
  }

  async function close() {
    closed = true;
    const current = state;
    if (!current) return;
    state = null;
    dropState(current, failure(ErrorCode.CANCELLED, 'fastctx client closed'));
    current.child.ref?.();
    try { current.child.stdin?.end(); } catch { /* ignore */ }
    if (current.child.exitCode === null && current.child.signalCode === null) {
      try { current.child.kill(); } catch { /* ignore */ }
    }
    let closeTimer = null;
    try {
      await Promise.race([
        current.exited,
        new Promise(resolve => {
          closeTimer = setTimeout(resolve, 1500);
        }),
      ]);
    } finally {
      if (closeTimer !== null) clearTimeout(closeTimer);
    }
    try { current.child.stdin?.destroy(); } catch { /* ignore */ }
    try { current.child.stdout?.destroy(); } catch { /* ignore */ }
    try { current.child.stderr?.destroy(); } catch { /* ignore */ }
    current.child.unref?.();
  }

  return {
    ensureReady,
    listTools,
    callTool,
    close,
    get serverInfo() { return serverInfo; },
    get closed() { return closed; },
  };
}

export async function probeFastctx(options = {}) {
  const resolved = resolveFastctxBinary(options);
  const client = createFastctxClient({ ...options, fastctxPath: resolved.resolvedPath });
  try {
    const tools = await client.listTools();
    const names = new Set(tools.map(t => t?.name).filter(Boolean));
    const missing = [...ALLOWED_FASTCTX_TOOLS].filter(name => !names.has(name));
    if (missing.length) {
      throw failure(ErrorCode.UNAVAILABLE, `fastctx is missing required tools: ${missing.join(', ')}`);
    }
    return {
      ok: true,
      path: resolved.resolvedPath,
      serverInfo: client.serverInfo,
      tools: [...ALLOWED_FASTCTX_TOOLS],
    };
  } finally {
    await client.close();
  }
}

export function normalizeFastctxArgs(baseDir, tool, rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw invalid(`${tool} arguments must be an object`);
  }
  const args = { ...rawArgs };
  if (tool === 'read') {
    if (args.file_path === undefined && typeof args.path === 'string') {
      args.file_path = args.path;
      delete args.path;
    }
    if (typeof args.file_path === 'string' && args.file_path.trim()) {
      args.file_path = resolveLocalPath(baseDir, args.file_path);
    }
    if (Array.isArray(args.files)) {
      args.files = args.files.map(item => {
        if (!item || typeof item !== 'object' || typeof item.path !== 'string') return item;
        return { ...item, path: resolveLocalPath(baseDir, item.path) };
      });
    }
    if (args.file_path === undefined && !Array.isArray(args.files)) {
      throw invalid('read requires either file_path or files');
    }
  } else if (tool === 'grep' || tool === 'glob') {
    if (typeof args.path === 'string' && args.path.trim()) {
      args.path = resolveLocalPath(baseDir, args.path);
    } else if (args.path === undefined || (typeof args.path === 'string' && !args.path.trim())) {
      args.path = baseDir;
    }
  }
  return args;
}

export function splitFastctxContent(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const texts = [];
  const media = [];
  for (const block of blocks) {
    if (typeof block === 'string') texts.push(block);
    else if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    else if (block && typeof block === 'object') media.push(block);
  }
  return {
    isError: result?.isError === true,
    text: texts.join('\n'),
    media,
    rawContent: blocks,
  };
}
