import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsFlags, existsSync, realpathSync } from 'node:fs';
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
const baseNativeTools = [
  'AskUserQuestion', 'WebSearch', 'WebFetch', 'TodoWrite', 'TaskCreate',
  'TaskUpdate', 'TaskList', 'TaskGet', 'ExitPlanMode', 'EnterPlanMode', 'ToolSearch', 'Agent',
];
// Read is offered with VPS access: copied files and oversized tool results live on this machine.
// Read comes with Bash so saved output can be recovered; the Windows PreToolUse hook limits which paths it opens.
const nativeToolList = (enableBash) => [
  ...(enableBash ? ['Bash', 'Read'] : []), ...baseNativeTools,
].join(',');
const readRules = ['read', 'grep', 'glob'].map(name => `mcp__windows-workspace__${name}`);

// Fixed RemoteCommand scripts adapted from CC Desk Tunnel (Apache-2.0, commit 479f0ee; see NOTICE).
// `| Out-Default` formats and prints the script's objects before `exit`; without it, objects that
// need formatting (Get-Location, Get-ChildItem, ...) and all output after them are lost.
const PWSH_SCRIPT_FROM_STDIN =
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Console]::InputEncoding;'
  + '$PSStyle.OutputRendering=[Management.Automation.OutputRendering]::PlainText;$s=[Console]::In.ReadToEnd();'
  + '$global:LASTEXITCODE=$null;& ([scriptblock]::Create($s))|Out-Default;if($null -ne $LASTEXITCODE){exit $LASTEXITCODE};exit [int](-not $?)';
const PWSH_REMOTE_COMMAND = `"%CLAUDE_VPS_PWSH%" -NoLogo -NoProfile -NonInteractive -Command "${PWSH_SCRIPT_FROM_STDIN}"`;
const BASH_REMOTE_COMMAND = 'chcp.com 65001 >nul & "%CLAUDE_VPS_BASH%" -s';

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function findSystemProgram(name, env = process.env) {
  for (const dir of String(env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return path.posix.join('/usr/bin', name);
}

export function validateTerminalSpec(terminal) {
  if (!terminal || typeof terminal !== 'object' || Array.isArray(terminal)) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Terminal SSH config must be an object.');
  }
  const { port, username, privateKey, hostPublicKey } = terminal;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid terminal SSH loopback port.');
  }
  if (typeof username !== 'string' || !username.trim() || /[\0\r\n"]/.test(username)) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid terminal SSH username.');
  }
  if (typeof privateKey !== 'string' || !privateKey.includes('PRIVATE KEY') || privateKey.includes('\0')) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid terminal SSH private key.');
  }
  if (typeof hostPublicKey !== 'string' || !/^[A-Za-z0-9@._+-]+\s+[A-Za-z0-9+/=]+$/.test(hostPublicKey.trim())) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid terminal SSH host public key.');
  }
  const rawShells = Array.isArray(terminal.shells) ? terminal.shells : ['pwsh'];
  const shells = [...new Set(rawShells.filter(s => s === 'pwsh' || s === 'bash'))];
  if (!shells.includes('pwsh')) shells.unshift('pwsh');
  return {
    port,
    username: username.trim(),
    privateKey: privateKey.endsWith('\n') ? privateKey : privateKey + '\n',
    hostPublicKey: hostPublicKey.trim(),
    shells,
  };
}

