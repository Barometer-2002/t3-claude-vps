import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRemoteRelayPath } from '../core/config.mjs';
import { buildSessionContext, joinPromptSections } from '../core/context.mjs';
import { createMcpHttpBridge } from '../core/mcp-http.mjs';
import { createMcpRouter, loadLocalMcpServers, WORKSPACE_SERVER_NAME } from '../core/mcp.mjs';
import { createLocalPermissions } from '../core/permissions.mjs';
import { createPersistentRunner } from '../core/persistent-runner.mjs';
import { loadProjectSnapshot, resolveProjectIdentity } from '../core/project.mjs';
import {
  buildSshArgs, normalizeSshRoutes, parsePortForward, remotePath, runScpTransfer,
  runSftpSession, runSshInput, runSshOneShot, shellQuote,
} from '../core/ssh.mjs';
import { createWorkspaceTools } from '../core/workspace.mjs';

const entryDirectory = path.dirname(fileURLToPath(import.meta.url));
const MIN_EPHEMERAL_PORT = 41000;
const MAX_EPHEMERAL_PORT = 59999;

export function parseInteractiveArgs(argv = []) {
  const options = {
    configPath: undefined,
    forwards: [],
    mcpPort: undefined,
    enableMcp: true,
    includeWorkspace: true,
    allowNativeTools: false,
    claudeArgs: [],
  };
  let passthrough = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (passthrough) {
      options.claudeArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      passthrough = true;
      continue;
    }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    const takeValue = () => {
      if (eq >= 0) return arg.slice(eq + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[++i];
    };
    switch (flag) {
      case '--config':
        options.configPath = takeValue();
        break;
      case '--forward':
      case '-R':
        options.forwards.push(parsePortForward(takeValue()).spec);
        break;
      case '--mcp-port': {
        const raw = takeValue();
        if (!/^\d{1,5}$/.test(raw)) throw new Error(`Invalid --mcp-port: ${raw}`);
        const port = Number(raw);
        if (port < 1 || port > 65535) throw new Error(`Invalid --mcp-port: ${raw}`);
        options.mcpPort = port;
        break;
      }
      case '--no-mcp':
        options.enableMcp = false;
        break;
      case '--no-workspace':
        options.includeWorkspace = false;
        break;
      case '--allow-native-tools':
        options.allowNativeTools = true;
        break;
      default:
        options.claudeArgs.push(arg);
        break;
    }
  }
  return options;
}

// Verifies on Linux VPS (/proc/net/tcp & tcp6) that none of the reverse-forwarded ports
// were forced onto a wildcard address (0.0.0.0 / ::) by sshd `GatewayPorts yes`.
export function buildLoopbackCheckCommand(remotePorts = []) {
  const ports = [...new Set(remotePorts.filter(p => Number.isInteger(p) && p >= 1 && p <= 65535))];
  if (!ports.length) return '';
  const hexes = ports.map(p => p.toString(16).toUpperCase().padStart(4, '0'));
  const checks = hexes.map(hex => [
    `if awk 'NR>1 && $4=="0A" && $2=="00000000:${hex}" { found=1 } END { exit found?0:1 }' /proc/net/tcp 2>/dev/null; then echo "claude-vps: remote port 0x${hex} is listening on 0.0.0.0 (VPS sshd GatewayPorts is enabled); refusing to expose local port" >&2; exit 1; fi`,
    `if awk 'NR>1 && $4=="0A" && $2=="00000000000000000000000000000000:${hex}" { found=1 } END { exit found?0:1 }' /proc/net/tcp6 2>/dev/null; then echo "claude-vps: remote port 0x${hex} is listening on :: (VPS sshd GatewayPorts is enabled); refusing to expose local port" >&2; exit 1; fi`,
  ].join('; '));
  return `if [ -r /proc/net/tcp ]; then ${checks.join('; ')}; fi`;
}

// Strips inherited Agent SDK environment markers so an interactive terminal runs cleanly as a
// standard interactive Claude CLI process, without spoofing or fabricating any identity values.
export function buildInteractiveRemoteCommand({
  claudeBin = 'claude',
  projectDir,
  sessionDir,
  mcpFile,
  settingsFile,
  promptFile,
  nativeTools,
  hasMcp = true,
  allowNativeTools = false,
  forwardedRemotePorts = [],
  claudeArgs = [],
}) {
  const args = [
    '--settings', settingsFile,
    '--append-system-prompt-file', promptFile,
    ...(hasMcp && mcpFile ? ['--mcp-config', mcpFile] : []),
    ...(!allowNativeTools && nativeTools ? ['--tools', nativeTools] : []),
    ...claudeArgs,
  ];
  const quotedArgs = args.map(shellQuote).join(' ');
  const cleanup = `rm -rf -- ${shellQuote(sessionDir)}`;
  const loopbackCheck = buildLoopbackCheckCommand(forwardedRemotePorts);
  return [
    `trap ${shellQuote(cleanup)} EXIT INT TERM HUP`,
    `printf '%s\\n' "$$" > ${shellQuote(`${sessionDir}/shell.pid`)}`,
    ...(loopbackCheck ? [loopbackCheck] : []),
    `cd -- ${shellQuote(projectDir)} || exit 1`,
    'unset CLAUDE_CODE_ENTRYPOINT',
    `for _cvps_var in $(env | sed -n 's/^\\(CLAUDE_AGENT_SDK_[^=]*\\)=.*/\\1/p'); do unset "$_cvps_var"; done`,
    `${remotePath(claudeBin)} ${quotedArgs}`,
    '_cvps_status=$?',
    cleanup,
    'exit "$_cvps_status"',
  ].join('; ');
}

