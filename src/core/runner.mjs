import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ErrorCode } from '../shared/wire.mjs';

const MAX_WAIT_MS = 120_000;
const MAX_PAGE_BYTES = 16 * 1024;
const PREVIEW_BYTES = 24 * 1024;
const CANCEL_WAIT_MS = 1750;
const windows = process.platform === 'win32';
const waitSchema = { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS };
const jobIdSchema = { type: 'string', minLength: 1 };

export const RUNNER_TOOL_DEFS = [
  {
    name: 'run', description: 'Run a PowerShell script or a Windows executable in the project directory. Shell state (cd, variables) does not persist between calls. Returns output when finished, or a jobId if still running after waitMs.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      oneOf: [
        { required: ['script'], not: { anyOf: [{ required: ['executable'] }, { required: ['args'] }] } },
        { required: ['executable'], not: { required: ['script'] } },
      ],
      properties: {
        script: { type: 'string', minLength: 1 },
        executable: { type: 'string', minLength: 1 },
        args: { type: 'array', items: { type: 'string' } },
        workingDirectory: { type: 'string', minLength: 1 },
        waitMs: { ...waitSchema, default: 30_000 },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true }, uiKind: 'bash',
  },
  {
    name: 'job', description: 'Check a running/finished job or read a byte range from its stdout or stderr log.',
    inputSchema: {
      type: 'object', required: ['jobId'], additionalProperties: false,
      properties: {
        jobId: jobIdSchema,
        operation: { enum: ['status', 'output'], default: 'status' },
        waitMs: { ...waitSchema, default: 0 },
        stream: { enum: ['stdout', 'stderr'], default: 'stdout' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, default: MAX_PAGE_BYTES, description: `Page size in bytes, capped at ${MAX_PAGE_BYTES}.` },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false }, uiKind: 'job',
  },
  {
    name: 'job_control', description: 'Cancel a running Windows job and its entire process tree.',
    inputSchema: {
      type: 'object', required: ['jobId', 'operation'], additionalProperties: false,
      properties: { jobId: jobIdSchema, operation: { const: 'cancel' } },
    },
    annotations: { readOnlyHint: false, destructiveHint: true }, uiKind: 'job',
  },
];

const fail = (code, message) => Object.assign(new Error(message), { code });

function integer(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw fail(ErrorCode.INVALID_ARGUMENT, `${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export async function resolveWorkingDirectory(defaultCwd, requested) {
  if (requested !== undefined && (typeof requested !== 'string' || !requested || requested.includes('\0'))) {
    throw fail(ErrorCode.INVALID_ARGUMENT, 'workingDirectory must be a nonempty path');
  }
  const expanded = requested === undefined ? defaultCwd
    : requested === '~' ? os.homedir()
      : requested.startsWith('~/') || requested.startsWith('~\\') ? path.join(os.homedir(), requested.slice(2))
        : requested;
  const candidate = path.resolve(defaultCwd, expanded);
  try {
    const real = await fs.realpath(candidate);
    if ((await fs.stat(real)).isDirectory()) return real;
  } catch (cause) {
    if (cause.code !== 'ENOENT' && cause.code !== 'ENOTDIR') throw cause;
  }
  throw fail(ErrorCode.INVALID_ARGUMENT, `workingDirectory is not an existing directory: ${candidate}`);
}

async function findOnPath(name, cwd) {
  const hasExt = Boolean(path.extname(name));
  const candidates = hasExt ? [name] : windows ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, `${name}.com`] : [name];
  if (path.basename(name) !== name) {
    for (const candidate of candidates) {
      const full = path.resolve(cwd, candidate);
      try { if ((await fs.stat(full)).isFile()) return full; }
      catch (cause) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(cause.code)) throw cause; }
    }
    return null;
  }
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    const entry = directory.replace(/^"|"$/g, '');
    if (!entry || !path.isAbsolute(entry)) continue;
    for (const candidate of candidates) {
      const full = path.join(entry, candidate);
      try { if ((await fs.stat(full)).isFile()) return full; }
      catch (cause) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(cause.code)) throw cause; }
    }
  }
  return null;
}

// The only way this module starts PowerShell: UTF-8 plain text, no progress noise, native exit code preserved.
function powershellArgs(body) {
  const script = [
    "$ProgressPreference='SilentlyContinue'; try { [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false) } catch {}; if ($PSStyle) { $PSStyle.OutputRendering='PlainText' }",
    body,
    'if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }',
  ].join('\n');
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

async function resolveExecutable(executable, argv, cwd, configuredShell) {
  const resolved = await findOnPath(executable, cwd);
  if (!resolved) throw fail(ErrorCode.NOT_FOUND, `Executable not found: ${executable}`);
  if (windows && /\.(?:cmd|bat)$/i.test(resolved)) {
    const shell = await resolveShell(configuredShell, cwd);
    const quote = value => `'${value.replaceAll("'", "''")}'`;
    return { executable: shell, argv: powershellArgs(`& ${quote(resolved)} ${argv.map(quote).join(' ')}`) };
  }
  return { executable: resolved, argv };
}