export function buildSessionSshFiles(sshDir, rawTerminal, { platform = process.platform, env = process.env } = {}) {
  if (/[\0\r\n"]/.test(sshDir)) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Unsupported session SSH directory path.');
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const terminal = validateTerminalSpec(rawTerminal);
  const identityFile = pathApi.join(sshDir, 'identity');
  const knownHostsFile = pathApi.join(sshDir, 'known_hosts');
  const configFile = pathApi.join(sshDir, 'config');
  const binDir = pathApi.join(sshDir, 'bin');
  const muxPath = pathApi.join(sshDir, 'mux');
  const useMux = platform !== 'win32' && Buffer.byteLength(muxPath, 'utf8') <= 88;
  const hostAliases = ['device', ...terminal.shells.map(shell => `device-${shell}`)];
  const shellBlocks = terminal.shells.flatMap(shell => {
    const cmd = (shell === 'bash' ? BASH_REMOTE_COMMAND : PWSH_REMOTE_COMMAND).replaceAll('%', '%%');
    return [`Host device-${shell}`, `  RemoteCommand ${cmd}`, '  RequestTTY no'];
  });
  const configText = [
    ...shellBlocks,
    `Host ${hostAliases.join(' ')}`,
    '  HostName 127.0.0.1',
    '  ProxyCommand none',
    `  Port ${terminal.port}`,
    `  User ${JSON.stringify(terminal.username)}`,
    `  IdentityFile "${identityFile.replaceAll('\\', '/')}"`,
    `  UserKnownHostsFile "${knownHostsFile.replaceAll('\\', '/')}"`,
    '  IdentitiesOnly yes',
    '  BatchMode yes',
    '  StrictHostKeyChecking yes',
    '  ConnectTimeout 15',
    '  ServerAliveInterval 10',
    '  ServerAliveCountMax 2',
    '  ForwardAgent no',
    '  ClearAllForwardings yes',
    ...(useMux ? ['  ControlMaster auto', `  ControlPath "${muxPath}"`, '  ControlPersist 600'] : []),
    '',
  ].join('\n');
  const files = new Map([
    [identityFile, terminal.privateKey],
    [knownHostsFile, `[127.0.0.1]:${terminal.port} ${terminal.hostPublicKey}\n`],
    [configFile, configText],
  ]);
  const modes = new Map();
  for (const name of ['ssh', 'scp', 'sftp']) {
    const wrapper = pathApi.join(binDir, name);
    const target = platform === 'win32' ? findSystemProgram(name, env) : path.posix.join('/usr/bin', name);
    const resolvedTarget = platform === process.platform ? findSystemProgram(name, env) : target;
    files.set(wrapper, `#!/bin/sh\nexec ${shQuote(resolvedTarget)} -F ${shQuote(configFile)} "$@"\n`);
    modes.set(wrapper, 0o700);
  }
  return { sshDir, binDir, configFile, muxPath: useMux ? muxPath : null, files, modes, shells: terminal.shells };
}

function buildInteractiveHookFiles(sessionDir, hookEndpoint) {
  if (!hookEndpoint || typeof hookEndpoint !== 'object' || Array.isArray(hookEndpoint)) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid interactive hookEndpoint.');
  }
  const { url, token } = hookEndpoint;
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/hook\/pre-tool-use$/.test(url)) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'hookEndpoint.url must target loopback /hook/pre-tool-use.');
  }
  if (typeof token !== 'string' || token.length < 16 || /[\0\r\n]/.test(token)) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid hookEndpoint.token.');
  }
  const tokenFile = path.join(sessionDir, 'hook.token');
  const scriptFile = path.join(sessionDir, 'hook-pre-tool-use.mjs');
  const script = [
    "import { readFileSync } from 'node:fs';",
    "import http from 'node:http';",
    `const url = new URL(${JSON.stringify(url)});`,
    `const tokenFile = ${JSON.stringify(tokenFile)};`,
    'const VALID = new Set(["allow", "deny", "ask"]);',
    'const deny = reason => { process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) + "\\n"); process.exit(0); };',
    'let token = "";',
    'try { token = readFileSync(tokenFile, "utf8").trim(); } catch { deny("Windows PreToolUse hook token unavailable."); }',
    'let body = "";',
    'process.stdin.setEncoding("utf8");',
    'for await (const chunk of process.stdin) { body += chunk; if (body.length > 1024 * 1024) deny("PreToolUse hook input exceeds limit."); }',
    'const req = http.request({ hostname: url.hostname, port: Number(url.port), path: url.pathname, method: "POST", headers: { "content-type": "application/json", "authorization": "Bearer " + token, "content-length": Buffer.byteLength(body) }, timeout: 10000 }, res => {',
    '  let out = "";',
    '  res.setEncoding("utf8");',
    '  res.on("data", chunk => { out += chunk; if (out.length > 512 * 1024) { req.destroy(); deny("Windows PreToolUse hook response too large."); } });',
    '  res.on("end", () => {',
    '    if (res.statusCode !== 200) return deny(`Windows PreToolUse hook returned HTTP ${res.statusCode}.`);',
    '    try {',
    '      const parsed = JSON.parse(out);',
    '      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return deny("Windows PreToolUse hook returned invalid JSON.");',
    '      const d = parsed.hookSpecificOutput?.permissionDecision;',
    '      if (d !== undefined && !VALID.has(d)) return deny("Windows PreToolUse hook returned invalid permissionDecision.");',
    '      process.stdout.write(JSON.stringify(parsed) + "\\n");',
    '    } catch { deny("Windows PreToolUse hook returned malformed JSON."); }',
    '  });',
    '});',
    'req.on("timeout", () => { req.destroy(); deny("Windows PreToolUse hook timed out."); });',
    'req.on("error", err => deny(`Windows PreToolUse hook unavailable: ${err.message}`));',
    'req.end(body || "{}");',
    '',
  ].join('\n');
  const nodeBin = process.execPath || 'node';
  const command = `${shQuote(nodeBin)} ${shQuote(scriptFile)}`;
  return {
    tokenFile,
    token,
    scriptFile,
    script,
    hooks: {
      PreToolUse: [
        { matcher: '^(?:Bash|Read)$', hooks: [{ type: 'command', timeout: 15, command }] },
        { matcher: '^mcp__windows[-_]workspace__(?:read|edit|write|grep|glob)$', hooks: [{ type: 'command', timeout: 15, command }] },
      ],
    },
  };
}

