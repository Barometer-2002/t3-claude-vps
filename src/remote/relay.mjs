import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

// The deployed relay and wire module are siblings on the VPS.
const deployedWire = new URL('./wire.mjs', import.meta.url);
const wireUrl = await fs.access(deployedWire).then(
  () => deployedWire,
  error => {
    if (error.code !== 'ENOENT') throw error;
    return new URL('../shared/wire.mjs', import.meta.url);
  },
);
const {
  ErrorCode, MAX_FRAME_BYTES, PROTOCOL_VERSION, createFrameWriter, createHandshakeFrame,
  readFrames, validateHandshake,
} = await import(wireUrl.href);

export const MIN_CLAUDE_VERSION = '2.1.0';
export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
export const MAX_PROJECT_MEDIA_BYTES = 200 * 1024 * 1024;
const mediaExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf']);
const nativeTools = [
  'Read', 'AskUserQuestion', 'WebSearch', 'WebFetch', 'TodoWrite', 'TaskCreate',
  'TaskUpdate', 'TaskList', 'TaskGet', 'ExitPlanMode', 'EnterPlanMode', 'ToolSearch', 'Agent',
].join(',');
const readRules = ['read', 'list', 'search', 'job', 'media'].map(name => `mcp__windows-workspace__${name}`);
const lockedFlags = new Set([
  '--print', '-p', '--verbose', '--input-format', '--output-format',
  '--include-partial-messages', '--permission-prompt-tool', '--setting-sources',
  '--strict-mcp-config', '--tools', '--settings', '--mcp-config',
  '--append-system-prompt-file', '--append-system-prompt',
]);
const protocolCodes = new Set(Object.values(ErrorCode));
const execFileAsync = promisify(execFile);
const defaultWorkspaceRoot = () => path.join(os.homedir(), 'claude-vps-workspaces');

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

export function parseClaudeVersion(text) {
  return /^\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?(?=\s|$)/.exec(text)?.[1] ?? null;
}

export function compareSemver(left, right) {
  const split = version => version.split('+', 1)[0].split(/-(.*)/s);
  const [leftCore, leftPre] = split(left);
  const [rightCore, rightPre] = split(right);
  const compare = (a, b) => a < b ? -1 : Number(a > b);
  const a = leftCore.split('.').map(BigInt);
  const b = rightCore.split('.').map(BigInt);
  const coreOrder = compare(a[0], b[0]) || compare(a[1], b[1]) || compare(a[2], b[2]);
  if (coreOrder || leftPre === rightPre) return coreOrder;
  if (!leftPre || !rightPre) return leftPre ? -1 : 1;
  const x = leftPre.split('.');
  const y = rightPre.split('.');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const xNumeric = /^\d+$/.test(x[i]);
    const yNumeric = /^\d+$/.test(y[i]);
    const order = xNumeric && yNumeric ? compare(BigInt(x[i]), BigInt(y[i]))
      : xNumeric !== yNumeric ? (xNumeric ? -1 : 1) : compare(x[i], y[i]);
    if (order) return order;
  }
  return compare(x.length, y.length);
}

export async function checkClaudeVersion(claudeBin, {
  claudePrefixArgs = [], env = process.env, signal,
} = {}) {
  const { stdout } = await execFileAsync(claudeBin, [...claudePrefixArgs, '--version'], {
    env, signal, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, windowsHide: true,
  });
  const version = parseClaudeVersion(stdout);
  if (!version || compareSemver(version, MIN_CLAUDE_VERSION) < 0) {
    throw failure(ErrorCode.UNSUPPORTED_CLI_VERSION,
      `Claude Code ${MIN_CLAUDE_VERSION} or newer is required (found ${version ?? 'unknown'}).`);
  }
  return version;
}

