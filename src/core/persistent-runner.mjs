import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ErrorCode } from '../shared/wire.mjs';
import { replaceFile } from './atomic-file.mjs';
import { launchDetachedNode } from './detached-node.mjs';
import { resolveProjectIdentity } from './project.mjs';
import { buildCommand, createRunner, modelText, resolveWorkingDirectory, RUNNER_TOOL_DEFS, stripProgress } from './runner.mjs';
import { acquireWriter, reclaimJob } from './task-coordination.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const worker = fileURLToPath(import.meta.url);
const terminal = new Set(['succeeded', 'failed', 'cancelled']);
const failure = (code, message) => Object.assign(new Error(message), { code });
const invalid = message => failure(ErrorCode.INVALID_ARGUMENT, message);
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const integer = (value, min, max = Number.MAX_SAFE_INTEGER) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(`Expected an integer from ${min} to ${max}`);
  return value;
};

const tools = [...RUNNER_TOOL_DEFS.map(tool => {
  if (tool.name !== 'job_control') return tool;
  return { ...tool, description: 'Cancel a job or reclaim the writer of a stopped job after verifying its process tree.', inputSchema: {
    ...tool.inputSchema, properties: { ...tool.inputSchema.properties,
      operation: { enum: ['cancel', 'reclaim'] }, confirmedNoDescendants: { type: 'boolean' },
    },
  } };
}), {
  name: 'jobs', description: 'List recent Windows jobs for this project, including jobs from earlier sessions.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false }, uiKind: 'job',
}];

async function writeStatus(directory, value) {
  const temporary = path.join(directory, '.status-' + randomUUID());
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await replaceFile(temporary, path.join(directory, 'status.json'));
  } finally { await fs.rm(temporary, { force: true }); }
}

const cancelFile = directory => path.join(directory, 'cancel');
const cancelled = directory => fs.access(cancelFile(directory)).then(() => true, () => false);
const cancel = directory => fs.writeFile(cancelFile(directory), '', { mode: 0o600 });

function visible(status) {
  const { requestId: jobId, phase, status: state, ...rest } = status;
  return { stdout: '', stderr: '', exitCode: null, ...rest, jobId,
    status: state === 'cancelled' ? 'killed' : terminal.has(state) ? 'completed' : 'running', phase: phase ?? state };
}