async function closeSessionSshMux(sessionDir, env = process.env) {
  if (process.platform === 'win32' || !sessionDir) return;
  const muxPath = path.join(sessionDir, 'ssh', 'mux');
  const configFile = path.join(sessionDir, 'ssh', 'config');
  if (!existsSync(muxPath) || !existsSync(configFile)) return;
  await execFileAsync(findSystemProgram('ssh', env), ['-F', configFile, '-O', 'exit', 'device'], {
    timeout: 2000, killSignal: 'SIGKILL',
  }).catch(() => {});
}

function workspaceRuleMatcher(rules) {
  const patterns = rules.filter(rule => typeof rule === 'string').map(rule => {
    const name = rule.split('(', 1)[0].trim().replace(/^mcp__windows_workspace(?=__|$)/, 'mcp__windows-workspace');
    const glob = name === 'mcp__windows-workspace' ? name + '__*' : name;
    return new RegExp('^' + glob.split('*')
      .map(part => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('.*') + '$');
  });
  return name => patterns.some(pattern => pattern.test(name));
}

function effectiveReadRules({ ask, deny }) {
  const restricted = workspaceRuleMatcher([...ask, ...deny]);
  return readRules.filter(name => !restricted(name));
}

function addWorkspaceReadRules(permissions) {
  permissions.allow = [...new Set([...permissions.allow, ...effectiveReadRules(permissions)])];
}
const lockedFlags = new Set([
  '--print', '-p', '--verbose', '--input-format', '--output-format',
  '--include-partial-messages', '--permission-prompt-tool', '--setting-sources',
  '--strict-mcp-config', '--tools', '--settings', '--mcp-config',
  '--append-system-prompt-file', '--append-system-prompt',
]);
const protocolCodes = new Set(Object.values(ErrorCode));
const execFileAsync = promisify(execFile);
export const defaultWorkspaceRoot = () => path.join(os.homedir(), 'claude-vps-workspaces');

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

export const RELAY_CAPABILITIES = ['transcript_read', 'terminal_ssh'];
export const MAX_TRANSCRIPT_CHUNK = 4 * 1024 * 1024;

// Hooks run on Windows but Claude Code writes transcripts here. Serve byte ranges of a
// transcript under the Claude config projects tree so the bridge can mirror it for them.
export async function readTranscriptChunk(requested, offset = 0, { env = process.env, fileId } = {}) {
  if (typeof requested !== 'string' || !requested.endsWith('.jsonl') || requested.includes('\0')) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Transcript path must be a .jsonl file.');
  }
  if (!Number.isSafeInteger(offset) || offset < 0) throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid transcript offset.');
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  let root, file;
  try {
    root = await fs.realpath(path.join(configDir, 'projects'));
    file = await fs.realpath(requested);
  } catch (error) {
    if (error.code === 'ENOENT') throw failure(ErrorCode.NOT_FOUND, 'Transcript not found.');
    throw error;
  }
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || !file.endsWith('.jsonl')) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Transcript is outside the Claude projects directory.');
  }
  const handle = await fs.open(file, fsFlags.O_RDONLY | (fsFlags.O_NOFOLLOW ?? 0) | (fsFlags.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw failure(ErrorCode.INVALID_ARGUMENT, 'Transcript must be a regular file.');
    const { size } = stat;
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    const start = offset > size || (fileId !== undefined && fileId !== identity) ? 0 : offset;
    const length = Math.min(size - start, MAX_TRANSCRIPT_CHUNK);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = length ? await handle.read(buffer, 0, length, start) : { bytesRead: 0 };
    return { relative: relative.split(path.sep).join('/'), size, offset: start, fileId: identity, base64: buffer.subarray(0, bytesRead).toString('base64') };
  } finally { await handle.close(); }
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

export async function publishFile(file, contents) {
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
    if (!(await lstatIfPresent(directory))?.isDirectory()) continue;
    const binding = path.join(directory, '.windows-project.json');
    if (!(await lstatIfPresent(binding))?.isFile()) continue;
    try {
      const saved = JSON.parse(await fs.readFile(binding, 'utf8'));
      if (bindingMatches(saved, expected)) return directory;
    } catch { /* ignore unreadable binding */ }
  }

  for (const candidate of candidates) {
    const directory = path.join(root, candidate);
    try { await fs.mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!(await lstatIfPresent(directory))?.isDirectory()) continue;
    const binding = path.join(directory, '.windows-project.json');
    if (!await lstatIfPresent(binding)) {
      try { await publishFile(binding, JSON.stringify(expected, null, 2) + '\n'); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    if (!(await lstatIfPresent(binding))?.isFile()) continue;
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
  const { probeOnly, cliArgs = [], appendSystemPrompt, bridgePrompt, terminal, allowVpsBash } = start;
  const forwarded = start.permissions ?? start.forwardedSettings?.permissions ?? {};
  const permissions = {};
  for (const category of ['allow', 'ask', 'deny']) {
    const rules = forwarded[category] ?? [];
    if (!Array.isArray(rules) || rules.some(rule => typeof rule !== 'string')) {
      throw failure(ErrorCode.INVALID_ARGUMENT, 'Permission rules must be strings.');
    }
    permissions[category] = [...new Set(rules)];
  }
  addWorkspaceReadRules(permissions);
  const names = start.localMcpServerNames ?? start.mcpServerNames ?? [];
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !/^[\w.-]+$/.test(name))) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid MCP server name.');
  }
  const loading = start.mcpAlwaysLoad ?? {};
  if (typeof loading !== 'object' || Array.isArray(loading)
      || Object.entries(loading).some(([name, value]) => !names.includes(name) || typeof value !== 'boolean')) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'MCP alwaysLoad settings must be booleans for registered servers.');
  }
  const mcpServers = Object.fromEntries((probeOnly === true ? [] : ['windows-workspace', ...names])
    .map(name => [name, { type: 'sdk', name, ...(Object.hasOwn(loading, name) && { alwaysLoad: loading[name] }) }]));
  const sshBundle = probeOnly !== true && terminal
    ? buildSessionSshFiles(path.join(sessionDir, 'ssh'), terminal, { env })
    : null;
  const enableBash = probeOnly !== true && (Boolean(sshBundle) || allowVpsBash === true);
  const toolsFlag = probeOnly === true ? '' : nativeToolList(enableBash);
  const args = [
    ...claudePrefixArgs, '--print', '--verbose', '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--include-partial-messages', '--permission-prompt-tool', 'stdio',
    '--setting-sources', 'user', '--strict-mcp-config', '--tools', toolsFlag,
  ];
  const files = new Map();
  const modes = new Map();
  if (sshBundle) {
    for (const [file, contents] of sshBundle.files) files.set(file, contents);
    for (const [file, mode] of sshBundle.modes) modes.set(file, mode);
  }
  const settings = path.join(sessionDir, 'settings.json');
  args.push('--settings', settings);
  files.set(settings, JSON.stringify({ autoMemoryEnabled: false, permissions }));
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
  const spawnEnv = { ...env };
  if (sshBundle) {
    spawnEnv.PATH = env.PATH ? `${sshBundle.binDir}${path.delimiter}${env.PATH}` : sshBundle.binDir;
  }
  return {
    command: claudeBin, args, files, modes,
    options: {
      cwd: projectDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: spawnEnv,
    },
  };
}

