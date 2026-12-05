import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { openSshSession, runSshOneShot } from '../core/ssh.mjs';

const exec = promisify(execFile);
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const instanceId = 'claude-vps';
const entry = 'src/t3/bridge.mjs';
const executable = 'claude-vps.exe';
const releasePattern = /^v2-[0-9a-f-]{36}$/;
const json = value => JSON.stringify(value, null, 2) + '\n';
const hash = bytes => bytes === undefined ? null : createHash('sha256').update(bytes).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function paths({ homeDir = process.env.USERPROFILE || os.homedir(), installDir,
  t3Home = path.join(homeDir, '.t3'), settingsPath = path.join(t3Home, 'userdata', 'settings.json'),
  configPath, rollbackPath } = {}) {
  const bridgeHome = path.join(homeDir, '.claude-vps');
  const root = path.resolve(installDir ?? path.join(bridgeHome, 'v2'));
  return {
    root, bridgeHome, settingsPath, t3Home,
    legacyPlugin: path.join(homeDir, '.codexhost', 'plugins', 'claude-vps'),
    releases: path.join(root, 'releases'), active: path.join(root, 'active.json'),
    configPath: configPath ?? path.join(root, 'config.json'),
    rollbackPath: rollbackPath ?? path.join(root, 'provider-rollback.json'),
    defaultHome: path.join(t3Home, 'integrations', 'claude-vps-native', 'claude-home'),
    legacyBinaries: [path.join(bridgeHome, 'shim', 'claude-vps-shim.exe'),
      path.join(t3Home, 'integrations', 'claude-vps-native', 'claude-vps-shim.exe')],
  };
}