async function resolveShell(configured, cwd) {
  if (configured) return (await findOnPath(configured, cwd)) ?? configured;
  return (await findOnPath('pwsh', cwd)) ?? (await findOnPath('powershell', cwd)) ?? 'powershell.exe';
}

export function buildCommand(args) {
  const hasScript = Object.hasOwn(args, 'script');
  const validString = value => typeof value === 'string' && !value.includes('\0');
  if (hasScript) {
    if (!validString(args.script) || !args.script.trim() || Object.hasOwn(args, 'executable') || Object.hasOwn(args, 'args')) {
      throw fail(ErrorCode.INVALID_ARGUMENT, 'Provide either script or executable with optional args');
    }
    // Out-Default flushes pending table output before the trailing exit can discard it.
    return { isScript: true, argv: powershellArgs(`. {\n${args.script}\n} | Out-Default`), preview: args.script };
  }
  const argv = args.args === undefined ? [] : args.args;
  if (!validString(args.executable) || !args.executable.trim() || !Array.isArray(argv) || !argv.every(validString)) {
    throw fail(ErrorCode.INVALID_ARGUMENT, 'executable must be a nonempty string and args must be strings');
  }
  return { isScript: false, executable: args.executable, argv, preview: [args.executable, ...argv].join(' ') };
}

