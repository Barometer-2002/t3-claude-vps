import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createSessionMirror, defaultLoadBridgeContext } from './session-mirror.mjs';
import { createAcpStreamTransformer, isJsonRpcResponse, parseWorkspaceCommand, typedRpcId } from './workspace-presenter.mjs';

const acpDir = path.dirname(fileURLToPath(import.meta.url));
const WRAPPER_VERSION = '1.0.0';

export function defaultShimExePath(env = process.env, { baseDir = acpDir } = {}) {
  if (env.CLAUDE_CODE_EXECUTABLE && env.CLAUDE_CODE_EXECUTABLE.trim()) {
    return path.resolve(env.CLAUDE_CODE_EXECUTABLE.trim());
  }
  if (env.CLAUDE_VPS_SHIM_PATH && env.CLAUDE_VPS_SHIM_PATH.trim()) {
    return path.resolve(env.CLAUDE_VPS_SHIM_PATH.trim());
  }
  return path.resolve(baseDir, '..', 'claude-vps.exe');
}

function resolveUpstreamAgentEntry(env = process.env) {
  if (env.CLAUDE_VPS_ACP_AGENT_ENTRY && env.CLAUDE_VPS_ACP_AGENT_ENTRY.trim()) {
    return path.resolve(env.CLAUDE_VPS_ACP_AGENT_ENTRY.trim());
  }
  return path.join(acpDir, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js');
}

function readUpstreamVersion() {
  try {
    const pkg = JSON.parse(readFileSync(
      path.join(acpDir, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'package.json'),
      'utf8',
    ));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

export function runAcpSelfTest({ pure = false, env = process.env } = {}) {
  const tx = createAcpStreamTransformer();

  // 1. Initialize strips clientCapabilities.fs & terminal while keeping other capabilities.
  const initOut = JSON.parse(tx.transformClientToAgent(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        plan: true,
      },
    },
  })));
  const initSanitizedOk = !('fs' in initOut.params.clientCapabilities)
    && !('terminal' in initOut.params.clientCapabilities)
    && initOut.params.clientCapabilities.plan === true;

  // 2. Track session/new cwd and enhance windows-workspace edit tool_call + request_permission + tool_call_update.
  tx.transformClientToAgent(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: { cwd: 'C:\\example\\repo' },
  }));
  tx.transformAgentToClient(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    result: { sessionId: 'sess-1' },
  }));

  const editCmd = `windows-workspace '{"action":"edit","path":"src/app.ts","oldText":"const a = 1;","newText":"const a = 2;","expectedHash":"abc"}'`;
  const toolCallOut = JSON.parse(tx.transformAgentToClient(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Bash',
        kind: 'execute',
        rawInput: { command: editCmd },
      },
    },
  })));
  const toolCallOk = toolCallOut.params.update.kind === 'edit'
    && toolCallOut.params.update.title === 'Edit src/app.ts'
    && toolCallOut.params.update.locations?.[0]?.path === 'C:\\example\\repo\\src\\app.ts'
    && toolCallOut.params.update.content?.[0]?.type === 'diff'
    && toolCallOut.params.update.content?.[0]?.oldText === 'const a = 1;'
    && toolCallOut.params.update.content?.[0]?.newText === 'const a = 2;';

  const permOut = JSON.parse(tx.transformAgentToClient(JSON.stringify({
    jsonrpc: '2.0',
    id: 99,
    method: 'session/request_permission',
    params: {
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'tc-1',
        title: 'Bash',
        kind: 'execute',
        rawInput: { command: editCmd },
      },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
  })));
  const permissionPreviewOk = permOut.params.toolCall.kind === 'edit'
    && permOut.params.toolCall.title === 'Edit src/app.ts'
    && permOut.params.toolCall.content?.[0]?.type === 'diff';

  // 3. Unknown non-workspace tools pass through verbatim.
  const passthroughLine = JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess-1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc-2', title: 'WebSearch', kind: 'other', rawInput: { query: 'test' } },
    },
  });
  const passthroughOk = tx.transformAgentToClient(passthroughLine) === passthroughLine
    && parseWorkspaceCommand('echo hello') === null;

  // 4. v1 contract narrows initialize agentCapabilities and blocks SSE / disabled methods.
  const initRespOut = JSON.parse(tx.transformAgentToClient(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        providers: {},
        mcpCapabilities: { http: true, sse: true, acp: true },
        sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {}, status: {} },
        auth: { status: {}, logout: {} },
      },
      authMethods: [{ id: 'gateway', name: 'Gateway' }],
    },
  })));
  const capsNarrowedOk = initRespOut.result.agentCapabilities.loadSession === true
    && initRespOut.result.agentCapabilities.mcpCapabilities.sse === false
    && initRespOut.result.agentCapabilities.mcpCapabilities.acp === false
    && !('providers' in initRespOut.result.agentCapabilities)
    && 'list' in initRespOut.result.agentCapabilities.sessionCapabilities
    && 'fork' in initRespOut.result.agentCapabilities.sessionCapabilities
    && 'resume' in initRespOut.result.agentCapabilities.sessionCapabilities
    && !('logout' in initRespOut.result.agentCapabilities.auth)
    && Array.isArray(initRespOut.result.authMethods) && initRespOut.result.authMethods.length === 0;

  const sseBlocked = tx.processClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 10,
    method: 'session/new',
    params: { cwd: 'C:\\example\\repo', mcpServers: [{ name: 'bad', type: 'sse', url: 'http://127.0.0.1:9999/sse' }] },
  }));
  const sseBlockedOk = sseBlocked.forwardLine === null && JSON.parse(sseBlocked.immediateReply)?.error?.code === -32602;

  const deliveryInjected = tx.processClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 11,
    method: 'session/new',
    params: { cwd: 'C:\\example\\repo', mcpServers: [{ name: 'docs', type: 'http', url: 'http://127.0.0.1:9999/mcp' }] },
  }));
  const deliveryOpts = JSON.parse(deliveryInjected.forwardLine)?.params?._meta?.claudeCode?.options;
  const deliveryOk = deliveryOpts?.mcpServersDelivery === 'initialize' && deliveryOpts?.settingsDelivery === 'initialize';

  const resumed = createAcpStreamTransformer();
  const resumeId = '01234567-89ab-4def-8123-456789abcdef';
  const resumeRequest = { jsonrpc: '2.0', id: 1, method: 'session/resume', params: {
    sessionId: resumeId, cwd: 'C:\\example\\repo', mcpServers: [],
  } };
  const resumeForwarded = resumed.processClientLine(JSON.stringify(resumeRequest));
  const resumeParams = JSON.parse(resumeForwarded.forwardLine)?.params;
  const invalidResume = resumed.processClientLine(JSON.stringify({ ...resumeRequest, id: 2, params: {
    ...resumeRequest.params, mcpServers: [{ name: 'bad', type: 'sse' }],
  } }));
  const cwdPending = resumed.getSessionCwd(resumeId) === null;
  resumed.transformAgentToClient(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { sessionId: resumeId } }));
  const resumeOk = resumeParams?.sessionId === resumeId
    && resumeParams?._meta?.claudeCode?.options?.mcpServersDelivery === 'initialize'
    && cwdPending
    && resumed.getSessionCwd(resumeId) === resumeRequest.params.cwd
    && invalidResume.forwardLine === null && JSON.parse(invalidResume.immediateReply)?.error?.code === -32602;

  const loadReplayTx = createAcpStreamTransformer();
  const loadId = 'fedcba98-7654-4321-89ab-cdef01234567';
  const loadForwarded = loadReplayTx.processClientLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 20,
    method: 'session/load',
    params: { sessionId: loadId, cwd: 'C:\\example\\repo', mcpServers: [] },
  }));
  const loadBoundEarly = loadReplayTx.getSessionCwd(loadId) === 'C:\\example\\repo';
  const replayedTool = JSON.parse(loadReplayTx.transformAgentToClient(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: loadId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-replay-1',
        title: 'Bash',
        kind: 'execute',
        rawInput: { command: `/mock/windows-workspace '{"action":"read","path":"src/main.ts"}'` },
      },
    },
  })))?.params?.update;
  const loadOk = loadForwarded.forwardLine !== null
    && loadBoundEarly
    && replayedTool?.kind === 'read'
    && replayedTool?.locations?.[0]?.path === 'C:\\example\\repo\\src\\main.ts';

  const shimExe = defaultShimExePath(env);
  const agentEntry = resolveUpstreamAgentEntry(env);
  const shimPresent = existsSync(shimExe);
  const agentEntryPresent = existsSync(agentEntry);
  const ok = initSanitizedOk && toolCallOk && permissionPreviewOk && passthroughOk && capsNarrowedOk && sseBlockedOk && deliveryOk && resumeOk && loadOk && (pure || (shimPresent && agentEntryPresent));

  return {
    ok,
    mode: pure ? 'acp-self-test-pure' : 'acp-self-test',
    wrapperVersion: WRAPPER_VERSION,
    upstreamVersion: readUpstreamVersion(),
    initSanitizedOk,
    toolCallOk,
    permissionPreviewOk,
    passthroughOk,
    capsNarrowedOk,
    sseBlockedOk,
    deliveryOk,
    resumeOk,
    loadOk,
    ...(pure ? {} : { shimPresent, agentEntryPresent }),
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) {
    const result = runAcpSelfTest({ pure: args.includes('--pure') });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (args.includes('--version') || args.includes('-v')) {
    const upstream = readUpstreamVersion();
    process.stdout.write(`claude-vps-acp ${WRAPPER_VERSION}${upstream ? ` (claude-agent-acp ${upstream})` : ''}\n`);
    return;
  }

  const shimExe = defaultShimExePath(process.env);
  if (!existsSync(shimExe)) {
    process.stderr.write(`Claude VPS launcher not found: ${shimExe}\nRun: node src/cli/manage.mjs install --with-acp\n`);
    process.exit(1);
  }
  const agentEntry = resolveUpstreamAgentEntry(process.env);
  if (!existsSync(agentEntry)) {
    process.stderr.write(`Official @agentclientprotocol/claude-agent-acp runtime not found: ${agentEntry}\nRun: node src/cli/manage.mjs install --with-acp\n`);
    process.exit(1);
  }

  const bridge = await defaultLoadBridgeContext();
  const mirrorDir = !process.env.CLAUDE_VPS_ACP_MIRROR_DIR && bridge
    ? path.join(bridge.config.stateDir, 'acp', 'claude-config') : undefined;
  const mirror = createSessionMirror({ mirrorDir, loadBridgeContext: async () => bridge });
  await mirror.ensureDirs();
  const transformer = createAcpStreamTransformer();
  const pendingMirrorOps = new Map();
  const child = spawn(process.execPath, [agentEntry, ...args], {
    env: {
      ...process.env,
      CLAUDE_CODE_EXECUTABLE: shimExe,
      CLAUDE_AGENT_ACP_PROTOCOL: 'v1',
      CLAUDE_VPS_ACP: '1',
      CLAUDE_CONFIG_DIR: mirror.mirrorDir,
      CLAUDE_VPS_ACP_MIRROR_DIR: mirror.mirrorDir,
    },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  let inboundQueue = Promise.resolve();
  let outboundQueue = Promise.resolve();

  async function handleClientLine(line) {
    const result = transformer.processClientLine(line);
    if (result.immediateReply) {
      process.stdout.write(`${result.immediateReply}\n`);
      return;
    }
    if (result.forwardLine === null) return;

    let msg = null;
    try {
      msg = JSON.parse(result.forwardLine);
    } catch {}

    if (msg && typeof msg === 'object' && typeof msg.method === 'string') {
      const cwd = typeof msg.params?.cwd === 'string' && msg.params.cwd.trim() ? msg.params.cwd.trim() : null;
      const reqId = typedRpcId(msg.id);
      try {
        if (msg.method === 'session/list') {
          if (msg.params?.cwd !== undefined && typeof msg.params.cwd !== 'string') {
            if (reqId !== null) {
              process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'session/list cwd must be a string' } })}\n`);
            }
            return;
          }
          if (cwd) {
            await mirror.syncSessionList(cwd);
            if (bridge && reqId !== null) pendingMirrorOps.set(reqId, { op: 'list', cwd });
          }
        } else if (['session/load', 'session/resume', 'session/fork'].includes(msg.method)) {
          await mirror.ensureFullSession(msg.params?.sessionId, cwd);
          if (reqId !== null && msg.method === 'session/fork') {
            pendingMirrorOps.set(reqId, { op: 'fork', cwd });
          }
        } else if (msg.method === 'session/new' && reqId !== null) {
          pendingMirrorOps.set(reqId, { op: 'new', cwd });
        } else if (msg.method === 'session/delete' && reqId !== null) {
          const mutationCwd = cwd || transformer.getSessionCwd(msg.params?.sessionId);
          if (bridge) await mirror.assertSessionProject(msg.params?.sessionId, mutationCwd);
          pendingMirrorOps.set(reqId, {
            op: 'delete',
            sessionId: msg.params?.sessionId,
            cwd: mutationCwd,
          });
        } else if (msg.method === 'session/set_title' && reqId !== null) {
          const mutationCwd = cwd || transformer.getSessionCwd(msg.params?.sessionId);
          if (bridge) await mirror.assertSessionProject(msg.params?.sessionId, mutationCwd);
          pendingMirrorOps.set(reqId, {
            op: 'retitle',
            sessionId: msg.params?.sessionId,
            title: msg.params?.title,
            cwd: mutationCwd,
          });
        }
      } catch (err) {
        if (reqId !== null) {
          pendingMirrorOps.delete(reqId);
          const failure = transformer.transformAgentToClient(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: err?.message ?? 'Session mirror synchronization failed' },
          }));
          process.stdout.write(`${failure}\n`);
        }
        return;
      }
    }

    if (child.stdin?.writable) {
      child.stdin.write(`${result.forwardLine}\n`);
    }
  }

  async function handleAgentLine(line) {
    let parsed = null;
    try {
      parsed = JSON.parse(line);
    } catch {}
    if (isJsonRpcResponse(parsed)) {
      const reqId = typedRpcId(parsed.id);
      if (reqId !== null && pendingMirrorOps.has(reqId)) {
        const pending = pendingMirrorOps.get(reqId);
        pendingMirrorOps.delete(reqId);
        if (!parsed.error) {
          try {
            if (pending.op === 'list' && Array.isArray(parsed.result?.sessions)) {
              parsed.result.sessions = await mirror.filterSessionList(parsed.result.sessions, pending.cwd);
              line = JSON.stringify(parsed);
            } else if (pending.op === 'delete') {
              await mirror.deleteRemoteSession(pending.sessionId, pending.cwd);
            } else if (pending.op === 'retitle') {
              await mirror.retitleRemoteSession(pending.sessionId, pending.title, pending.cwd);
            } else if ((pending.op === 'fork' || pending.op === 'new') && typeof parsed.result?.sessionId === 'string') {
              await mirror.registerSessionLocal(parsed.result.sessionId, pending.cwd);
            }
          } catch (err) {
            process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, error: {
              code: -32603, message: `Session mirror ${pending.op} did not complete: ${err?.message ?? err}`,
            } })}\n`);
            return;
          }
        }
      }
    }
    const out = transformer.transformAgentToClient(line);
    process.stdout.write(`${out}\n`);
  }

  const stdinRl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  stdinRl.on('line', line => {
    inboundQueue = inboundQueue.catch(() => {}).then(() => handleClientLine(line));
  });
  stdinRl.on('close', () => {
    inboundQueue.catch(() => {}).finally(() => {
      try { child.stdin?.end(); } catch {}
    });
  });

  const stdoutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  stdoutRl.on('line', line => {
    outboundQueue = outboundQueue.catch(() => {}).then(() => handleAgentLine(line));
  });

  child.stdin.on('error', () => {});
  child.on('error', err => {
    process.stderr.write(`Failed to start claude-agent-acp: ${err?.message ?? err}\n`);
    process.exit(1);
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      try { child.kill(sig); } catch {}
    });
  }

  child.on('close', (code, signal) => {
    stdinRl.close();
    stdoutRl.close();
    outboundQueue.catch(() => {}).finally(() => {
      if (signal) process.exit(130);
      process.exit(code ?? 0);
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