export function defaultPrepareCommand(config) {
  const remoteRelay = resolveRemoteRelayPath(config);
  const parts = [remotePath(config.remoteNode), remotePath(remoteRelay), '--prepare-interactive'];
  if (config.remoteWorkspaceRoot) parts.push('--workspace-root', remotePath(config.remoteWorkspaceRoot));
  return parts.join(' ');
}

async function resolveSupervisorExe() {
  for (const candidate of [
    path.resolve(entryDirectory, '../../bin/claude-vps-supervisor.exe'),
    path.resolve(entryDirectory, '../launcher/claude-vps-supervisor.exe'),
  ]) {
    if (await fs.access(candidate).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

export async function runInteractiveSession(parsed, config, {
  cwd = process.cwd(),
  env = process.env,
  stderr = process.stderr,
  spawnImpl = spawn,
  sshOptions = {},
  remoteMcpPort,
} = {}) {
  const project = await resolveProjectIdentity(cwd, { stateDir: config.stateDir });
  const snapshot = await loadProjectSnapshot(project.cwd, { homeDir: config.homeDir, stateDir: config.stateDir });
  const external = loadLocalMcpServers({
    cwd: project.cwd,
    homeDir: config.homeDir,
    overrideFile: config.mcpOverrideFile,
  }).servers;
  const supervisorExe = await resolveSupervisorExe();
  const runner = parsed.enableMcp && parsed.includeWorkspace
    ? createPersistentRunner({
      project,
      supervisorExe,
      stateDir: config.stateDir,
      pwshExecutable: config.pwshExecutable,
      consoleEncoding: config.consoleEncoding,
    })
    : undefined;
  const workspace = parsed.enableMcp && parsed.includeWorkspace
    ? createWorkspaceTools({
      project,
      directMedia: true,
      writerRoot: config.stateDir,
    })
    : undefined;
  const router = parsed.enableMcp
    ? createMcpRouter({
      workspace,
      runner,
      externalServers: external,
      allowedWorkspaceTools: parsed.includeWorkspace ? config.allowedWorkspaceTools : [],
      disabledWorkspaceTools: config.disabledWorkspaceTools,
    })
    : undefined;
  const localPermissions = createLocalPermissions({ projectRules: snapshot.rawPermissions, env });
  const bridge = router ? createMcpHttpBridge({ router, localPermissions }) : undefined;

  let preparedSessionDir;
  let chosenRoute;
  let needRemoteCleanup = false;
  try {
    let localMcpPort;
    const tunnelMcpPort = remoteMcpPort ?? parsed.mcpPort ?? randomInt(MIN_EPHEMERAL_PORT, MAX_EPHEMERAL_PORT + 1);
    let mcpConfig = { mcpServers: {} };
    if (bridge) {
      const bound = await bridge.start();
      localMcpPort = bound.port;
      const alwaysLoad = Object.fromEntries(
        Object.entries(external)
          .filter(([, def]) => typeof def?.alwaysLoad === 'boolean')
          .map(([name, def]) => [name, def.alwaysLoad]),
      );
      mcpConfig = bridge.buildRemoteMcpConfig(tunnelMcpPort, {
        alwaysLoad,
        includeWorkspace: parsed.includeWorkspace,
      });
    }
    const hasMcp = Object.keys(mcpConfig.mcpServers).length > 0;
    const context = buildSessionContext({
      project,
      snapshot,
      directMedia: true,
      preferredFileMcp: config.preferredFileMcp,
      disabledWorkspaceTools: parsed.includeWorkspace ? (config.disabledWorkspaceTools ?? []) : ['read', 'list', 'search', 'batch', 'edit', 'write', 'media', 'run'],
    });
    const appendSystemPrompt = joinPromptSections([
      context.bridgePrompt,
      context.appendSystemPrompt,
      context.standaloneRules,
    ]);
    const payload = {
      machineId: project.machineId,
      projectId: project.projectId,
      localCwd: project.cwd,
      mcpConfig,
      permissions: snapshot.forwardedSettings.permissions,
      includeWorkspaceReadRules: parsed.enableMcp && parsed.includeWorkspace && Object.hasOwn(mcpConfig.mcpServers, WORKSPACE_SERVER_NAME),
      appendSystemPrompt,
    };
    const prep = await runSshInput(config, defaultPrepareCommand(config), JSON.stringify(payload), {
      timeout: config.startupTimeoutMs ?? 15000,
      sshPath: config.sshPath,
      ...sshOptions,
    });
    if (prep.code !== 0) {
      throw new Error(`Failed to prepare interactive VPS session (exit ${prep.code ?? 'unknown'})`);
    }
    const prepared = JSON.parse(prep.stdout.trim());
    if (!prepared?.ok || !prepared.projectDir || !prepared.sessionDir) {
      throw new Error('VPS returned an invalid interactive preparation response');
    }
    preparedSessionDir = prepared.sessionDir;
    const routes = normalizeSshRoutes(config.sshRoutes, config.sshHost);
    chosenRoute = prep.route ?? (routes?.length ? routes[0] : config.sshHost);
    needRemoteCleanup = true;

    const remoteForwards = [
      ...(hasMcp && localMcpPort ? [`${tunnelMcpPort}:127.0.0.1:${localMcpPort}`] : []),
      ...(config.forwards ?? []),
      ...parsed.forwards,
    ];
    const forwardedRemotePorts = remoteForwards.map(spec => parsePortForward(spec).remotePort);
    const remoteCmd = buildInteractiveRemoteCommand({
      claudeBin: config.remoteClaude,
      projectDir: prepared.projectDir,
      sessionDir: prepared.sessionDir,
      mcpFile: prepared.mcpFile,
      settingsFile: prepared.settingsFile,
      promptFile: prepared.promptFile,
      nativeTools: prepared.nativeTools,
      hasMcp,
      allowNativeTools: parsed.allowNativeTools,
      forwardedRemotePorts,
      claudeArgs: parsed.claudeArgs,
    });
    const sshArgs = buildSshArgs(chosenRoute, remoteCmd, {
      tty: true,
      remoteForwards,
      connectTimeout: sshOptions.connectTimeout,
    });
    const sshBin = sshOptions.sshPath ?? config.sshPath ?? config.sshExecutable ?? 'ssh';
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawnImpl(sshBin, sshArgs, { stdio: 'inherit', env });
      child.once('error', reject);
      child.once('close', code => resolve(code ?? 1));
    });
    // Exit 255 means SSH failed before running the remote trap (e.g. port forward conflict); compensate cleanup.
    needRemoteCleanup = exitCode === 255;
    return exitCode;
  } catch (error) {
    stderr.write(`claude-vps chat: ${error.message}\n`);
    return 1;
  } finally {
    if (needRemoteCleanup && preparedSessionDir && chosenRoute) {
      const cleanupConfig = { ...config, sshRoutes: [chosenRoute], sshMux: false };
      await runSshOneShot(cleanupConfig, `rm -rf -- ${shellQuote(preparedSessionDir)}`, {
        timeout: 5000,
        sshPath: config.sshPath,
        ...sshOptions,
      }).catch(() => {});
    }
    await bridge?.close().catch(() => {});
    await router?.closeAll().catch(() => {});
  }
}

export function parseTransferArgs(argv = []) {
  let recursive = false;
  let configPath;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-r' || arg === '--recursive') recursive = true;
    else if (arg === '--config') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --config');
      configPath = argv[++i];
    } else if (arg.startsWith('--config=')) configPath = arg.slice('--config='.length);
    else if (arg === '--') { positional.push(...argv.slice(i + 1)); break; }
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 2) throw new Error('Usage: push|pull [-r] <source> <destination>');
  return { recursive, configPath, source: positional[0], destination: positional[1] };
}