async function readOptional(file) {
  try { return await fs.readFile(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function parse(bytes) {
  if (bytes === undefined) return undefined;
  const value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!object(value)) throw new Error('Expected a JSON object');
  return value;
}

async function atomicWrite(file, bytes, beforeRename) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.pending-${randomUUID()}`);
  try {
    await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await beforeRename?.();
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

async function withLock(file, operation) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  try { await fs.mkdir(file); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stat = await fs.stat(file).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > 60_000) {
      await fs.rm(file, { recursive: true, force: true });
      await fs.mkdir(file);
    } else {
      throw new Error('Another manage operation holds the lock. Retry after it finishes.');
    }
  }
  try { return await operation(); }
  finally { await fs.rmdir(file).catch(() => {}); }
}

function validateConfig(config) {
  if (typeof config.sshHost !== 'string' || !/^[\w.:%@][\w.:%@-]*$/.test(config.sshHost)) {
    throw new Error('A valid SSH host or SSH alias is required');
  }
  for (const key of ['remoteRoot', 'remoteNode', 'remoteClaude', 'remoteWorkspaceRoot']) {
    if (config[key] === undefined && key === 'remoteWorkspaceRoot') continue;
    if (typeof config[key] !== 'string' || !config[key] || /[\0\r\n]/.test(config[key])) {
      throw new Error(`Invalid ${key}`);
    }
  }
  return config;
}

export async function configureBridge(input, options = {}) {
  const { root, bridgeHome, legacyPlugin, configPath } = paths(options);
  return withLock(`${configPath}.lock`, async () => {
    const old = parse(await readOptional(configPath)) ?? {};
    const legacyFiles = options.legacyConfigPath ? [options.legacyConfigPath] : [
      path.join(bridgeHome, 'config.json'), path.join(bridgeHome, 'shim', 'bridge-config.json'),
      path.join(options.repoRoot ?? sourceRoot, 'bridge-config.local.json'), path.join(legacyPlugin, 'bridge-config.json'),
    ];
    let legacy;
    for (const file of legacyFiles) {
      legacy = parse(await readOptional(file));
      if (legacy) break;
    }
    const stateDir = old.stateDir ?? path.join(root, 'state');
    const machineFile = path.join(stateDir, 'machine-id');
    const existingId = (await readOptional(machineFile))?.toString().trim();
    const legacyIds = options.legacyMachineIdPath ? [options.legacyMachineIdPath] : [
      path.join(bridgeHome, 'state', 'machine-id'), path.join(bridgeHome, 'shim', 'state', 'machine-id'),
      path.join(legacyPlugin, 'runtime', 'state', 'machine-id'),
      path.join(legacyPlugin, 'plugin', 'runtime', 'state', 'machine-id'),
    ];
    let legacyId;
    if (!existingId && !old.machineId) {
      for (const file of legacyIds) {
        legacyId = (await readOptional(file))?.toString().trim();
        if (legacyId) break;
      }
    }
    const remoteWorkspaceRoot = input.remoteWorkspaceRoot ?? old.remoteWorkspaceRoot
      ?? (legacy && (legacy.remoteWorkspaceRoot ?? legacy.workspaceRoot ?? '~/windows-local-work'));
    const config = validateConfig({
      sshHost: input.sshHost ?? old.sshHost ?? legacy?.sshHost,
      remoteRoot: input.remoteRoot ?? old.remoteRoot ?? '~/.claude-vps/v2',
      remoteNode: input.remoteNode ?? old.remoteNode ?? legacy?.remoteNode ?? legacy?.remoteNodeExecutable ?? 'node',
      remoteClaude: input.remoteClaude ?? old.remoteClaude ?? legacy?.remoteClaude ?? legacy?.remoteClaudeExecutable ?? 'claude',
      ...(remoteWorkspaceRoot === undefined ? {} : { remoteWorkspaceRoot }),
      stateDir,
      machineId: existingId || old.machineId || legacy?.machineId || legacyId || randomUUID(),
    });
    await fs.mkdir(stateDir, { recursive: true });
    try { await fs.writeFile(machineFile, config.machineId + '\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if ((await fs.readFile(machineFile, 'utf8')).trim() !== config.machineId) throw new Error('Machine identity changed during configuration');
    }
    await atomicWrite(configPath, json(config));
    return config;
  });
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(a) === normalize(b);
}

function managedBinary(binaryPath, layout) {
  return typeof binaryPath === 'string' && path.isAbsolute(binaryPath)
    && releasePattern.test(path.basename(path.dirname(binaryPath)))
    && samePath(path.dirname(path.dirname(binaryPath)), layout.releases)
    && samePath(binaryPath, path.join(path.dirname(binaryPath), executable));
}

async function readSettings(file) {
  const original = await readOptional(file);
  const data = parse(original) ?? {};
  data.providerInstances ??= {};
  if (!object(data.providerInstances)) throw new Error('Invalid T3 providerInstances');
  return { original, data };
}

async function assertUnchanged(file, original) {
  if (hash(await readOptional(file)) !== hash(original)) throw new Error('T3 settings changed concurrently (SHA-256 mismatch)');
}

export async function registerT3Provider(binaryPath, options = {}) {
  if (!path.isAbsolute(binaryPath)) throw new Error('Expected an absolute provider binaryPath');
  const layout = paths(options);
  const { settingsPath, rollbackPath } = layout;
  return withLock(`${settingsPath}.claude-vps-lock`, async () => {
    const { original, data } = await readSettings(settingsPath);
    const prior = data.providerInstances[instanceId];
    const oldBinary = prior?.config?.binaryPath;
    const savedRollback = await readOptional(rollbackPath);
    const previous = parse(savedRollback);
    const owns = prior?.driver === 'claudeAgent' && [binaryPath, ...layout.legacyBinaries,
      ...(options.legacyBinaryPaths ?? []), previous?.installedBinaryPath].some(candidate => samePath(candidate, oldBinary));
    if (Object.hasOwn(data.providerInstances, instanceId) && !owns
        && !(prior?.driver === 'claudeAgent' && managedBinary(oldBinary, layout)) && !options.confirmTakeover) {
      throw new Error('T3 provider claude-vps belongs to a different configuration');
    }
    if (prior?.driver === 'claudeAgent' && samePath(oldBinary, binaryPath)) return prior;
    const homePath = prior?.config?.homePath ?? layout.defaultHome;
    const updated = {
      ...prior, driver: 'claudeAgent', displayName: prior?.displayName ?? 'Claude VPS', enabled: prior?.enabled ?? true,
      config: { enabled: true, ...prior?.config, binaryPath, homePath },
    };
    const record = previous && samePath(previous.installedBinaryPath, oldBinary)
      ? { ...previous, installedBinaryPath: binaryPath }
      : { previousBinaryPath: oldBinary ?? null, previousProvider: prior ?? null, installedBinaryPath: binaryPath };
    if (prior && prior.driver !== 'claudeAgent') record.restoreFullProvider = true;
    data.providerInstances[instanceId] = updated;
    await options.beforeSettingsWrite?.();
    await assertUnchanged(settingsPath, original);
    if (homePath === layout.defaultHome) await fs.mkdir(homePath, { recursive: true });
    await atomicWrite(rollbackPath, json(record));
    try { await atomicWrite(settingsPath, json(data), () => assertUnchanged(settingsPath, original)); }
    catch (error) {
      if (savedRollback) await atomicWrite(rollbackPath, savedRollback);
      else await fs.rm(rollbackPath, { force: true });
      throw error;
    }
    return updated;
  });
}

export async function rollbackT3Provider(options = {}) {
  const { settingsPath, rollbackPath } = paths(options);
  return withLock(`${settingsPath}.claude-vps-lock`, async () => {
    const record = parse(await readOptional(rollbackPath));
    if (!record) return { changed: false };
    const { original, data } = await readSettings(settingsPath);
    const prior = data.providerInstances[instanceId];
    if (isDeepStrictEqual(prior ?? null, record.previousProvider)
        || (record.previousBinaryPath && samePath(prior?.config?.binaryPath, record.previousBinaryPath))) {
      await fs.rm(rollbackPath, { force: true });
      return { changed: false };
    }
    if (prior?.driver !== 'claudeAgent' || !samePath(prior.config?.binaryPath, record.installedBinaryPath)) {
      throw new Error('T3 provider changed since registration. Review its current binaryPath before rollback.');
    }
    if (record.restoreFullProvider || (record.previousProvider && !record.previousBinaryPath)) {
      data.providerInstances[instanceId] = record.previousProvider;
    } else if (record.previousBinaryPath) prior.config.binaryPath = record.previousBinaryPath;
    else delete data.providerInstances[instanceId];
    await options.beforeSettingsWrite?.();
    await atomicWrite(settingsPath, json(data), () => assertUnchanged(settingsPath, original));
    await fs.rm(rollbackPath, { force: true });
    return { changed: true, previousBinaryPath: record.previousBinaryPath };
  });
}

export async function buildLauncher(directory, { repoRoot = sourceRoot, nodePath = process.execPath,
  windowsDir = process.env.WINDIR || 'C:\\Windows', selfTest = true } = {}) {
  let compiler;
  for (const framework of ['Framework64', 'Framework']) {
    const candidate = path.join(windowsDir, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
    if (await fs.access(candidate).then(() => true, () => false)) { compiler = candidate; break; }
  }
  if (!compiler) throw new Error('.NET Framework v4.0.30319 csc.exe is required');
  const binaryPath = path.join(directory, executable);
  const settings = { timeout: 30000, windowsHide: true };
  await exec(compiler, ['/nologo', `/out:${binaryPath}`, path.join(repoRoot, 'src/launcher/launcher.cs')], settings);
  await fs.writeFile(path.join(directory, 'node-path.txt'), nodePath + '\n');
  await fs.writeFile(path.join(directory, 'entry.txt'), entry + '\n');
  if (selfTest) {
    const result = await exec(binaryPath, ['--self-test'], settings);
    if (JSON.parse(result.stdout).ok !== true) throw new Error('Launcher self-test failed');
  }
  return binaryPath;
}

export async function installLocal(options = {}) {
  const layout = paths(options);
  const repoRoot = options.repoRoot ?? sourceRoot;
  await fs.mkdir(layout.releases, { recursive: true });
  const version = `v2-${randomUUID()}`;
  const staging = await fs.mkdtemp(path.join(layout.releases, '.stage-'));
  const releaseDir = path.join(layout.releases, version);
  try {
    const files = ['package.json', 'src/shared/wire.mjs', 'src/cli/manage.mjs'];
    for (const directory of ['src/core', 'src/t3']) {
      for (const file of await fs.readdir(path.join(repoRoot, directory), { withFileTypes: true })) {
        if (file.isFile() && file.name.endsWith('.mjs')) files.push(`${directory}/${file.name}`);
      }
    }
    for (const file of files) {
      const destination = path.join(staging, file);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(path.join(repoRoot, file), destination);
    }
    await (options.buildLauncher ?? buildLauncher)(staging, { ...options, repoRoot });
    await fs.rename(staging, releaseDir);
    const installed = { version, releaseDir, binaryPath: path.join(releaseDir, executable) };
    if (options.activate !== false) await atomicWrite(layout.active, json(installed));
    return installed;
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
}

function remotePath(value) {
  return value === '~' ? '"$HOME"' : value.startsWith('~/') ? '"$HOME"/' + shellQuote(value.slice(2)) : shellQuote(value);
}

function healthCommand(config, relay) {
  return `${remotePath(config.remoteNode)} ${relay} --health --claude-bin ${remotePath(config.remoteClaude)}`;
}

async function uploadScript(config, script) {
  const signal = AbortSignal.timeout(30000);
  const session = await openSshSession(config, 'bash -s', { signal, readyCheck: () => true });
  let stdout = '';
  session.stdout.on('data', chunk => { stdout = (stdout + chunk.toString()).slice(0, 65536); });
  session.stdin.on('error', () => session.kill());
  session.stdin.end(script);
  return { ...await session.closed, stdout, route: session.route };
}

export async function deployRemote(input, options = {}) {
  const config = validateConfig({ remoteNode: 'node', remoteClaude: 'claude', ...input });
  const repoRoot = options.repoRoot ?? sourceRoot;
  const [wire, relay, versioning] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'src/shared/wire.mjs')),
    fs.readFile(path.join(repoRoot, 'src/remote/relay.mjs')),
    import(pathToFileURL(path.join(repoRoot, 'src/remote/relay.mjs')).href),
  ]);
  const version = `v2-${randomUUID()}`;
  const setPaths = `root=${remotePath(config.remoteRoot)}\nrelease="$root/releases/${version}"\n`;
  const cleanup = 'rm -f -- "$release/wire.mjs" "$release/relay.mjs"; rmdir -- "$release"';
  const transfer = [ ['wire.mjs', wire], ['relay.mjs', relay] ].map(([name, bytes]) =>
    `base64 -d > "$release/${name}" <<'RELEASE_DATA'\n${bytes.toString('base64').match(/.{1,76}/g)?.join('\n') ?? ''}\nRELEASE_DATA`).join('\n');
  const script = `set -eu\numask 077\n${setPaths}mkdir -p -- "$root/releases"\nmkdir -- "$release"\ntrap '${cleanup}' EXIT\n${transfer}\n${healthCommand(config, '"$release/relay.mjs"')}\ntrap - EXIT\n`;
  const oneShot = options.runSshOneShot ?? runSshOneShot;
  let staged;
  try { staged = await (options.uploadScript ?? uploadScript)(config, script); }
  catch (error) { throw new Error('Remote staging failed. The current symlink was left intact. Staging cleanup is unconfirmed.', { cause: error }); }
  const pinned = staged.route ? { ...config, sshRoutes: [staged.route] } : config;
  let health;
  try {
    health = JSON.parse(staged.stdout);
    const cliVersion = typeof health?.cliVersion === 'string' && versioning.parseClaudeVersion(health.cliVersion);
    if (staged.code !== 0 || health?.ok !== true || cliVersion !== health.cliVersion
        || versioning.compareSemver(cliVersion, versioning.MIN_CLAUDE_VERSION) < 0) throw new Error('Invalid relay health');
  } catch (error) {
    let cleaned = false;
    if (staged.code === 0) {
      const result = await oneShot(pinned, `set -eu\n${setPaths}${cleanup}`).catch(() => null);
      cleaned = result?.code === 0;
    }
    throw new Error(`Remote health check failed. The current symlink was left intact. ${cleaned ? 'Staged release cleanup completed.' : 'Staged release cleanup is unconfirmed.'}`, { cause: error });
  }
  const target = `releases/${version}`;
  const switchScript = `set -eu\n${setPaths}link="$root/.current-${version}"\ntrap 'rm -f -- "$link"' EXIT\nln -s -- '${target}' "$link"\nmv -Tf -- "$link" "$root/current"\n`;
  const switched = await oneShot(pinned, switchScript).catch(() => null);
  if (switched?.code !== 0) {
    const observed = await oneShot(pinned,
      `set -eu\n${setPaths}if test -L "$root/current"; then readlink -- "$root/current"; else printf '\\n'; fi`).catch(() => null);
    if (observed?.code !== 0) throw new Error('Remote switch outcome is unconfirmed. Inspect current before retrying. The staged release was retained.');
    if (observed.stdout.trim() !== target) throw new Error('Remote switch failed. Current does not point at the staged release. The staged release was retained.');
    return { version, health, switched: true, recoveredAcknowledgement: true };
  }
  return { version, health, switched: true };
}

export async function getStatus(options = {}) {
  const layout = paths(options);
  const config = parse(await readOptional(layout.configPath));
  const active = parse(await readOptional(layout.active));
  const { data } = await readSettings(layout.settingsPath);
  const provider = data.providerInstances[instanceId];
  const status = {
    configured: Boolean(config), active, binaryPath: provider?.config?.binaryPath ?? null,
    rollbackAvailable: Boolean(await readOptional(layout.rollbackPath)),
  };
  if (options.live) {
    if (!config) throw new Error('Run configure before requesting live status');
    validateConfig(config);
    const relay = `${remotePath(config.remoteRoot)}/current/relay.mjs`;
    const result = await (options.runSshOneShot ?? runSshOneShot)(config, healthCommand(config, relay));
    if (result?.code !== 0) throw new Error(`Remote health check failed (${result?.category ?? 'unknown'})`);
    status.remote = JSON.parse(result.stdout);
    if (status.remote?.ok !== true) throw new Error('Remote health check failed');
  }
  return status;
}

export async function uninstallBridge(options = {}) {
  const layout = paths(options);
  return withLock(path.join(layout.root, '.manage-lock'), async () => {
    const rollback = await rollbackT3Provider(options);
    const { data } = await readSettings(layout.settingsPath);
    if (Object.values(data.providerInstances).some(provider => managedBinary(provider?.config?.binaryPath, layout))) {
      throw new Error('A T3 provider still references a v2 release');
    }
    const releases = await fs.readdir(layout.releases).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const release of releases.filter(name => releasePattern.test(name))) {
      await fs.rm(path.join(layout.releases, release), { recursive: true, force: true });
    }
    await fs.rm(layout.active, { force: true });
    if (options.removeConfig) await fs.rm(layout.configPath, { force: true });
    return { uninstalled: true, configRemoved: Boolean(options.removeConfig), rollback, remoteRetained: true };
  });
}

const commands = {
  configure: { 'ssh-host': 'string', 'remote-root': 'string', 'remote-node': 'string', 'remote-claude': 'string' },
  install: { 'skip-remote': 'boolean', 'skip-t3': 'boolean', 'confirm-takeover': 'boolean' },
  status: { live: 'boolean' }, rollback: {}, uninstall: { 'remove-config': 'boolean' },
};

export async function runManageCli([command, ...args], options = {}) {
  if (!Object.hasOwn(commands, command)) throw new Error('Usage: manage <configure|install|status|rollback|uninstall>');
  const { values } = parseArgs({ args, options: Object.fromEntries(Object.entries(commands[command])
    .map(([key, type]) => [key, { type }])) });
  switch (command) {
    case 'configure': {
      if (!values['ssh-host']) throw new Error('configure requires --ssh-host');
      const config = await configureBridge({ sshHost: values['ssh-host'], remoteRoot: values['remote-root'],
        remoteNode: values['remote-node'], remoteClaude: values['remote-claude'] }, options);
      return { configured: true, configPath: paths(options).configPath, machineId: config.machineId };
    }
    case 'install': {
      const layout = paths(options);
      return withLock(path.join(layout.root, '.manage-lock'), async () => {
        const config = parse(await readOptional(layout.configPath));
        if (!config) throw new Error('Run configure before install');
        const local = await installLocal({ ...options, activate: false });
        let remote = null;
        try {
          if (!values['skip-remote']) remote = await deployRemote(config, options);
        } catch (error) {
          await fs.rm(local.releaseDir, { recursive: true, force: true });
          throw error;
        }
        try {
          await atomicWrite(layout.active, json(local));
          if (!values['skip-t3']) await registerT3Provider(local.binaryPath, {
            ...options, confirmTakeover: values['confirm-takeover'] ?? options.confirmTakeover,
          });
        } catch (error) {
          if (remote) throw new Error(`Remote release ${remote.version} is active. Local activation or T3 registration failed. ${error.message}`, { cause: error });
          throw error;
        }
        return { local, remote, registered: !values['skip-t3'] };
      });
    }
    case 'status': return getStatus({ ...options, live: values.live });
    case 'rollback': return rollbackT3Provider(options);
    case 'uninstall': return uninstallBridge({ ...options, removeConfig: values['remove-config'] });
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return pathToFileURL(process.argv[1]).href === import.meta.url; }
}

if (isMainModule()) {
  runManageCli(process.argv.slice(2)).then(result => process.stdout.write(json(result))).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