export function stripProgress(text) {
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
    bytes: 0, logTruncated: false, error: null,
    get encoding() { return encoding; },
    get previewTruncated() { return state.logTruncated || state.bytes > previewBytes; },
    get preview() { return stripProgress(encoding === 'utf-8' ? preview : fallbackPreview); },
    async drain(readable, maxBytes) {
      let handle;
      try { handle = await fs.open(file, 'wx', 0o600); }
      catch (cause) { state.error = cause.message; }
      try {
        for await (const chunk of readable) {
          const saved = chunk.subarray(0, Math.max(0, maxBytes - state.bytes));
          if (saved.length < chunk.length) state.logTruncated = true;
          if (!handle || state.error) { state.logTruncated = true; continue; }
          try {
            let offset = 0;
            while (offset < saved.length) {
              const { bytesWritten } = await handle.write(saved, offset, saved.length - offset);
              if (!bytesWritten) throw new Error('Log write made no progress');
              offset += bytesWritten;
              state.bytes += bytesWritten;
            }
          } catch (cause) { state.error = cause.message; state.logTruncated = true; continue; }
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
        if (!state.logTruncated && validator && encoding === 'utf-8') {
          try { validator.decode(); } catch { encoding = fallback.encoding; }
        }
        if (!state.previewTruncated) {
          preview += utf8.decode();
          if (fallback) fallbackPreview += fallback.decode();
        }
      } catch (cause) { state.error = cause.message; state.logTruncated = true; }
      finally { await handle?.close().catch(() => {}); }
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

// The model reads plain terminal text; hosts get the structured fields through uiEvent.
export function modelText(result) {
  const clean = text => text.replaceAll('\r\n', '\n').replace(/^\n+|\s+$/g, '');
  const isPage = result.output !== undefined;
  const parts = isPage ? [clean(result.output)]
    : [clean(result.stdout), result.stderr && `[stderr]\n${clean(result.stderr)}`];
  const status = [result.status];
  if (result.exitCode != null) status.push(`exitCode=${result.exitCode}`);
  if (result.status === 'running' || result.truncated) status.push(`jobId=${result.jobId}`);
  if (isPage) status.push(`stream=${result.stream}`, `nextOffset=${result.nextOffset}`, `eof=${result.eof}`);
  parts.push(`[${status.join(', ')}]`, result.hint, result.reason && `reason: ${result.reason}`, result.error && `error: ${result.error}`);
  return parts.filter(Boolean).join('\n');
}

export function createRunner({ project, supervisorExe, logDir, pwshExecutable, consoleEncoding = null, maxLogBytes = 10 * 1024 * 1024,
  makeJobId = randomUUID, beforeSpawn, onSpawn,
}) {
  const defaultCwd = path.resolve(typeof project === 'string' ? project : project.cwd);
  const ownedLogDir = !logDir;
  const logs = path.resolve(logDir ?? path.join(os.tmpdir(), `claude-vps-jobs-${randomUUID()}`));
  const encoding = consoleEncoding == null ? null : new TextDecoder(consoleEncoding).encoding;
  integer(maxLogBytes, 'maxLogBytes', 0);
  const jobs = new Map(), active = new Set();
  let generation = 0;

  function snapshot(job) {
    const { stdout, stderr } = job.streams;
    const stdoutTruncated = stdout.previewTruncated;
    const stderrTruncated = stderr.previewTruncated;
    const truncated = stdoutTruncated || stderrTruncated;
    return {
      jobId: job.jobId, status: job.status, exitCode: job.exitCode,
      stdout: stdout.preview, stderr: stderr.preview,
      encodings: { stdout: stdout.encoding, stderr: stderr.encoding },
      stdoutBytes: stdout.bytes, stderrBytes: stderr.bytes,
      stdoutTruncated, stderrTruncated, truncated,
      ...(truncated && { hint: `Output truncated at ${PREVIEW_BYTES} bytes. Use job(jobId="${job.jobId}", operation="output", stream="stdout"|"stderr", offset=${PREVIEW_BYTES}) to read more.` }),
      ...(job.reason && { reason: job.reason }),
      ...(job.error || stdout.error || stderr.error ? { error: job.error ?? stdout.error ?? stderr.error } : {}),
    };
  }

  function requestCancel(job, reason) {
    if (job.finishing || job.reason || (job.child && job.child.exitCode !== null)) return;
    job.reason = reason;
    if (job.supervised) job.child?.stdin.end();
    else job.child?.kill();
  }

  async function launch(job, spec, cwd, signal) {
    const abort = () => requestCancel(job, 'interrupted');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      await fs.mkdir(job.logDir, { recursive: true, mode: 0o700 });
      const rawExe = spec.isScript ? await resolveShell(pwshExecutable, cwd) : spec.executable;
      const target = job.reason ? null : await resolveExecutable(rawExe, spec.argv, cwd, pwshExecutable);
      if (!job.reason) {
        await beforeSpawn?.(job);
        if (job.reason) return;
        const useSupervisor = Boolean(supervisorExe);
        job.supervised = useSupervisor;
        const child = useSupervisor
          ? spawn(supervisorExe, ['supervise', target.executable, ...target.argv], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
          : spawn(target.executable, target.argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        job.child = child;
        child.stdin?.on('error', () => {});
        child.once('error', cause => { job.error = cause.message; });
        const closed = new Promise(resolve => child.once('close', resolve));
        const [, , code, recorded] = await Promise.allSettled([
          job.streams.stdout.drain(child.stdout, maxLogBytes),
          job.streams.stderr.drain(child.stderr, maxLogBytes),
          closed,
          Promise.resolve().then(() => onSpawn?.(child)).catch(error => {
            requestCancel(job, 'status recording failed');
            throw error;
          }),
        ]);
        job.exitCode = code.value ?? null;
        if (recorded.status === 'rejected') job.error ??= recorded.reason.message;
      }
    } catch (cause) { job.error = cause.message; }
    finally {
      job.finishing = true;
      signal?.removeEventListener('abort', abort);
      job.status = job.reason ? 'killed' : 'completed';
      job.finished = true;
      active.delete(job);
      job.child = null;
    }
  }

  function lookup(jobId) {
    if (typeof jobId !== 'string' || !jobId) throw fail(ErrorCode.INVALID_ARGUMENT, 'jobId is required');
    const job = jobs.get(jobId);
    if (!job) throw fail(ErrorCode.NOT_FOUND, 'Unknown job ID');
    return job;
  }

  async function cancelJob(jobId, reason = 'cancelled') {
    const job = lookup(jobId);
    requestCancel(job, reason);
    await waitFor(job.done, CANCEL_WAIT_MS);
    if (job.reason && !job.finishing) job.status = 'killed';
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
    const text = new TextDecoder(state.encoding, { ignoreBOM: offset !== 0 }).decode(buffer.subarray(0, bytesRead));
    return {
      jobId: job.jobId, status: job.status, exitCode: job.exitCode, stream, offset, nextOffset,
      output: stripProgress(text), bytesRead, availableBytes: state.bytes,
      eof: job.finished && nextOffset >= state.bytes, truncated: state.logTruncated,
    };
  }

  async function execute(toolName, args, ctx = {}) {
    const began = performance.now();
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw fail(ErrorCode.INVALID_ARGUMENT, 'Tool arguments must be an object');
    let result;
    if (toolName === 'run') {
      const callGeneration = generation;
      const waitMs = integer(args.waitMs === undefined ? 30_000 : args.waitMs, 'waitMs', 0, MAX_WAIT_MS);
      const spec = buildCommand(args);
      const cwd = await resolveWorkingDirectory(defaultCwd, args.workingDirectory);
      if (callGeneration !== generation || ctx.signal?.aborted) throw fail(ErrorCode.CANCELLED, 'Command was cancelled before launch');
      const jobId = makeJobId();
      const jobLogDir = path.join(logs, jobId);
      const job = {
        jobId, logDir: jobLogDir, status: 'running', exitCode: null, reason: null, finished: false,
        streams: {
          stdout: logStream(path.join(jobLogDir, 'stdout.log'), spec.isScript ? null : encoding),
          stderr: logStream(path.join(jobLogDir, 'stderr.log'), spec.isScript ? null : encoding),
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
        if (stream !== 'stdout' && stream !== 'stderr') throw fail(ErrorCode.INVALID_ARGUMENT, 'Unknown output stream');
        const offset = integer(args.offset === undefined ? 0 : args.offset, 'offset', 0);
        const limit = integer(args.limit === undefined ? MAX_PAGE_BYTES : args.limit, 'limit', 1);
        await waitFor(job.done, waitMs);
        result = await output(job, stream, offset, Math.min(limit, MAX_PAGE_BYTES));
      } else if (operation === 'status') {
        await waitFor(job.done, waitMs);
        result = snapshot(job);
      } else throw fail(ErrorCode.INVALID_ARGUMENT, 'Unknown job operation');
    } else if (toolName === 'job_control') {
      if (args.operation !== 'cancel') throw fail(ErrorCode.INVALID_ARGUMENT, 'Unknown job_control operation');
      result = await cancelJob(args.jobId);
    } else throw fail(ErrorCode.NOT_FOUND, 'Unknown runner tool');
    return {
      modelResult: modelText(result),
      uiEvent: { ...result, toolName, uiKind: toolName === 'run' ? 'bash' : 'job', toolUseId: ctx.toolUseId ?? null, sessionId: ctx.sessionId ?? null },
    };
  }

  return {
    tools: RUNNER_TOOL_DEFS, execute, cancelJob, isFinished: jobId => lookup(jobId).finished,
    waitForExit: jobId => lookup(jobId).done,
    async cancelAll(reason = 'cancelled') {
      generation++;
      const results = await Promise.all([...active].map(job => cancelJob(job.jobId, reason)));
      if (ownedLogDir) await fs.rm(logs, { recursive: true, force: true }).catch(() => {});
      return results;
    },
  };
}