async function publishFile(file, contents) {
  const temporary = path.join(path.dirname(file), `.pending-${randomUUID()}`);
  try {
    await fs.writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    await fs.link(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function lstatIfPresent(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function bindingMatches(saved, expected) {
  if (!saved || typeof saved !== 'object') return false;
  const savedCwd = (saved.localCwd ?? saved.cwd ?? '').replace(/[\\/]+$/, '').toLowerCase();
  if (savedCwd !== expected.key) return false;
  if (saved.machineId && saved.machineId !== expected.machineId) return false;
  if (saved.projectId && saved.projectId !== expected.projectId) return false;
  return true;
}

export async function prepareProjectDir(workspaceRoot, { machineId, projectId, localCwd } = {}) {
  if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(projectId)
      || typeof machineId !== 'string' || !machineId.trim()
      || typeof localCwd !== 'string' || !localCwd.trim()) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid Windows project identity.');
  }
  await fs.mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
  const root = await fs.realpath(workspaceRoot);
  const trimmed = localCwd.replace(/[\\/]+$/, '');
  const key = trimmed.toLowerCase();
  const baseName = path.win32.basename(trimmed).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  const legacySuffix = createHash('sha256').update(key).digest('hex').slice(0, 10);
  const readable = baseName && baseName !== '.' && baseName !== '..'
    ? [baseName, `${baseName}-${legacySuffix}`, `${baseName}-${projectId.slice(0, 12)}`]
    : [];
  const candidates = [...new Set([...readable, projectId])];
  const expected = { version: 2, machineId, projectId, localCwd: trimmed, cwd: trimmed, key };

  // Reuse an existing v1 or v2 project directory if its binding matches so --resume keeps history.
  for (const candidate of candidates) {
    const directory = path.join(root, candidate);
    const binding = path.join(directory, '.windows-project.json');
    if (!(await lstatIfPresent(binding))?.isFile()) continue;
    try {
      const saved = JSON.parse(await fs.readFile(binding, 'utf8'));
      if (bindingMatches(saved, expected)) return directory;
    } catch { /* ignore unreadable binding */ }
  }

  for (const candidate of candidates) {
    const directory = path.join(root, candidate);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const binding = path.join(directory, '.windows-project.json');
    if (!await lstatIfPresent(binding)) {
      try { await publishFile(binding, JSON.stringify(expected, null, 2) + '\n'); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    try {
      const saved = JSON.parse(await fs.readFile(binding, 'utf8'));
      if (bindingMatches(saved, expected)) return directory;
    } catch { /* try next candidate */ }
  }
  throw failure(ErrorCode.CONFLICT, 'Windows project binding does not match the session.');
}

function callerArgs(args) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'CLI arguments must be strings.');
  }
  if (args.some(arg => arg === '--' || lockedFlags.has(arg.split('=', 1)[0]))) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'A CLI argument conflicts with relay-owned options.');
  }
  return args;
}

export function buildClaudeSpawnSpec(start, {
  claudeBin = 'claude', claudePrefixArgs = [], env = process.env, projectDir, sessionDir,
} = {}) {
  const { probeOnly, cliArgs = [], appendSystemPrompt, bridgePrompt } = start;
  const forwarded = start.permissions ?? start.forwardedSettings?.permissions ?? {};
  const permissions = {};
  for (const category of ['allow', 'ask', 'deny']) {
    const rules = forwarded[category] ?? [];
    if (!Array.isArray(rules) || rules.some(rule => typeof rule !== 'string')) {
      throw failure(ErrorCode.INVALID_ARGUMENT, 'Permission rules must be strings.');
    }
    permissions[category] = [...new Set(rules)];
  }
  permissions.allow = [...new Set([...permissions.allow, ...readRules])];
  const names = start.localMcpServerNames ?? start.mcpServerNames ?? [];
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !/^[\w.-]+$/.test(name))) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid MCP server name.');
  }
  const mcpServers = Object.fromEntries((probeOnly === true ? [] : ['windows-workspace', ...names])
    .map(name => [name, { type: 'sdk', name }]));
  const args = [
    ...claudePrefixArgs, '--print', '--verbose', '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--include-partial-messages', '--permission-prompt-tool', 'stdio',
    '--setting-sources', 'user', '--strict-mcp-config', '--tools', probeOnly === true ? '' : nativeTools,
  ];
  const files = new Map();
  const settings = path.join(sessionDir, 'settings.json');
  args.push('--settings', settings);
  files.set(settings, JSON.stringify({ permissions }));
  if (probeOnly === true) {
    args.push('--mcp-config', JSON.stringify({ mcpServers }));
  } else {
    const config = path.join(sessionDir, 'mcp.json');
    args.push('--mcp-config', config);
    files.set(config, JSON.stringify({ mcpServers }));
  }
  const prompts = [bridgePrompt, appendSystemPrompt].filter(value => value != null);
  if (prompts.some(value => typeof value !== 'string')) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'System prompt additions must be strings.');
  }
  if (prompts.some(Boolean)) {
    const prompt = path.join(sessionDir, 'prompt.txt');
    args.push('--append-system-prompt-file', prompt);
    files.set(prompt, prompts.filter(Boolean).join('\n\n'));
  }
  args.push(...callerArgs(cliArgs));
  return {
    command: claudeBin, args, files,
    options: {
      cwd: projectDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...env, ENABLE_TOOL_SEARCH: 'false' },
    },
  };
}

