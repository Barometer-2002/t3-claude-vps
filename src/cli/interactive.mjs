import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { createNativeBashHook, createNativeReadHook } from '../core/bash-policy.mjs';
import { resolveRemoteRelayPath } from '../core/config.mjs';
import { buildSessionContext, createProjectRuleContext, joinPromptSections } from '../core/context.mjs';
import { createMcpHttpBridge } from '../core/mcp-http.mjs';
import { createMcpRouter, loadLocalMcpServers, WORKSPACE_SERVER_NAME } from '../core/mcp.mjs';
import { createLocalPermissions } from '../core/permissions.mjs';
import { loadProjectSnapshot, migratePermissions, resolveProjectIdentity } from '../core/project.mjs';
import {
  buildLoopbackCheckCommand, buildSshArgs, normalizeSshRoutes, parsePortForward, remotePath,
  runSshInput, runSshOneShot, shellQuote,
} from '../core/ssh.mjs';
import { startWindowsSsh } from '../core/windows-ssh.mjs';
import { createWorkspaceTools } from '../core/workspace.mjs';

export { buildLoopbackCheckCommand };

const MIN_EPHEMERAL_PORT = 41000;
const MAX_EPHEMERAL_PORT = 59999;

function pickDistinctPort(avoid = new Set()) {
  for (let i = 0; i < 64; i++) {
    const port = randomInt(MIN_EPHEMERAL_PORT, MAX_EPHEMERAL_PORT + 1);
    if (!avoid.has(port)) return port;
  }
  return randomInt(MIN_EPHEMERAL_PORT, MAX_EPHEMERAL_PORT + 1);
}

