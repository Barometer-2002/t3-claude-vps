import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { loadBridgeConfig } from '../core/config.mjs';
import { bundledFastctxPath, probeFastctx } from '../core/fastctx.mjs';
import { normalizeSshRoutes, remotePath, runSshInput, runSshOneShot } from '../core/ssh.mjs';
import { isSshMuxEnabled, muxStatus } from '../core/ssh-mux.mjs';
import { PROTOCOL_VERSION } from '../shared/wire.mjs';
import { replaceFile, withOwnerLock } from '../core/atomic-file.mjs';

const exec = promisify(execFile);
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const instanceId = 'claude-vps';
const entry = 'src/t3/bridge.mjs';
const executable = 'claude-vps.exe';
const acpExecutable = 'claude-vps-acp.exe';
const acpEntry = 'claude-vps-acp.mjs';
const dependencyFiles = ['deps/package.json', 'deps/package-lock.json'];
const acpFiles = [acpEntry, 'session-mirror.mjs', 'workspace-presenter.mjs', 'package.json', 'package-lock.json'];
const releasePattern = /^v2-[0-9a-f-]{36}$/;
const json = value => JSON.stringify(value, null, 2) + '\n';
const hash = bytes => bytes === undefined ? null : createHash('sha256').update(bytes).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const deploymentRoute = Symbol('deploymentRoute');

function paths({ homeDir = process.env.USERPROFILE || os.homedir(), installDir,
  t3Home = path.join(homeDir, '.t3'), settingsPath = path.join(t3Home, 'userdata', 'settings.json'),
  configPath, rollbackPath } = {}) {
  const bridgeHome = path.join(homeDir, '.claude-vps');
  const root = path.resolve(installDir ?? path.join(bridgeHome, 'v2'));
  return {
    root, bridgeHome, settingsPath, t3Home,
    binDir: path.join(root, 'bin'),
    userLocalBin: path.join(homeDir, '.local', 'bin'),
    legacyPlugin: path.join(homeDir, '.codexhost', 'plugins', 'claude-vps'),
    releases: path.join(root, 'releases'), active: path.join(root, 'active.json'),
    configPath: configPath ?? path.join(root, 'config.json'),
    rollbackPath: rollbackPath ?? path.join(root, 'provider-rollback.json'),
    defaultHome: path.join(t3Home, 'integrations', 'claude-vps-native', 'claude-home'),
    legacyBinaries: [path.join(bridgeHome, 'shim', 'claude-vps-shim.exe'),
      path.join(t3Home, 'integrations', 'claude-vps-native', 'claude-vps-shim.exe')],
  };
}

const SHIM_MARKER = 'managed-by: claude-vps';