export async function stageProjectMedia(projectDir, { sha256, ext, base64 }, {
  maxProjectBytes = MAX_PROJECT_MEDIA_BYTES,
} = {}) {
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256) || !mediaExtensions.has(ext)) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid media hash or extension.');
  }
  if (typeof base64 !== 'string' || base64.length > Math.ceil(MAX_MEDIA_BYTES / 3) * 4
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid media encoding or size.');
  }
  const bytes = Buffer.from(base64, 'base64');
  sha256 = sha256.toLowerCase();
  if (bytes.length > MAX_MEDIA_BYTES || bytes.toString('base64') !== base64
      || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Media data does not match its encoding, hash or size limit.');
  }
  const directory = path.join(projectDir, '.bridge-media');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const remotePath = path.join(directory, sha256 + ext);
  const existing = await lstatIfPresent(remotePath);
  if (existing?.isFile() && existing.size === bytes.length) {
    return { remotePath, sha256, reused: true };
  }
  let total = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isFile() && !entry.name.startsWith('.pending-')) {
      total += (await fs.stat(path.join(directory, entry.name)).catch(() => ({ size: 0 }))).size;
    }
  }
  if (total + bytes.length > maxProjectBytes) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Project media storage limit exceeded.');
  }
  try {
    await publishFile(remotePath, bytes);
    return { remotePath, sha256, reused: false };
  } catch (error) {
    if (error.code === 'EEXIST') return { remotePath, sha256, reused: true };
    throw error;
  }
}