export function createPersistentRunner({ project, stateDir, supervisorExe, pwshExecutable, consoleEncoding, maxLogBytes,
  launch = launchDetachedNode,
}) {
  const root = path.join(stateDir, 'jobs', project.projectId);
  function directory(jobId) {
    if (typeof jobId !== 'string' || !uuid.test(jobId)) throw invalid('A valid jobId is required');
    return path.join(root, jobId);
  }

  async function status(dir) {
    try { return await json(path.join(dir, 'status.json')); }
    catch (error) { if (error.code === 'ENOENT') throw failure(ErrorCode.NOT_FOUND, 'Unknown job ID'); throw error; }
  }

  async function observe(dir, ms, signal) {
    const deadline = performance.now() + ms;
    for (;;) {
      signal?.throwIfAborted();
      const state = await status(dir);
      const remaining = deadline - performance.now();
      if (terminal.has(state.status) || remaining <= 0) return visible(state);
      await delay(Math.min(200, remaining), undefined, { signal });
    }
  }

  async function start(args, ctx) {
    const waitMs = integer(args.waitMs ?? 30_000, 0, 120_000);
    buildCommand(args);
    const cwd = await resolveWorkingDirectory(project.cwd, args.workingDirectory);
    const scope = cwd === project.cwd ? project : await resolveProjectIdentity(cwd, { stateDir });
    ctx.signal?.throwIfAborted();
    const jobId = randomUUID();
    const dir = directory(jobId);
    const requestId = jobId;
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    await fs.mkdir(dir, { mode: 0o700 });
    const spec = { args, cwd, project, scope, stateDir, supervisorExe, pwshExecutable, consoleEncoding, maxLogBytes, requestId };
    await fs.writeFile(path.join(dir, 'request.json'), JSON.stringify(spec), { mode: 0o600, flag: 'wx' });
    await writeStatus(dir, { requestId, status: 'starting', createdAt: new Date().toISOString() });
    const abort = () => {
      if (!ctx.signal?.reason?.preserveJob) void cancel(dir).catch(() => {});
    };
    ctx.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (ctx.signal?.aborted) abort();
      try { await launch([worker, '--job', dir], { cwd }); }
      catch (error) {
        throw failure(ErrorCode.CONFLICT, `Job ${jobId} could not confirm worker startup. Query its original status before retrying. ${error.code ?? ''}`.trim());
      }
      return await observe(dir, waitMs, ctx.signal);
    } finally { ctx.signal?.removeEventListener('abort', abort); }
  }

  async function page(dir, args, result) {
    const stream = args.stream ?? 'stdout';
    if (stream !== 'stdout' && stream !== 'stderr') throw invalid('Unknown output stream');
    const offset = integer(args.offset ?? 0, 0);
    const limit = Math.min(integer(args.limit ?? 16384, 1), 16384);
    let data = Buffer.alloc(0), availableBytes = 0;
    const file = await fs.open(path.join(dir, stream + '.log'), 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (file) {
      try {
        availableBytes = (await file.stat()).size;
        const buffer = Buffer.alloc(Math.min(limit, Math.max(0, availableBytes - offset)));
        if (buffer.length) data = buffer.subarray(0, (await file.read(buffer, 0, buffer.length, offset)).bytesRead);
      } finally { await file.close(); }
    }
    const encoding = result.encodings?.[stream] ?? 'utf-8';
    return { ...result, stream, offset, nextOffset: offset + data.length, availableBytes, bytesRead: data.length,
      eof: result.status !== 'running' && offset + data.length >= availableBytes,
      output: stripProgress(new TextDecoder(encoding, { ignoreBOM: offset !== 0 }).decode(data)) };
  }

  async function listJobs() {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const records = await Promise.all(entries.filter(entry => entry.isDirectory() && uuid.test(entry.name)).map(async entry => {
      const dir = directory(entry.name);
      try { return await status(dir); }
      catch (error) { if (error.code !== ErrorCode.NOT_FOUND) throw error; }
    }));
    return records.filter(Boolean).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')).slice(0, 40)
      .map(({ requestId: jobId, status, createdAt, completedAt, exitCode, error }) => ({ jobId, status, createdAt, completedAt, exitCode, error }));
  }

  return { tools,
    async execute(tool, args = {}, ctx = {}) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Tool arguments must be an object');
      let result;
      if (tool === 'run') result = await start(args, ctx);
      else if (tool === 'jobs') return { modelResult: JSON.stringify(await listJobs()) };
      else {
        const dir = directory(args.jobId);
        if (tool === 'job_control' && args.operation === 'reclaim') {
          await reclaimJob(stateDir, project.projectId, args.jobId, { confirmedNoDescendants: args.confirmedNoDescendants === true });
          result = visible(await status(dir));
        } else if (tool === 'job_control' && args.operation === 'cancel') {
          const previous = await status(dir);
          if (!terminal.has(previous.status)) await cancel(dir);
          result = await observe(dir, 1750, ctx.signal);
        } else if (tool === 'job' && [undefined, 'status', 'output'].includes(args.operation)) {
          result = await observe(dir, integer(args.waitMs ?? 0, 0, 120_000), ctx.signal);
          if (args.operation === 'output') result = await page(dir, args, result);
        } else throw invalid('Unknown job operation');
      }
      return { modelResult: modelText(result), uiEvent: {
        ...result, toolName: tool, uiKind: tool === 'run' ? 'bash' : 'job', toolUseId: ctx.toolUseId ?? null, sessionId: ctx.sessionId ?? null,
      } };
    },
  };
}