export async function runTransferCommand(direction, parsed, config, { env = process.env, spawnImpl = spawn } = {}) {
  const localPath = direction === 'push' ? parsed.source : parsed.destination;
  const remoteTarget = direction === 'push' ? parsed.destination : parsed.source;
  const result = await runScpTransfer(config, {
    direction,
    localPath,
    remoteTarget,
    recursive: parsed.recursive,
    env,
    spawnImpl,
  });
  return result?.code ?? 1;
}

export async function runSftpCommand(argv, config, { env = process.env, spawnImpl = spawn } = {}) {
  const remoteDir = argv.find(arg => !arg.startsWith('-'));
  const result = await runSftpSession(config, { remoteDir, env, spawnImpl });
  return result?.code ?? 1;
}

export async function runForwardCommand(specs, config, { env = process.env, stderr = process.stderr, spawnImpl = spawn } = {}) {
  const parsed = [...new Set([...(config.forwards ?? []), ...specs])].map(parsePortForward);
  if (!parsed.length) {
    throw new Error('Usage: forward <remotePort>:[localHost:]<localPort> [...]');
  }
  const forwards = parsed.map(item => item.spec);
  const remotePorts = parsed.map(item => item.remotePort);
  const routes = normalizeSshRoutes(config.sshRoutes, config.sshHost);
  const route = routes?.length ? routes[0] : config.sshHost;
  const sshBin = config.sshPath ?? config.sshExecutable ?? 'ssh';
  const guard = buildLoopbackCheckCommand(remotePorts);
  const remoteCmd = `${guard}; while sleep 60; do :; done`;
  const sshArgs = buildSshArgs(route, remoteCmd, { remoteForwards: forwards });
  stderr.write(`claude-vps forward: ${forwards.join(', ')}\n`);
  return await new Promise((resolve, reject) => {
    const child = spawnImpl(sshBin, sshArgs, { stdio: 'inherit', env });
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
}