function cliShimContents(binaryPath) {
  const winExe = binaryPath.replaceAll('%', '%%').replaceAll('"', '');
  const posixExe = binaryPath.replaceAll('\\', '/').replaceAll("'", "'\\''");
  return {
    'claude-vps.cmd': [
      '@echo off',
      `:: ${SHIM_MARKER}`,
      'if "%~1"=="" (',
      `  "${winExe}" chat`,
      ') else (',
      `  "${winExe}" %*`,
      ')',
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'),
    'claude-vps': [
      '#!/bin/sh',
      `# ${SHIM_MARKER}`,
      'if [ "$#" -eq 0 ]; then',
      `  exec '${posixExe}' chat`,
      'fi',
      `exec '${posixExe}' "$@"`,
      '',
    ].join('\n'),
  };
}

async function writeManagedShims(layout, binaryPath) {
  if (/[\r\n\0]/.test(binaryPath)) throw new Error('Invalid launcher binary path');
  const targets = [layout.binDir];
  if (await fs.stat(layout.userLocalBin).then(stat => stat.isDirectory(), () => false)) {
    targets.push(layout.userLocalBin);
  }
  const contents = cliShimContents(binaryPath);
  const written = [];
  for (const dir of targets) {
    await fs.mkdir(dir, { recursive: true });
    for (const [name, text] of Object.entries(contents)) {
      const file = path.join(dir, name);
      const existing = await readOptional(file);
      if (existing !== undefined && !existing.toString('utf8').includes(SHIM_MARKER)) continue;
      await atomicWrite(file, Buffer.from(text, 'utf8'));
      if (process.platform !== 'win32' && !name.endsWith('.cmd')) {
        await fs.chmod(file, 0o755).catch(() => {});
      }
      written.push(file);
    }
  }
  return written;
}

async function removeManagedShims(layout) {
  for (const dir of [layout.binDir, layout.userLocalBin]) {
    for (const name of ['claude-vps.cmd', 'claude-vps']) {
      const file = path.join(dir, name);
      const existing = await readOptional(file);
      if (existing !== undefined && existing.toString('utf8').includes(SHIM_MARKER)) {
        await fs.rm(file, { force: true });
      }
    }
  }
  await fs.rmdir(layout.binDir).catch(() => {});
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
  return withOwnerLock(`${configPath}.lock`, async () => {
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
    const previousHost = old.sshHost ?? legacy?.sshHost;
    const sshHost = input.sshHost ?? previousHost;
    let sshRoutes = normalizeSshRoutes(input.sshRoutes ?? old.sshRoutes ?? legacy?.sshRoutes,
      input.sshRoutes === undefined ? previousHost ?? sshHost : sshHost);
    if (input.sshRoutes === undefined && sshRoutes?.length && input.sshHost && sshHost !== previousHost) {
      const hostOf = route => typeof route === 'string' ? route : route.host;
      const primary = sshRoutes.filter(route => [previousHost, sshHost].includes(hostOf(route)));
      const rebind = route => {
        if (typeof route === 'string') return sshHost;
        const proxy = route.kind === 'cloudflared' && route.proxy?.hostname === previousHost
          ? { ...route.proxy, hostname: sshHost } : route.proxy;
        return { ...route, host: sshHost, ...(proxy && { proxy }) };
      };
      sshRoutes = [
        ...(primary.length ? primary.map(rebind) : [sshHost]),
        ...sshRoutes.filter(route => !primary.includes(route)),
      ];
      sshRoutes = [...new Map(sshRoutes.map(route => [JSON.stringify(route), route])).values()];
    }
    const sshPath = input.sshPath ?? old.sshPath ?? legacy?.sshPath ?? legacy?.sshExecutable;
    const sshMux = input.sshMux ?? old.sshMux ?? legacy?.sshMux;
    // Start from the saved file so that settings edited by hand (fastctxPath, allowVpsBash, ...) survive.
    const config = validateConfig({
      ...old,
      sshHost, ...(sshRoutes === undefined ? {} : { sshRoutes }), ...(sshPath === undefined ? {} : { sshPath }),
      ...(sshMux === undefined ? {} : { sshMux }),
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
  return withOwnerLock(`${settingsPath}.claude-vps-lock`, async () => {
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
      : {
        previousBinaryPath: oldBinary ?? null, previousProvider: prior ?? null,
        installedBinaryPath: binaryPath, installedProvider: updated,
      };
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

function restoreProviderFields(current, previous, installed, fields) {
  if (!object(previous) || !object(installed)) return;
  for (const field of fields) {
    if (!isDeepStrictEqual(current[field], installed[field])) continue;
    if (Object.hasOwn(previous, field)) current[field] = previous[field];
    else delete current[field];
  }
}

export async function rollbackT3Provider(options = {}) {
  const { settingsPath, rollbackPath } = paths(options);
  return withOwnerLock(`${settingsPath}.claude-vps-lock`, async () => {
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
    } else if (record.previousBinaryPath) {
      prior.config.binaryPath = record.previousBinaryPath;
      restoreProviderFields(prior, record.previousProvider, record.installedProvider, ['displayName', 'enabled']);
      restoreProviderFields(prior.config, record.previousProvider?.config, record.installedProvider?.config, ['enabled', 'homePath']);
    } else delete data.providerInstances[instanceId];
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
  if (options.withAcp && Number(process.versions.node.split('.')[0]) < 24) {
    throw new Error('Node.js 24 or newer is required for --with-acp');
  }
  const layout = paths(options);
  const repoRoot = options.repoRoot ?? sourceRoot;
  await fs.mkdir(layout.releases, { recursive: true });
  const version = `v2-${randomUUID()}`;
  const staging = await fs.mkdtemp(path.join(layout.releases, '.stage-'));
  const releaseDir = path.join(layout.releases, version);
  const acpDir = path.join(staging, 'acp');
  try {
    const files = ['package.json', 'LICENSE', 'LICENSE-GPL-3.0', 'LICENSE-APACHE-2.0', 'NOTICE',
      'src/shared/wire.mjs', 'src/shared/mux-streams.mjs', ...dependencyFiles];
    for (const directory of ['src/cli', 'src/core', 'src/t3']) {
      for (const file of await fs.readdir(path.join(repoRoot, directory), { withFileTypes: true })) {
        if (file.isFile() && (file.name.endsWith('.mjs') || (directory === 'src/core' && file.name.endsWith('.ps1')))) {
          files.push(`${directory}/${file.name}`);
        }
      }
    }
    if (options.withAcp) files.push(...acpFiles.map(file => `acp/${file}`));
    for (const file of files) {
      const destination = path.join(staging, file);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(path.join(repoRoot, file), destination);
    }
    await (options.buildLauncher ?? buildLauncher)(staging, { ...options, repoRoot });
    await (options.installFastctx ?? installFastctx)(path.join(staging, 'deps'));
    if (options.withAcp) {
      await (options.installAcpDependencies ?? installAcpDependencies)(acpDir);
      const acpBinary = path.join(acpDir, acpExecutable);
      await fs.copyFile(path.join(staging, executable), acpBinary);
      await fs.copyFile(path.join(staging, 'node-path.txt'), path.join(acpDir, 'node-path.txt'));
      await fs.writeFile(path.join(acpDir, 'entry.txt'), acpEntry + '\n');
      const probe = await exec(acpBinary, ['--self-test'], { timeout: 30000, windowsHide: true });
      if (JSON.parse(probe.stdout).ok !== true) throw new Error('ACP launcher self-test failed');
    }
    // Antivirus can briefly hold the binaries that were just started.
    await replaceFile(staging, releaseDir);
    const installed = { version, releaseDir, binaryPath: path.join(releaseDir, executable),
      ...(options.withAcp && { acpPath: path.join(releaseDir, 'acp', acpExecutable) }) };
    if (options.activate !== false) {
      await atomicWrite(layout.active, json(installed));
      await writeManagedShims(layout, installed.binaryPath);
    }
    return installed;
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
}

async function installLocked(directory, flags = []) {
  const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!await fs.access(npm).then(() => true, () => false)) throw new Error('npm is required to install the locked dependencies');
  await exec(process.execPath, [npm, 'ci', '--omit=dev', ...flags, '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: directory, timeout: 180000, windowsHide: true,
  });
}

async function installFastctx(directory) {
  await installLocked(directory);
  // The platform binary is an optional npm dependency, so npm succeeds even when it is absent.
  await probeFastctx({ fastctxPath: bundledFastctxPath(directory) });
}

// The optional SDK packages contain local Claude Code binaries. ACP launches the bridge shim.
const installAcpDependencies = acpDir => installLocked(acpDir, ['--omit=optional']);

function healthCommand(config, relay) {
  return `${remotePath(config.remoteNode)} ${relay} --health --claude-bin ${remotePath(config.remoteClaude)}`;
}

export async function deployRemote(input, options = {}) {
  const config = validateConfig({ remoteNode: 'node', remoteClaude: 'claude', ...input });
  const repoRoot = options.repoRoot ?? sourceRoot;
  const shared = ['wire.mjs', 'mux-streams.mjs'];
  const files = [...shared, 'relay.mjs', 'acp-session-mirror.mjs', 'ssh-mux-server.mjs'];
  const [assets, versioning] = await Promise.all([
    Promise.all(files.map(name => fs.readFile(path.join(repoRoot, shared.includes(name) ? 'src/shared' : 'src/remote', name)))),
    import(pathToFileURL(path.join(repoRoot, 'src/remote/relay.mjs')).href),
  ]);
  const version = `v2-${randomUUID()}`;
  const setPaths = `root=${remotePath(config.remoteRoot)}\nrelease="$root/releases/${version}"\n`;
  const cleanup = `rm -f -- ${files.map(name => `"$release/${name}"`).join(' ')}; rmdir -- "$release"`;
  const transfer = files.map((name, index) => [name, assets[index]]).map(([name, bytes]) =>
    `base64 -d > "$release/${name}" <<'RELEASE_DATA'\n${bytes.toString('base64').match(/.{1,76}/g)?.join('\n') ?? ''}\nRELEASE_DATA`).join('\n');
  const script = `set -eu\numask 077\n${setPaths}mkdir -p -- "$root/releases"\nmkdir -- "$release"\ntrap '${cleanup}' EXIT\n${transfer}\n${healthCommand(config, '"$release/relay.mjs"')}\ntrap - EXIT\n`;
  const oneShot = options.runSshOneShot ?? runSshOneShot;
  let staged;
  const uploadScript = options.uploadScript ?? ((target, text) => runSshInput(target, 'exec bash -s', text));
  try { staged = await uploadScript(config, script); }
  catch (error) { throw new Error('Remote staging failed. The current symlink was left intact. Staging cleanup is unconfirmed.', { cause: error }); }
  const pinned = staged.route ? { ...config, sshRoutes: [staged.route] } : config;
  let health;
  try {
    health = JSON.parse(staged.stdout);
    const cliVersion = typeof health?.cliVersion === 'string' && versioning.parseClaudeVersion(health.cliVersion);
    if (staged.code !== 0 || health?.ok !== true || health.version !== PROTOCOL_VERSION || cliVersion !== health.cliVersion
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
  // The previous target is read before switching, so a failed local activation can put the relay link back
  // (restoreRemote) even when the acknowledgement of the switch itself is lost.
  const before = await oneShot(pinned, `set -eu\n${setPaths}readlink -- "$root/current" 2>/dev/null || true\n`).catch(() => null);
  if (before?.code !== 0) throw new Error('Remote switch was not attempted: the current release link could not be read. The staged release was retained.');
  const restorable = { previous: before.stdout?.trim(), [deploymentRoute]: staged.route };
  const switchScript = `set -eu\n${setPaths}link="$root/.current-${version}"\ntrap 'rm -f -- "$link"' EXIT\nln -s -- '${target}' "$link"\nmv -Tf -- "$link" "$root/current"\n`;
  const switched = await oneShot(pinned, switchScript).catch(() => null);
  if (switched?.code !== 0) {
    const observed = await oneShot(pinned,
      `set -eu\n${setPaths}if test -L "$root/current"; then readlink -- "$root/current"; else printf '\\n'; fi`).catch(() => null);
    if (observed?.code !== 0) throw new Error('Remote switch outcome is unconfirmed. Inspect current before retrying. The staged release was retained.');
    if (observed.stdout.trim() !== target) throw new Error('Remote switch failed. Current does not point at the staged release. The staged release was retained.');
    return { version, health, switched: true, recoveredAcknowledgement: true, ...restorable };
  }
  return { version, health, switched: true, ...restorable };
}

// Puts the remote `current` link back after the local activation failed, so the installed client and the
// relay it launches keep speaking the same protocol, and drops the release that was never used.
export async function restoreRemote(input, deployment, options = {}) {
  const { version, previous } = deployment ?? {};
  if (typeof previous !== 'string' || !/^v2-[0-9a-f-]+$/.test(version ?? '')) return false;
  if (previous && !/^releases\/v2-[0-9a-f-]+$/.test(previous)) return false;
  const config = validateConfig({ remoteNode: 'node', remoteClaude: 'claude', ...input });
  const relink = previous
    ? `link="$root/.current-restore-${version}"\ntrap 'rm -f -- "$link"' EXIT\nln -s -- '${previous}' "$link"\nmv -Tf -- "$link" "$root/current"\n`
    : 'rm -f -- "$root/current"\n';
  const script = `set -eu\nroot=${remotePath(config.remoteRoot)}\n[ "$(readlink -- "$root/current")" = 'releases/${version}' ]\n${relink}rm -rf -- "$root/releases/${version}"\n`;
  const route = deployment[deploymentRoute];
  const pinned = route ? { ...config, sshRoutes: [route] } : config;
  const result = await (options.runSshOneShot ?? runSshOneShot)(pinned, script);
  return result?.code === 0;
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

export async function diagnoseBridge(options = {}) {
  const layout = paths(options);
  const checks = {};
  async function check(name, action) {
    try {
      const { status = 'pass', detail } = await action();
      checks[name] = { status, detail };
    } catch { checks[name] = { status: 'fail', detail: 'Check could not complete.' }; }
  }
  let config, active, successfulRoute;
  await check('workspace', async () => {
    const { runOfflineSelfTest } = await import('../t3/bridge.mjs');
    const result = await runOfflineSelfTest();
    return { status: result.ok ? 'pass' : 'fail', detail: result.checks };
  });
  await check('configuration', async () => {
    if (await readOptional(layout.configPath) === undefined) return { status: 'fail', detail: 'Run manage configure.' };
    config = await loadBridgeConfig({ configPath: layout.configPath, homeDir: path.dirname(layout.bridgeHome) });
    return { detail: { routes: config.sshRoutes?.length || 1 } };
  });
  await check('fastctx', async () => {
    if (options.probeFastctx === false) return { status: 'skipped', detail: 'fastctx probe skipped.' };
    // Check the copy that sessions use: the one inside the active release, or this source tree before installation.
    const installed = parse(await readOptional(layout.active));
    const probed = await (options.probeFastctx ?? probeFastctx)({
      fastctxPath: config?.fastctxPath,
      ...(managedBinary(installed?.binaryPath, layout)
        && { bundledPath: bundledFastctxPath(path.join(path.dirname(installed.binaryPath), 'deps')) }),
    }).catch(error => ({ ok: false, error: error.message }));
    return probed?.ok
      ? { detail: { path: probed.path, version: probed.serverInfo?.version ?? null } }
      : { status: 'fail', detail: probed?.error ?? 'fastctx probe failed.' };
  });
  await check('windowsSsh', async () => {
    if (options.probeWindowsSsh === false || process.platform !== 'win32') {
      return { status: 'skipped', detail: 'Windows sshd probe skipped.' };
    }
    const { probeWindowsSsh } = await import('../core/windows-ssh.mjs');
    const probed = await (options.probeWindowsSsh ?? probeWindowsSsh)({
      opensshDir: config?.opensshDir,
      pwshExecutable: config?.pwshExecutable,
    });
    return {
      status: probed?.ok ? 'pass' : 'fail',
      detail: probed?.ok
        ? {
          opensshDir: probed.opensshDir,
          hasSftpServer: probed.hasSftpServer,
          pwshVersion: probed.pwshVersion,
          gitBashPath: probed.gitBashPath,
        }
        : (probed?.error ?? 'Windows loopback sshd prerequisites check failed.'),
    };
  });
  const probeLauncher = async (file, args) => {
    const probe = await exec(file, args, { timeout: 30000, windowsHide: true });
    return JSON.parse(probe.stdout).ok === true;
  };
  await check('launcher', async () => {
    const installed = parse(await readOptional(layout.active));
    if (!managedBinary(installed?.binaryPath, layout)) return { status: 'fail', detail: 'No active v2 launcher.' };
    active = installed;
    const ok = await probeLauncher(active.binaryPath, ['--self-test']);
    return { status: ok ? 'pass' : 'fail', detail: 'Active Windows launcher self-test.' };
  });
  await check('t3Provider', async () => {
    const { data } = await readSettings(layout.settingsPath);
    const provider = data.providerInstances[instanceId];
    if (active?.t3Registered === false || (!provider && active?.acpPath)) {
      return { status: 'skipped', detail: 'T3 registration was skipped.' };
    }
    const pointsToActive = active && provider?.driver === 'claudeAgent'
      && samePath(provider.config?.binaryPath, active.binaryPath);
    return { status: pointsToActive ? 'pass' : 'fail', detail: pointsToActive
      ? 'Provider points to the active release.' : 'Provider does not point to the active release.' };
  });
  await check('acp', async () => {
    if (!active?.acpPath) return { status: 'skipped', detail: 'ACP is optional.' };
    if (!samePath(active.acpPath, path.join(path.dirname(active.binaryPath), 'acp', acpExecutable))) {
      return { status: 'fail', detail: 'ACP path is outside the active release.' };
    }
    const ok = await probeLauncher(active.acpPath, ['--self-test']);
    return { status: ok ? 'pass' : 'fail', detail: 'ACP wrapper and pinned entry point.' };
  });
  await check('mux', async () => {
    if (!config || !isSshMuxEnabled(config)) return { status: 'skipped', detail: 'SSH multiplexing is optional.' };
    const result = await muxStatus({ config, timeoutMs: 1000 });
    return { status: result.ok ? 'pass' : 'skipped', detail: result.ok
      ? 'The local mux daemon responded.' : 'No mux daemon responded. A session can start it on demand.' };
  });
  if (options.live) {
    const oneShot = options.runSshOneShot ?? runSshOneShot;
    await check('remoteRelay', async () => {
      if (!config) return { status: 'skipped', detail: 'Requires bridge configuration.' };
      const relay = `${remotePath(config.remoteRoot)}/current/relay.mjs`;
      const result = await oneShot(config, healthCommand(config, relay));
      if (result?.code !== 0) return { status: 'fail', detail: 'SSH or relay health check failed.' };
      const health = JSON.parse(result.stdout);
      if (health?.ok !== true || health.version !== PROTOCOL_VERSION || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(health.cliVersion)) {
        return { status: 'fail', detail: 'Relay health returned an incompatible protocol or CLI version.' };
      }
      successfulRoute = result.route;
      return { detail: { protocolVersion: health.version, cliVersion: health.cliVersion } };
    });
    await check('remoteAuth', async () => {
      if (checks.remoteRelay.status !== 'pass') return { status: 'skipped', detail: 'Requires a healthy remote relay.' };
      const pinned = successfulRoute ? { ...config, sshRoutes: [successfulRoute] } : config;
      const result = await oneShot(pinned, `exec ${remotePath(config.remoteClaude)} auth status --json`);
      const loggedIn = JSON.parse(result?.stdout ?? '{}').loggedIn;
      return { status: result?.code === 0 && loggedIn === true ? 'pass' : 'fail', detail: loggedIn === false
        ? 'Claude Code reports a signed-out state.' : 'Claude Code authentication status probe.' };
    });
  } else {
    checks.remoteRelay = checks.remoteAuth = { status: 'skipped', detail: 'Requires --live.' };
  }
  return { ok: Object.values(checks).every(result => result.status !== 'fail'), checks };
}

export async function uninstallBridge(options = {}) {
  const layout = paths(options);
  return withOwnerLock(path.join(layout.root, '.manage-lock'), async () => {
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
    await fs.rmdir(layout.releases).catch(() => {});
    await removeManagedShims(layout);
    await fs.rm(layout.active, { force: true });
    if (options.removeConfig) await fs.rm(layout.configPath, { force: true });
    return { uninstalled: true, configRemoved: Boolean(options.removeConfig), rollback, remoteRetained: true };
  });
}

const commands = {
  configure: { 'ssh-host': 'string', 'remote-root': 'string', 'remote-node': 'string', 'remote-claude': 'string', 'ssh-mux': 'boolean' },
  install: { 'skip-remote': 'boolean', 'skip-t3': 'boolean', 'confirm-takeover': 'boolean', 'with-acp': 'boolean' },
  status: { live: 'boolean' }, diagnose: { live: 'boolean' }, rollback: {}, uninstall: { 'remove-config': 'boolean' },
};

export async function runManageCli([command, ...args], options = {}) {
  if (!Object.hasOwn(commands, command)) throw new Error('Usage: manage <configure|install|status|diagnose|rollback|uninstall>');
  const { values } = parseArgs({ args, options: Object.fromEntries(Object.entries(commands[command])
    .map(([key, type]) => [key, { type }])) });
  switch (command) {
    case 'configure': {
      // --ssh-host is optional once a saved or 1.x configuration provides the host.
      const config = await configureBridge({ sshHost: values['ssh-host'], remoteRoot: values['remote-root'],
        remoteNode: values['remote-node'], remoteClaude: values['remote-claude'], sshMux: values['ssh-mux'] }, options);
      return { configured: true, configPath: paths(options).configPath, machineId: config.machineId };
    }
    case 'install': {
      const layout = paths(options);
      return withOwnerLock(path.join(layout.root, '.manage-lock'), async () => {
        const config = parse(await readOptional(layout.configPath));
        if (!config) throw new Error('Run configure before install');
        const local = await installLocal({ ...options, activate: false, withAcp: values['with-acp'] });
        let remote = null;
        try {
          if (!values['skip-remote']) remote = await deployRemote(config, options);
        } catch (error) {
          await fs.rm(local.releaseDir, { recursive: true, force: true });
          throw error;
        }
        // Once T3 or the active record points at the new local release, the new relay must stay in place.
        let clientSwitched = false;
        try {
          if (!values['skip-t3']) {
            await registerT3Provider(local.binaryPath, {
              ...options, confirmTakeover: values['confirm-takeover'] ?? options.confirmTakeover,
            });
            clientSwitched = true;
          }
          await atomicWrite(layout.active, json({ ...local, t3Registered: !values['skip-t3'] }));
          clientSwitched = true;
          const shims = await writeManagedShims(layout, local.binaryPath);
          return { local: { ...local, shims }, remote, registered: !values['skip-t3'] };
        } catch (error) {
          if (!clientSwitched) await fs.rm(local.releaseDir, { recursive: true, force: true }).catch(() => {});
          if (!remote) throw error;
          const restored = clientSwitched ? false : await restoreRemote(config, remote, options).catch(() => false);
          const remoteStatus = restored ? 'was rolled back to the previous release'
            : clientSwitched ? 'was retained' : 'could not be confirmed rolled back';
          throw new Error(`Remote release ${remote.version} ${remoteStatus}. `
            + `Local activation or T3 registration failed. ${error.message}`, { cause: error });
        }
      });
    }
    case 'status': return getStatus({ ...options, live: values.live });
    case 'diagnose': return diagnoseBridge({ ...options, live: values.live });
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
  runManageCli(process.argv.slice(2)).then(result => {
    process.stdout.write(json(result));
    if (result.ok === false) process.exitCode = 1;
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