async function runJob(directory) {
  const spec = await json(path.join(directory, 'request.json'));
  const { project, scope, stateDir, requestId, cwd } = spec;
  if (!uuid.test(requestId) || path.resolve(directory) !== path.join(stateDir, 'jobs', project.projectId, requestId)) throw invalid('Invalid job directory');
  const runnerToken = randomUUID();
  await fs.writeFile(path.join(directory, 'worker'), runnerToken, { flag: 'wx', mode: 0o600 });
  const initial = await json(path.join(directory, 'status.json'));
  const heartbeat = path.join(directory, 'heartbeat-' + runnerToken);
  await fs.writeFile(heartbeat, '', { mode: 0o600 });
  const timer = setInterval(() => {
    const now = new Date();
    void fs.utimes(heartbeat, now, now).catch(() => {});
  }, 1000);
  timer.unref();
  let state = { ...initial, runnerPid: process.pid, runnerToken }, writes = Promise.resolve(), lease, activeRunner;
  function save(fields) {
    const { jobId, toolName, uiKind, toolUseId, sessionId, ...next } = fields;
    state = { ...state, ...next };
    const saved = state;
    writes = writes.catch(() => {}).then(() => writeStatus(directory, saved));
    return writes;
  }
  try {
    await save({ status: 'queued' });
    lease = await acquireWriter(stateDir, scope.writerId, { kind: 'job', requestId,
      job: { projectId: project.projectId, runnerToken }, worktreeRoot: scope.worktreeRoot ?? cwd,
      isCancelled: () => cancelled(directory),
    });
    const runner = createRunner({
      project: cwd, supervisorExe: spec.supervisorExe, logDir: path.dirname(directory),
      pwshExecutable: spec.pwshExecutable, consoleEncoding: spec.consoleEncoding, maxLogBytes: spec.maxLogBytes,
      makeJobId: () => requestId,
      beforeSpawn: async () => {
        if (await cancelled(directory)) throw failure(ErrorCode.CANCELLED, 'Cancelled before launch');
        await fs.writeFile(path.join(directory, 'command-launch-' + runnerToken), '', { flag: 'wx', mode: 0o600 });
      },
      onSpawn: child => save({ status: 'running', childPid: child.pid }),
    });
    let { uiEvent } = await runner.execute('run', { ...spec.args, workingDirectory: cwd, waitMs: 0 });
    activeRunner = runner;
    while (!runner.isFinished(requestId)) {
      if (await cancelled(directory)) await runner.cancelJob(requestId);
      ({ uiEvent } = await runner.execute('job', { jobId: requestId, waitMs: 250 }));
      if (!runner.isFinished(requestId) && (uiEvent.stdoutBytes !== state.stdoutBytes || uiEvent.stderrBytes !== state.stderrBytes)) {
        await save({ ...uiEvent, status: state.childPid ? 'running' : 'queued' });
      }
    }
    ({ uiEvent } = await runner.execute('job', { jobId: requestId }));
    const wasCancelled = uiEvent.status === 'killed' || (uiEvent.exitCode === null && await cancelled(directory));
    await save({ ...uiEvent, status: wasCancelled ? 'cancelled' : uiEvent.exitCode === 0 ? 'succeeded' : 'failed', completedAt: new Date().toISOString() });
  } catch (error) {
    if (activeRunner && !activeRunner.isFinished(requestId)) {
      await activeRunner.cancelJob(requestId);
      await activeRunner.waitForExit(requestId);
    }
    await save({ status: error.code === ErrorCode.CANCELLED ? 'cancelled' : 'failed', error: error.message, completedAt: new Date().toISOString() });
  } finally {
    clearInterval(timer);
    await lease?.release();
  }
}

if (process.argv[2] === '--job' && process.argv[1] && path.resolve(process.argv[1]) === worker) {
  await runJob(process.argv[3]);
}