export function parseInteractiveArgs(argv = []) {
  const options = {
    configPath: undefined,
    forwards: [],
    mcpPort: undefined,
    enableMcp: true,
    includeWorkspace: true,
    enableTerminal: true,
    unsafeTerminal: false,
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
      case '--no-terminal':
        options.enableTerminal = false;
        break;
      case '--unsafe-terminal':
        options.unsafeTerminal = true;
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

// Strips inherited Agent SDK environment markers so an interactive terminal runs cleanly as a
// standard interactive Claude CLI process, without spoofing or fabricating any identity values.
export function buildInteractiveRemoteCommand({
  claudeBin = 'claude',
  projectDir,
  sessionDir,
  mcpFile,
  settingsFile,
  promptFile,
  sshBinDir,
  nativeTools,
  hasMcp = true,
  strictMcp = false,
  allowNativeTools = false,
  forwardedRemotePorts = [],
  claudeArgs = [],
}) {
  const args = [
    '--settings', settingsFile,
    '--append-system-prompt-file', promptFile,
    ...(strictMcp ? ['--strict-mcp-config'] : []),
    ...((hasMcp || strictMcp) && mcpFile ? ['--mcp-config', mcpFile] : []),
    ...(!allowNativeTools && nativeTools ? ['--tools', nativeTools] : []),
    ...claudeArgs,
  ];
  const quotedArgs = args.map(shellQuote).join(' ');
  const muxExit = sshBinDir
    ? `if [ -S ${shellQuote(`${sessionDir}/ssh/mux`)} ]; then ssh -F ${shellQuote(`${sessionDir}/ssh/config`)} -O exit device >/dev/null 2>&1 || true; fi; `
    : '';
  const cleanup = `${muxExit}rm -rf -- ${shellQuote(sessionDir)}`;
  const loopbackCheck = buildLoopbackCheckCommand(forwardedRemotePorts);
  return [
    `trap ${shellQuote(cleanup)} EXIT INT TERM HUP`,
    `printf '%s\\n' "$$" > ${shellQuote(`${sessionDir}/shell.pid`)}`,
    ...(loopbackCheck ? [loopbackCheck] : []),
    ...(sshBinDir ? [`export PATH=${shellQuote(sshBinDir)}:"$PATH"`] : []),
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

export async function runInteractiveSession(parsed, config, {
  cwd = process.cwd(),
  env = process.env,
  stderr = process.stderr,
  spawnImpl = spawn,
  sshOptions = {},
  remoteMcpPort,
  remoteSshPort,
  startTerminal,
} = {}) {
  const project = await resolveProjectIdentity(cwd, { stateDir: config.stateDir });
  const snapshot = await loadProjectSnapshot(project.cwd, { homeDir: config.homeDir, stateDir: config.stateDir });
  const external = parsed.enableMcp ? loadLocalMcpServers({
    cwd: project.cwd,
    homeDir: config.homeDir,
    overrideFile: config.mcpOverrideFile,
  }).servers : {};
  const workspace = parsed.enableMcp && parsed.includeWorkspace
    ? createWorkspaceTools({
      project,
      fastctxPath: config.fastctxPath,
      env,
      homeDir: config.homeDir,
      writerRoot: config.stateDir,
    })
    : undefined;
  const router = parsed.enableMcp
    ? createMcpRouter({
      workspace,
      externalServers: external,
      allowedWorkspaceTools: parsed.includeWorkspace ? config.allowedWorkspaceTools : [],
      disabledWorkspaceTools: config.disabledWorkspaceTools,
    })
    : createMcpRouter({ workspace: { tools: [], async execute() { throw new Error('MCP disabled'); } }, allowedWorkspaceTools: [] });

  const allowUnsafeChatTerminal = Boolean(parsed.unsafeTerminal || config.allowUnsafeChatTerminal);
  const allowTerminalStart = parsed.enableTerminal !== false
    && config.enableTerminal !== false
    && !sshOptions.disableTerminal
    && (typeof startTerminal === 'function' || (process.platform === 'win32' && !sshOptions.spawnImpl && spawnImpl === spawn));

  let localSshd;
  let bridge;
  let preparedSessionDir;
  let chosenRoute;
  let needRemoteCleanup = false;
  try {
    if (allowTerminalStart) {
      localSshd = await (startTerminal ?? startWindowsSsh)({
        opensshDir: config.opensshDir,
        pwshExecutable: config.pwshExecutable,
        env,
        onFailure: error => { stderr.write(`claude-vps chat: ${error.message}\n`); },
      });
    }

    const ruleContext = createProjectRuleContext({
      cwd: project.cwd,
      homeDir: config.homeDir,
      snapshot,
      onNotice: notice => stderr.write(`claude-vps: ${notice}\n`),
    });
    const bashPolicy = createNativeBashHook({
      projectRules: snapshot.rawPermissions,
      allowedShells: localSshd?.shells ?? [],
      allowVpsBash: config.allowVpsBash === true,
      terminalEnabled: Boolean(localSshd),
    });
    const readPolicy = createNativeReadHook({ allowVpsBash: config.allowVpsBash === true });
    const onPreToolUse = async input => {
      if (input?.tool_name === 'Bash') return bashPolicy(input);
      if (input?.tool_name === 'Read') return readPolicy(input);
      const tool = /^mcp__windows[-_]workspace__(read|edit|write|grep|glob)$/.exec(input?.tool_name ?? '')?.[1];
      if (!tool) return {};
      // Path-scoped rules are decided here: a PreToolUse `ask` makes the interactive CLI prompt for this call.
      const verdict = await localPermissions(WORKSPACE_SERVER_NAME, tool, input.tool_input ?? {});
      const decided = verdict && { hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: verdict.kind, permissionDecisionReason: verdict.reason,
      } };
      if (verdict?.kind === 'deny') return decided;
      const context = tool === 'grep' || tool === 'glob' ? {} : await ruleContext.beforeTool(input);
      if (!decided || context?.hookSpecificOutput?.permissionDecision === 'deny') return context;
      return { hookSpecificOutput: { ...context?.hookSpecificOutput, ...decided.hookSpecificOutput } };
    };
    const localPermissions = createLocalPermissions({
      projectRules: snapshot.rawPermissions,
      cwd: project.cwd,
      homeDir: config.homeDir,
      env,
      allowedShells: localSshd?.shells ?? [],
      allowVpsBash: config.allowVpsBash === true,
      terminalEnabled: Boolean(localSshd),
    });

    // The saved `allowUnsafeChatTerminal` setting is only a fallback, so the hook is still attached when possible.
    const needHttpBridge = parsed.enableMcp
      || (!parsed.unsafeTerminal && (Boolean(localSshd) || config.allowVpsBash === true));
    if (needHttpBridge) {
      bridge = createMcpHttpBridge({ router, localPermissions, onPreToolUse });
    }

    let localMcpPort;
    const usedPorts = new Set([
      ...(config.forwards ?? []).map(spec => parsePortForward(spec).remotePort),
      ...parsed.forwards.map(spec => parsePortForward(spec).remotePort),
    ]);
    const tunnelMcpPort = remoteMcpPort ?? parsed.mcpPort ?? pickDistinctPort(usedPorts);
    usedPorts.add(tunnelMcpPort);
    const tunnelSshPort = localSshd ? (remoteSshPort ?? pickDistinctPort(usedPorts)) : undefined;

    let mcpConfig = { mcpServers: {} };
    if (bridge) {
      const bound = await bridge.start();
      localMcpPort = bound.port;
      if (parsed.enableMcp) {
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
    }
    const hasMcp = Object.keys(mcpConfig.mcpServers).length > 0;
    const hookEndpoint = bridge && localMcpPort && !parsed.unsafeTerminal
      ? { url: `http://127.0.0.1:${tunnelMcpPort}/hook/pre-tool-use`, token: bridge.token }
      : undefined;
    const terminalActive = Boolean(localSshd && (hookEndpoint || allowUnsafeChatTerminal));
    if (localSshd && !hookEndpoint && allowUnsafeChatTerminal) {
      stderr.write('claude-vps chat: warning: device-* SSH terminal enabled without PreToolUse hook rule checks (无规则校验): '
        + 'local Bash(...) rules, the VPS-command allowlist and path rule injection are not enforced.\n');
    }

    const context = buildSessionContext({
      project,
      snapshot,
      preferredFileMcp: parsed.enableMcp ? config.preferredFileMcp : undefined,
      workspaceTools: Object.hasOwn(mcpConfig.mcpServers, WORKSPACE_SERVER_NAME) ? router.listWorkspaceToolNames() : [],
      terminal: { shells: terminalActive ? localSshd.shells : [] },
      allowVpsBash: config.allowVpsBash === true,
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
      permissions: migratePermissions(snapshot.rawPermissions, { localFileRules: Boolean(hookEndpoint) }).permissions,
      includeWorkspaceReadRules: parsed.enableMcp && parsed.includeWorkspace && Object.hasOwn(mcpConfig.mcpServers, WORKSPACE_SERVER_NAME),
      appendSystemPrompt,
      allowVpsBash: config.allowVpsBash === true,
      ...(hookEndpoint && { hookEndpoint }),
      ...(allowUnsafeChatTerminal && { allowUnsafeChatTerminal: true }),
      ...(localSshd && tunnelSshPort && {
        terminal: {
          port: tunnelSshPort,
          username: localSshd.username,
          privateKey: localSshd.privateKey,
          hostPublicKey: localSshd.hostPublicKey,
          shells: localSshd.shells,
        },
      }),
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
      ...(localMcpPort && (hasMcp || hookEndpoint) ? [`${tunnelMcpPort}:127.0.0.1:${localMcpPort}`] : []),
      ...(localSshd && tunnelSshPort && prepared.sshBinDir ? [`${tunnelSshPort}:127.0.0.1:${localSshd.port}`] : []),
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
      sshBinDir: prepared.sshBinDir,
      nativeTools: prepared.nativeTools,
      hasMcp,
      strictMcp: !parsed.enableMcp,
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
    await localSshd?.close().catch(() => {});
    await bridge?.close().catch(() => {});
    await router?.closeAll().catch(() => {});
  }
}