export async function runRelay({
  input = process.stdin, output = process.stdout, env = process.env,
  claudeBin = env.CLAUDE_VPS_CLAUDE_BIN ?? 'claude', claudePrefixArgs = [],
  workspaceRoot = env.CLAUDE_VPS_WORKSPACE_ROOT ?? defaultWorkspaceRoot(),
  tempRoot = os.tmpdir(), spawnImpl = spawn, signal, shutdownGraceMs = 500,
} = {}) {
  let child, childClosed, sessionDir, projectDir, stopping = false, accepting = true;
  const hookTranscripts = new Set();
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
    send(createHandshakeFrame({ role: 'remote', version: PROTOCOL_VERSION, cliVersion, capabilities: RELAY_CAPABILITIES }));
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
          if (sessionDir) {
            await closeSessionSshMux(sessionDir, env);
            await fs.rm(sessionDir, { recursive: true, force: true });
            sessionDir = undefined;
          }
          send({ type: 'exit', ...exit });
        } finally { clearTimeout(timer); }
      }
    } finally {
      try {
        if (sessionDir) {
          await closeSessionSshMux(sessionDir, env);
          await fs.rm(sessionDir, { recursive: true, force: true });
        }
      }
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
        await pruneStaleSessionDirs(tempRoot, 'claude-vps-relay-', 'relay.pid');
        sessionDir = await fs.mkdtemp(path.join(tempRoot, 'claude-vps-relay-'));
        await fs.chmod(sessionDir, 0o700).catch(() => {});
        await fs.writeFile(path.join(sessionDir, 'relay.pid'), `${process.pid}\n`, { mode: 0o600 });
        const spec = buildClaudeSpawnSpec(frame, { claudeBin, claudePrefixArgs, env, projectDir, sessionDir });
        for (const [file, contents] of spec.files) {
          await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          const mode = spec.modes?.get(file) ?? 0o600;
          await fs.writeFile(file, contents, { mode });
          if (process.platform !== 'win32') await fs.chmod(file, mode).catch(() => {});
        }
        if (stopping) return;
        child = spawnImpl(spec.command, spec.args, spec.options);
        childClosed = new Promise(resolve => child.once('close', (code, signal) => { resolve({ code, signal }); requestStop(); }));
        child.on('error', fail);
        child.stdin.on('error', error => { if (error.code !== 'EPIPE' && !stopping) fail(error); });
        createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
          if (line.includes('"hook_callback"')) {
            let message;
            try { message = JSON.parse(line); } catch { /* Unstructured CLI output is passed through. */ }
            if (message?.type === 'control_request' && message.request?.subtype === 'hook_callback') {
              for (const key of ['transcript_path', 'agent_transcript_path']) {
                const file = message.request.input?.[key];
                if (typeof file === 'string') hookTranscripts.add(file);
              }
            }
          }
          send({ type: 'claude_out', line });
        });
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
      case 'transcript_read':
        try {
          if (!hookTranscripts.has(frame.path)) throw failure(ErrorCode.INVALID_ARGUMENT, 'Transcript was not referenced by a hook in this session.');
          const chunk = await readTranscriptChunk(frame.path, frame.offset ?? 0, { env, fileId: frame.fileId });
          send({ type: 'transcript_chunk', id: frame.id, ...chunk });
        }
        catch (error) { report(error, frame.id); }
        return;
      case 'stop': requestStop(); return;
      default: throw failure(ErrorCode.INVALID_FRAME, 'Unknown relay frame.');
    }
  }
}