export async function runRelay({
  input = process.stdin, output = process.stdout, env = process.env,
  claudeBin = env.CLAUDE_VPS_CLAUDE_BIN ?? 'claude', claudePrefixArgs = [],
  workspaceRoot = env.CLAUDE_VPS_WORKSPACE_ROOT ?? defaultWorkspaceRoot(),
  tempRoot = os.tmpdir(), spawnImpl = spawn, signal, shutdownGraceMs = 500,
} = {}) {
  let child, childClosed, sessionDir, projectDir, stopping = false, accepting = true;
  let pending = Promise.resolve();
  let queuedFrames = 0;
  let fatalError;
  let resolveStop;
  const stopped = new Promise(resolve => { resolveStop = resolve; });
  const requestStop = () => {
    accepting = false;
    stopping = true;
    input.pause();
    resolveStop();
  };
  const outputFailed = error => { fatalError ??= error; requestStop(); };
  const writer = createFrameWriter(output, { onError: outputFailed });
  const outputDone = finished(output, { readable: false, cleanup: true }).catch(outputFailed);
  function send(frame) {
    try { writer.send(frame); }
    catch (error) { outputFailed(error); }
  }
  function report(error, id) {
    const known = protocolCodes.has(error.code);
    send({ type: 'error', id, code: known ? error.code : ErrorCode.INTERNAL_ERROR,
      message: known ? error.message : 'Relay operation failed.' });
  }
  const fail = error => {
    fatalError ??= error;
    report(error);
    requestStop();
  };
  const inputClosed = () => { accepting = false; void pending.then(requestStop); };
  const abort = () => requestStop();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const cliVersion = await checkClaudeVersion(claudeBin, { claudePrefixArgs, env, signal });
    if (stopping || signal?.aborted) return;
    send(createHandshakeFrame({ role: 'remote', version: PROTOCOL_VERSION, cliVersion }));
    if (fatalError || stopping) return;
    input.once('close', inputClosed);
    readFrames(input, frame => {
      if (!accepting) return;
      input.pause();
      queuedFrames++;
      pending = pending.then(async () => {
        if (!stopping) await handleFrame(frame);
        if (--queuedFrames === 0 && accepting) input.resume();
      }).catch(fail);
    }, { onEnd: inputClosed, onError: fail });
    if (input.destroyed || input.readableEnded) inputClosed();
    await stopped;
  } catch (error) {
    if (!signal?.aborted) fail(error);
  } finally {
    requestStop();
    signal?.removeEventListener('abort', abort);
    input.removeListener('close', inputClosed);
    await pending;
    try {
      if (child) {
        let timer;
        if (child.exitCode === null && child.signalCode === null) {
          child.stdin.end();
          timer = setTimeout(() => {
            if (!child.kill('SIGTERM')) return;
            timer = setTimeout(() => child.kill('SIGKILL'), shutdownGraceMs);
          }, shutdownGraceMs);
        }
        try {
          const exit = await childClosed;
          if (sessionDir) { await fs.rm(sessionDir, { recursive: true, force: true }); sessionDir = undefined; }
          send({ type: 'exit', ...exit });
        } finally { clearTimeout(timer); }
      }
    } finally {
      try { if (sessionDir) await fs.rm(sessionDir, { recursive: true, force: true }); }
      finally { writer.end(); await outputDone; }
    }
  }
  if (fatalError) throw fatalError;

  async function handleFrame(frame) {
    switch (frame?.type) {
      case 'handshake': validateHandshake(frame); return;
      case 'start': {
        if (child) throw failure(ErrorCode.CONFLICT, 'A Claude session already started.');
        callerArgs(frame.cliArgs ?? []);
        projectDir = await prepareProjectDir(workspaceRoot, frame);
        sessionDir = await fs.mkdtemp(path.join(tempRoot, 'claude-vps-relay-'));
        const spec = buildClaudeSpawnSpec(frame, { claudeBin, claudePrefixArgs, env, projectDir, sessionDir });
        for (const [file, contents] of spec.files) await fs.writeFile(file, contents, { mode: 0o600 });
        if (stopping) return;
        child = spawnImpl(spec.command, spec.args, spec.options);
        childClosed = new Promise(resolve => child.once('close', (code, signal) => { resolve({ code, signal }); requestStop(); }));
        child.on('error', fail);
        child.stdin.on('error', error => { if (error.code !== 'EPIPE' && !stopping) fail(error); });
        createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => send({ type: 'claude_out', line }));
        child.stderr.setEncoding('utf8').on('data', text => send({ type: 'claude_err', text }));
        return;
      }
      case 'claude_in':
        if (!child || typeof frame.line !== 'string' || /[\r\n]/.test(frame.line)) {
          throw failure(ErrorCode.INVALID_FRAME, 'Expected a Claude input line after start.');
        }
        if (child.stdin.writableLength + Buffer.byteLength(frame.line) + 1 > MAX_FRAME_BYTES) {
          throw failure(ErrorCode.BACKPRESSURE_EXCEEDED, 'Claude input queue exceeds limit.');
        }
        child.stdin.write(frame.line + '\n');
        return;
      case 'media_stage':
        try {
          if (!child) throw failure(ErrorCode.INVALID_FRAME, 'Expected start before media staging.');
          const staged = await stageProjectMedia(projectDir, frame);
          send({ type: 'media_staged', id: frame.id, ...staged });
        } catch (error) { report(error, frame.id); }
        return;
      case 'stop': requestStop(); return;
      default: throw failure(ErrorCode.INVALID_FRAME, 'Unknown relay frame.');
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: { health: { type: 'boolean' }, 'workspace-root': { type: 'string' }, 'claude-bin': { type: 'string' } },
  });
  const claudeBin = values['claude-bin'] ?? process.env.CLAUDE_VPS_CLAUDE_BIN ?? 'claude';
  if (values.health) {
    const cliVersion = await checkClaudeVersion(claudeBin);
    process.stdout.write(JSON.stringify({ ok: true, version: PROTOCOL_VERSION, cliVersion }) + '\n');
    return;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, abort);
  try { await runRelay({ claudeBin, workspaceRoot: values['workspace-root'], signal: controller.signal }); }
  finally { for (const signal of signals) process.removeListener(signal, abort); }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return pathToFileURL(process.argv[1]).href === import.meta.url; }
}

if (isMainModule()) {
  main().catch(error => {
    const code = protocolCodes.has(error.code) ? error.code : ErrorCode.INTERNAL_ERROR;
    process.stderr.write(code + '\n');
    process.exitCode = 1;
  });
}
