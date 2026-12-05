import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ErrorCode } from '../shared/wire.mjs';

const MAX_WAIT_MS = 120_000;
const MAX_PAGE_BYTES = 4096;
const PREVIEW_BYTES = 2048;
const CANCEL_WAIT_MS = 1750;
const waitSchema = { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS };
const jobIdSchema = { type: 'string', minLength: 1 };

export const RUNNER_TOOL_DEFS = [
  {
    name: 'run', description: 'Run PowerShell or a Windows executable. Returns a job ID if still running.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      oneOf: [{ required: ['script'], not: { anyOf: [{ required: ['executable'] }, { required: ['args'] }] } }, { required: ['executable'], not: { required: ['script'] } }],
      properties: {
        script: { type: 'string', minLength: 1 }, executable: { type: 'string', minLength: 1 },
        args: { type: 'array', items: { type: 'string' } }, workingDirectory: { type: 'string', minLength: 1 },
        waitMs: { ...waitSchema, default: 30_000 },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true }, uiKind: 'bash',
  },
  {
    name: 'job', description: 'Check a job or read one byte range from its stdout or stderr log.',
    inputSchema: {
      type: 'object', required: ['jobId'], additionalProperties: false,
      properties: {
        jobId: jobIdSchema, operation: { enum: ['status', 'output'], default: 'status' },
        waitMs: { ...waitSchema, default: 0 }, stream: { enum: ['stdout', 'stderr'], default: 'stdout' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, default: MAX_PAGE_BYTES, description: `Page size in bytes, capped at ${MAX_PAGE_BYTES}.` },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false }, uiKind: 'job',
  },
  {
    name: 'job_control', description: 'Cancel a Windows job and its entire process tree.',
    inputSchema: {
      type: 'object', required: ['jobId', 'operation'], additionalProperties: false,
      properties: { jobId: jobIdSchema, operation: { const: 'cancel' } },
    },
    annotations: { readOnlyHint: false, destructiveHint: true }, uiKind: 'job',
  },
];

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

function integer(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw error(ErrorCode.INVALID_ARGUMENT, `${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function containsPath(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function workingDirectory(projectRoot, requested) {
  const root = await fs.realpath(projectRoot);
  const candidate = path.resolve(root, requested ?? '.');
  let real;
  try {
    real = await fs.realpath(candidate);
    if (!containsPath(root, real)) throw error(ErrorCode.PATH_OUTSIDE_PROJECT, 'workingDirectory resolves outside the project');
    if ((await fs.stat(real)).isDirectory()) return real;
  } catch (cause) {
    if (cause.code !== 'ENOENT' && cause.code !== 'ENOTDIR') throw cause;
    if (!containsPath(root, candidate) && !containsPath(projectRoot, candidate)) {
      throw error(ErrorCode.PATH_OUTSIDE_PROJECT, 'workingDirectory is outside the project');
    }
  }
  throw error(ErrorCode.INVALID_ARGUMENT, 'workingDirectory must be an existing directory');
}

async function resolveExecutable(executable, cwd) {
  // CreateProcess receives lpApplicationName from launcher and does not search PATH.
  const name = path.extname(executable) ? executable : `${executable}.exe`;
  if (path.basename(name) !== name) return path.resolve(cwd, name);
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    const entry = directory.replace(/^"|"$/g, '');
    if (!entry || !path.isAbsolute(entry)) continue;
    const candidate = path.join(entry, name);
    try { if ((await fs.stat(candidate)).isFile()) return candidate; }
    catch (cause) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(cause.code)) throw cause; }
  }
  throw error(ErrorCode.NOT_FOUND, `Executable not found on PATH: ${executable}`);
}

function command(args, pwshExecutable) {
  const hasScript = Object.hasOwn(args, 'script');
  const validString = value => typeof value === 'string' && !value.includes('\0');
  if (hasScript) {
    if (!validString(args.script) || !args.script.trim() || Object.hasOwn(args, 'executable') || Object.hasOwn(args, 'args')) {
      throw error(ErrorCode.INVALID_ARGUMENT, 'Provide either script or executable with optional args');
    }
    const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $LASTEXITCODE=0; try { [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false) } catch {};\n${args.script}\nexit $LASTEXITCODE`;
    return {
      executable: pwshExecutable, argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      preview: args.script,
    };
  }
  const argv = args.args === undefined ? [] : args.args;
  if (!validString(args.executable) || !args.executable.trim() || !Array.isArray(argv) || !Array.from(argv).every(validString)) {
    throw error(ErrorCode.INVALID_ARGUMENT, 'executable must be a nonempty string and args must be strings');
  }
  return { executable: args.executable, argv, preview: [args.executable, ...argv].join(' ') };
}

function stripProgress(text) {
  return text.replace(/(#< CLIXML\r?\n\s*<Objs\b[^>]*>)([\s\S]*?)<\/Objs>/g, (_, header, body) => {
    const remaining = body.replace(/<Obj\b[^>]*\sS=["']progress["'][^>]*>[\s\S]*?<\/Obj>/gi, '');
    return remaining.trim() ? `${header}${remaining}</Objs>` : '';
  });
}

function logStream(file, fallbackEncoding) {
  const utf8 = new TextDecoder();
  const validator = fallbackEncoding && new TextDecoder('utf-8', { fatal: true });
  const fallback = fallbackEncoding && new TextDecoder(fallbackEncoding);
  let encoding = 'utf-8', preview = '', fallbackPreview = '', previewBytes = 0;
  const state = {
    bytes: 0, truncated: false, error: null,
    get encoding() { return encoding; },
    get preview() { return stripProgress(encoding === 'utf-8' ? preview : fallbackPreview); },
    async drain(readable, maxBytes) {
      let handle;
      try { handle = await fs.open(file, 'wx', 0o600); }
      catch (cause) { state.error = cause.message; }
      try {
        for await (const chunk of readable) {
          const saved = chunk.subarray(0, Math.max(0, maxBytes - state.bytes));
          if (saved.length < chunk.length) state.truncated = true;
          if (!handle || state.error) { state.truncated = true; continue; }
          try {
            let offset = 0;
            while (offset < saved.length) {
              const { bytesWritten } = await handle.write(saved, offset, saved.length - offset);
              if (!bytesWritten) throw new Error('Log write made no progress');
              offset += bytesWritten;
              state.bytes += bytesWritten;
            }
          } catch (cause) { state.error = cause.message; state.truncated = true; continue; }
          if (validator && encoding === 'utf-8') {
            try { validator.decode(saved, { stream: true }); }
            catch { encoding = fallback.encoding; }
          }
          const sample = saved.subarray(0, PREVIEW_BYTES - previewBytes);
          if (sample.length) {
            preview += utf8.decode(sample, { stream: true });
            if (fallback) fallbackPreview += fallback.decode(sample, { stream: true });
            previewBytes += sample.length;
          }
        }
        if (!state.truncated && validator && encoding === 'utf-8') {
          try { validator.decode(); } catch { encoding = fallback.encoding; }
        }
        if (!state.truncated && previewBytes === state.bytes) {
          preview += utf8.decode();
          if (fallback) fallbackPreview += fallback.decode();
        }
      } catch (cause) { state.error = cause.message; state.truncated = true; }
      finally {
        try { await handle?.close(); } catch (cause) { state.error ??= cause.message; }
      }
    },
  };
  return state;
}

async function waitFor(done, ms) {
  if (ms <= 0) return;
  let timer;
  try { await Promise.race([done, new Promise(resolve => { timer = setTimeout(resolve, ms); })]); }
  finally { clearTimeout(timer); }
}

export function createRunner({ project, supervisorExe, logDir, pwshExecutable = 'pwsh', consoleEncoding = null, maxLogBytes = 10 * 1024 * 1024 }) {
  const root = path.resolve(typeof project === 'string' ? project : project.worktreeRoot ?? project.cwd);
  const defaultCwd = typeof project === 'string' ? root : path.resolve(project.cwd ?? root);
  const logs = path.resolve(logDir);
  const executionLog = path.join(logs, 'execution.jsonl');
  const encoding = consoleEncoding == null ? null : new TextDecoder(consoleEncoding).encoding;
  integer(maxLogBytes, 'maxLogBytes', 0);
  const jobs = new Map(), active = new Set();
  let generation = 0, recorded = Promise.resolve();

  function record(job, status, details = {}) {
    const { jobId, sessionId, toolUseId, commandPreview, logDir, startedAt, exitCode, endedAt, reason } = job;
    const line = { jobId, sessionId, toolUseId, commandPreview, logDir, startedAt, exitCode, endedAt, reason, status, ...details };
    const append = () => fs.appendFile(executionLog, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    recorded = recorded.then(append).catch(cause => { job.logError = cause.message; });
    return recorded;
  }

  function snapshot(job) {
    const { jobId, status, exitCode, commandPreview, startedAt, endedAt, reason, logDir, logError } = job;
    const { stdout, stderr } = job.streams;
    return {
      jobId, status, exitCode, commandPreview, startedAt, endedAt, reason, logDir,
      exitConfirmed: job.finished,
      stdout: stdout.preview, stderr: stderr.preview,
      stdoutBytes: stdout.bytes, stderrBytes: stderr.bytes,
      stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated,
      truncated: stdout.truncated || stderr.truncated,
      error: job.error ?? logError ?? stdout.error ?? stderr.error ?? undefined,
    };
  }

  function requestCancel(job, reason) {
    if (job.finishing || job.reason || (job.child && job.child.exitCode !== null)) return;
    job.reason = reason;
    job.child?.stdin.end();
  }

  async function launch(job, spec, cwd, signal) {
    const abort = () => requestCancel(job, 'interrupted');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      await fs.mkdir(job.logDir, { recursive: true, mode: 0o700 });
      await record(job, 'running');
      const executable = job.reason ? null : await resolveExecutable(spec.executable, cwd);
      if (!job.reason) {
        const child = spawn(supervisorExe, ['supervise', executable, ...spec.argv], {
          cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        });
        job.child = child;
        child.stdin.on('error', () => {});
        child.once('error', cause => { job.error = cause.message; });
        const closed = new Promise(resolve => child.once('close', resolve));
        const [, , code] = await Promise.all([
          job.streams.stdout.drain(child.stdout, maxLogBytes),
          job.streams.stderr.drain(child.stderr, maxLogBytes),
          closed,
        ]);
        job.exitCode = code;
      }
    } catch (cause) { job.error = cause.message; }
    finally {
      job.finishing = true;
      signal?.removeEventListener('abort', abort);
      job.endedAt = new Date().toISOString();
      const status = job.reason ? 'killed' : 'completed';
      await record(job, status, { exitConfirmed: true });
      job.status = status;
      job.finished = true;
      active.delete(job);
      job.child = null;
    }
  }

  function lookup(jobId) {
    if (typeof jobId !== 'string' || !jobId) throw error(ErrorCode.INVALID_ARGUMENT, 'jobId is required');
    const job = jobs.get(jobId);
    if (!job) throw error(ErrorCode.NOT_FOUND, 'Unknown job ID');
    return job;
  }

  async function cancelJob(jobId, reason = 'cancelled') {
    const job = lookup(jobId);
    requestCancel(job, reason);
    await waitFor(job.done, CANCEL_WAIT_MS);
    if (job.reason && !job.finishing) {
      job.status = 'killed';
      await record(job, 'killed', { exitConfirmed: false });
    }
    return snapshot(job);
  }

  async function output(job, stream, offset, limit) {
    const state = job.streams[stream];
    const buffer = Buffer.alloc(Math.min(limit, Math.max(0, state.bytes - offset)));
    let bytesRead = 0;
    if (buffer.length) {
      const file = await fs.open(path.join(job.logDir, `${stream}.log`), 'r');
      try { ({ bytesRead } = await file.read(buffer, 0, buffer.length, offset)); }
      finally { await file.close(); }
    }
    const nextOffset = offset + bytesRead;
    const bytes = buffer.subarray(0, bytesRead);
    const decodeOptions = { ignoreBOM: offset !== 0 };
    let text, bytesBase64;
    try { text = new TextDecoder(state.encoding, { ...decodeOptions, fatal: true }).decode(bytes); }
    catch {
      // An arbitrary byte range can split a character. Preserve the exact bytes for that page.
      text = new TextDecoder(state.encoding, decodeOptions).decode(bytes);
      bytesBase64 = bytes.toString('base64');
    }
    return {
      jobId: job.jobId, status: job.status, exitCode: job.exitCode, stream, offset, nextOffset,
      output: stripProgress(text), bytesBase64,
      bytesRead, availableBytes: state.bytes, eof: job.finished && nextOffset >= state.bytes,
      truncated: state.truncated,
    };
  }

  async function execute(toolName, args, ctx = {}) {
    const began = performance.now();
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw error(ErrorCode.INVALID_ARGUMENT, 'Tool arguments must be an object');
    let result;
    if (toolName === 'run') {
      const callGeneration = generation;
      const waitMs = integer(args.waitMs === undefined ? 30_000 : args.waitMs, 'waitMs', 0, MAX_WAIT_MS);
      const spec = command(args, pwshExecutable);
      if (args.workingDirectory !== undefined && (typeof args.workingDirectory !== 'string' || !args.workingDirectory || args.workingDirectory.includes('\0'))) {
        throw error(ErrorCode.INVALID_ARGUMENT, 'workingDirectory must be a nonempty path');
      }
      const cwd = await workingDirectory(root, args.workingDirectory ?? defaultCwd);
      if (callGeneration !== generation || ctx.signal?.aborted) throw error(ErrorCode.CANCELLED, 'Command was cancelled before launch');
      const jobId = randomUUID();
      const jobLogDir = path.join(logs, jobId);
      const job = {
        jobId, logDir: jobLogDir, toolUseId: ctx.toolUseId ?? null, sessionId: ctx.sessionId ?? null,
        commandPreview: spec.preview.slice(0, 300).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim(),
        status: 'running', exitCode: null, startedAt: new Date().toISOString(), endedAt: null,
        reason: null, finished: false,
        streams: {
          stdout: logStream(path.join(jobLogDir, 'stdout.log'), args.script === undefined ? encoding : null),
          stderr: logStream(path.join(jobLogDir, 'stderr.log'), args.script === undefined ? encoding : null),
        },
      };
      jobs.set(jobId, job);
      active.add(job);
      job.done = launch(job, spec, cwd, ctx.signal);
      await waitFor(job.done, waitMs - (performance.now() - began));
      result = snapshot(job);
    } else if (toolName === 'job') {
      const job = lookup(args.jobId);
      const operation = args.operation === undefined ? 'status' : args.operation;
      const waitMs = integer(args.waitMs === undefined ? 0 : args.waitMs, 'waitMs', 0, MAX_WAIT_MS);
      if (operation === 'output') {
        const stream = args.stream === undefined ? 'stdout' : args.stream;
        if (stream !== 'stdout' && stream !== 'stderr') throw error(ErrorCode.INVALID_ARGUMENT, 'Unknown output stream');
        const offset = integer(args.offset === undefined ? 0 : args.offset, 'offset', 0);
        const limit = integer(args.limit === undefined ? MAX_PAGE_BYTES : args.limit, 'limit', 1);
        await waitFor(job.done, waitMs);
        result = await output(job, stream, offset, Math.min(limit, MAX_PAGE_BYTES));
      } else if (operation === 'status') {
        await waitFor(job.done, waitMs);
        result = snapshot(job);
      } else throw error(ErrorCode.INVALID_ARGUMENT, 'Unknown job operation');
    } else if (toolName === 'job_control') {
      if (args.operation !== 'cancel') throw error(ErrorCode.INVALID_ARGUMENT, 'Unknown job_control operation');
      result = await cancelJob(args.jobId);
    } else throw error(ErrorCode.NOT_FOUND, 'Unknown runner tool');
    return {
      modelResult: result,
      uiEvent: { ...result, toolName, uiKind: toolName === 'run' ? 'bash' : 'job', toolUseId: ctx.toolUseId ?? null, sessionId: ctx.sessionId ?? null },
    };
  }

  async function formatInterruptedSummary(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return '';
    let file;
    try { file = await fs.open(executionLog, 'r'); }
    catch (cause) { if (cause.code === 'ENOENT') return ''; throw cause; }
    const latest = new Map();
    try {
      for await (const line of file.readLines()) {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry?.sessionId === sessionId) latest.set(entry.jobId, entry);
      }
    } finally { await file.close(); }
    const interrupted = [...latest.values()].filter(entry => entry.status === 'killed' || entry.status === 'running');
    if (!interrupted.length) return '';
    const lines = interrupted.slice(-8).map(entry => {
      const status = entry.status === 'killed' && entry.exitConfirmed !== false ? 'killed' : 'exit unconfirmed';
      return `- Job ${entry.jobId} (${status}): ${JSON.stringify(entry.commandPreview)}`;
    });
    if (interrupted.length > lines.length) lines.push(`- ${interrupted.length - lines.length} earlier interrupted jobs omitted.`);
    return ['Windows command history from the previous session (informational only). Check the current state before deciding whether to run any command again.', ...lines].join('\n');
  }

  return {
    tools: RUNNER_TOOL_DEFS, execute, cancelJob,
    async cancelAll(reason = 'cancelled') {
      generation++;
      return Promise.all([...active].map(job => cancelJob(job.jobId, reason)));
    },
    getExecutionLogPath: () => executionLog,
    formatInterruptedSummary,
  };
}