const MAX_PREPARE_BYTES = 4 * 1024 * 1024;
const STALE_INTERACTIVE_MS = 24 * 60 * 60 * 1000;

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function pruneStaleSessionDirs(tempRoot, prefix, pidFileName, now = Date.now()) {
  try {
    for (const entry of await fs.readdir(tempRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const full = path.join(tempRoot, entry.name);
      const stat = await fs.lstat(full).catch(() => null);
      if (stat && !stat.isSymbolicLink() && now - stat.mtimeMs > STALE_INTERACTIVE_MS) {
        const pidFile = path.join(full, pidFileName);
        const pidStat = await fs.lstat(pidFile).catch(() => null);
        if (pidStat?.isFile() && pidStat.size <= 32) {
          const text = (await fs.readFile(pidFile, 'utf8').catch(() => '')).trim();
          const pid = /^\d+$/.test(text) ? Number(text) : 0;
          if (Number.isSafeInteger(pid) && pid > 0 && isPidAlive(pid)) continue;
        }
        await fs.rm(full, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch { /* Best-effort stale temp pruning. */ }
}

export async function prepareInteractiveSession(payload, {
  workspaceRoot = defaultWorkspaceRoot(), tempRoot = os.tmpdir(), now = Date.now(), env = process.env,
} = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Interactive prepare payload must be a JSON object.');
  }
  const projectDir = await prepareProjectDir(workspaceRoot, payload);
  await fs.mkdir(tempRoot, { recursive: true, mode: 0o700 });
  await pruneStaleSessionDirs(tempRoot, 'claude-vps-chat-', 'shell.pid', now);
  const sessionDir = await fs.mkdtemp(path.join(tempRoot, 'claude-vps-chat-'));
  try {
    await fs.chmod(sessionDir, 0o700);
    const mcpFile = path.join(sessionDir, 'mcp.json');
    const settingsFile = path.join(sessionDir, 'settings.json');
    const promptFile = path.join(sessionDir, 'prompt.md');
    const allow = Array.isArray(payload.permissions?.allow) ? payload.permissions.allow : [];
    const ask = Array.isArray(payload.permissions?.ask) ? payload.permissions.ask : [];
    const deny = Array.isArray(payload.permissions?.deny) ? payload.permissions.deny : [];
    const includeReadRules = payload.includeWorkspaceReadRules !== false;
    const settings = {
      autoMemoryEnabled: false,
      permissions: {
        allow: [...new Set(allow)],
        ask: [...new Set(ask)],
        deny: [...new Set(deny)],
      },
    };
    if (includeReadRules) addWorkspaceReadRules(settings.permissions);
    const hasHook = Boolean(payload.hookEndpoint);
    let hookBundle = null;
    if (hasHook) {
      hookBundle = buildInteractiveHookFiles(sessionDir, payload.hookEndpoint);
      await fs.writeFile(hookBundle.tokenFile, hookBundle.token + '\n', { mode: 0o600 });
      await fs.writeFile(hookBundle.scriptFile, hookBundle.script, { mode: 0o700 });
      if (process.platform !== 'win32') await fs.chmod(hookBundle.scriptFile, 0o700).catch(() => {});
      settings.hooks = hookBundle.hooks;
    }
    // Fail safe: without a PreToolUse hook endpoint, chat 1x does NOT expose device-* SSH aliases
    // unless the user explicitly opts in via allowUnsafeChatTerminal.
    let sshBinDir = null;
    if (payload.terminal && (hasHook || payload.allowUnsafeChatTerminal === true)) {
      const sshBundle = buildSessionSshFiles(path.join(sessionDir, 'ssh'), payload.terminal, { env });
      for (const [file, contents] of sshBundle.files) {
        await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const mode = sshBundle.modes.get(file) ?? 0o600;
        await fs.writeFile(file, contents, { mode });
        if (process.platform !== 'win32') await fs.chmod(file, mode).catch(() => {});
      }
      sshBinDir = sshBundle.binDir;
    }
    const mcpConfig = payload.mcpConfig && typeof payload.mcpConfig === 'object' && !Array.isArray(payload.mcpConfig)
      ? payload.mcpConfig
      : { mcpServers: {} };
    const prompt = typeof payload.appendSystemPrompt === 'string' ? payload.appendSystemPrompt : '';
    await fs.writeFile(mcpFile, JSON.stringify(mcpConfig), { mode: 0o600 });
    await fs.writeFile(settingsFile, JSON.stringify(settings), { mode: 0o600 });
    await fs.writeFile(promptFile, prompt, { mode: 0o600 });
    const enableBash = Boolean(sshBinDir) || payload.allowVpsBash === true;
    return {
      ok: true,
      projectDir,
      sessionDir,
      mcpFile,
      settingsFile,
      promptFile,
      sshBinDir,
      terminalHooked: Boolean(sshBinDir && hasHook),
      nativeTools: nativeToolList(enableBash),
    };
  } catch (error) {
    await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function readStdinJson(stream, maxBytes = MAX_PREPARE_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw failure(ErrorCode.FRAME_TOO_LARGE, 'Interactive payload exceeds limit.');
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch {
    throw failure(ErrorCode.INVALID_ARGUMENT, 'Invalid interactive prepare JSON.');
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      health: { type: 'boolean' },
      'prepare-interactive': { type: 'boolean' },
      'workspace-root': { type: 'string' },
      'claude-bin': { type: 'string' },
    },
  });
  const claudeBin = values['claude-bin'] ?? process.env.CLAUDE_VPS_CLAUDE_BIN ?? 'claude';
  if (values.health) {
    const cliVersion = await checkClaudeVersion(claudeBin);
    process.stdout.write(JSON.stringify({ ok: true, version: PROTOCOL_VERSION, cliVersion }) + '\n');
    return;
  }
  if (values['prepare-interactive']) {
    const payload = await readStdinJson(process.stdin);
    const prepared = await prepareInteractiveSession(payload, { workspaceRoot: values['workspace-root'] });
    process.stdout.write(JSON.stringify(prepared) + '\n');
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
