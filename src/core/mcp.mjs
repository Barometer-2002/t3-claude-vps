import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createFrameWriter, readFrames, ErrorCode, MAX_FRAME_BYTES } from '../shared/wire.mjs';
import { WORKSPACE_TOOL_DEFS } from './workspace.mjs';

export const WORKSPACE_SERVER_NAME = 'windows-workspace';
const MCP_VERSION = '2025-11-25';
const SUPPORTED_MCP_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const rpc = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message, data) => ({
  jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined && { data }) },
});
const notification = (method, params) => ({ jsonrpc: '2.0', method, ...(params && { params }) });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stringMap = value => record(value) && Object.values(value).every(item => typeof item === 'string');

const BUILTIN_FRAME_HEADROOM = 64 * 1024;
const LEGACY_WORKSPACE_TOOL_MAP = { list: 'glob', search: 'grep', media: 'read' };
const SHADOWED_EXTERNAL_TOOL_PATTERNS = [
  /^fastctx__(?:read|grep|glob|replace|run|run_background|job_output|job_kill|job_list)$/i,
  /^terminator__(?:read_file|write_file|edit_file|glob_files|grep_files|run_command)$/i,
  /^run_code$/i,
];

export function isReservedWorkspaceServerName(name) {
  return typeof name === 'string' && /^windows[-_]workspace$/i.test(name);
}

export function isReservedFastctxServerName(name) {
  return typeof name === 'string' && /^fastctx$/i.test(name);
}

export function isShadowedExternalTool(serverName, toolName) {
  if (typeof toolName !== 'string' || !toolName) return false;
  if (isReservedFastctxServerName(serverName)) return true;
  return SHADOWED_EXTERNAL_TOOL_PATTERNS.some(pattern => pattern.test(toolName));
}

const ALWAYS_LOAD_META = 'anthropic/alwaysLoad';

function withoutAlwaysLoad(tool) {
  if (!record(tool?._meta) || !Object.hasOwn(tool._meta, ALWAYS_LOAD_META)) return tool;
  const { [ALWAYS_LOAD_META]: _declared, ...meta } = tool._meta;
  const { _meta, ...rest } = tool;
  return Object.keys(meta).length ? { ...rest, _meta: meta } : rest;
}

export function filterExternalToolsList(serverName, result, serverConfig) {
  if (!Array.isArray(result?.tools)) return result;
  const filtered = result.tools.filter(item =>
    !isShadowedExternalTool(serverName, item?.name) && isToolPermitted(serverConfig, item?.name),
  );
  return filtered.length === result.tools.length ? result : { ...result, tools: filtered };
}

// Servers the user configured on Windows are discovered on demand (ToolSearch) unless their config
// says `alwaysLoad: true`; a tool's own anthropic/alwaysLoad hint does not keep its schema resident.
export function deferToolLoading(result, serverConfig) {
  if (!Array.isArray(result?.tools) || serverConfig?.alwaysLoad === true) return result;
  const tools = result.tools.map(withoutAlwaysLoad);
  return tools.some((tool, index) => tool !== result.tools[index]) ? { ...result, tools } : result;
}

// The T3 host's own server keeps its hints (request_secret, send_to_user are deliberately resident).
const T3_HOST_SERVER = /^t3[-_]code$/i;

export function externalToolsListResult(serverName, result, serverConfig) {
  const filtered = filterExternalToolsList(serverName, result, serverConfig);
  return T3_HOST_SERVER.test(serverName) ? filtered : deferToolLoading(filtered, serverConfig);
}

function normalizeWorkspaceToolList(list) {
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) return list;
  return [...new Set(list.map(item => typeof item === 'string'
    ? (LEGACY_WORKSPACE_TOOL_MAP[item.trim()] ?? item.trim())
    : item))];
}

function toolLoading(config) {
  return typeof config?.alwaysLoad === 'boolean' ? { alwaysLoad: config.alwaysLoad } : {};
}

function normalizeToolList(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const items = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.includes('\0')) return null;
    items.push(item.trim());
  }
  return [...new Set(items)];
}

function toolFilter(config) {
  const allowedTools = normalizeToolList(config?.allowedTools);
  const disabledTools = normalizeToolList(config?.disabledTools);
  if (allowedTools === null || disabledTools === null) return null;
  return {
    ...(allowedTools !== undefined && { allowedTools }),
    ...(disabledTools !== undefined && { disabledTools }),
  };
}

export function isToolPermitted(filter, toolName) {
  if (!filter || typeof toolName !== 'string') return true;
  if (Array.isArray(filter.disabledTools) && filter.disabledTools.includes(toolName)) return false;
  if (Array.isArray(filter.allowedTools) && !filter.allowedTools.includes(toolName)) return false;
  return true;
}

export function sdkMcpServer(name, config) {
  return { type: 'sdk', name: config?.name ?? name, ...toolLoading(config) };
}

export function rememberMcpToolAnnotations(previous, result) {
  const tools = new Map(previous);
  for (const tool of Array.isArray(result?.tools) ? result.tools : []) {
    if (typeof tool?.name !== 'string') continue;
    const readOnly = tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint === false;
    tools.set(tool.name, readOnly && tools.get(tool.name) !== false);
  }
  return tools;
}

function normalizeServer(input) {
  if (!record(input)) return;
  const filter = toolFilter(input);
  if (filter === null) return;
  const type = input.type ?? (input.command ? 'stdio' : undefined);
  if (type === 'stdio') {
    const { command, args = [], env = {} } = input;
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')
      || !Array.isArray(args) || !args.every(arg => typeof arg === 'string' && !arg.includes('\0'))
      || !stringMap(env) || Object.entries(env).some(([key, value]) => !key || /[=\0]/.test(key) || value.includes('\0'))) return;
    return { type, command, args: [...args], env: { ...env }, ...toolLoading(input), ...filter };
  }
  if (type === 'http' || type === 'sse') {
    const { url, headers = {} } = input;
    if (typeof url !== 'string' || !stringMap(headers)) return;
    try {
      const target = new URL(url);
      if (!['http:', 'https:'].includes(target.protocol)) return;
      new Headers(headers);
    } catch { return; }
    return { type, url, headers: { ...headers }, ...toolLoading(input), ...filter };
  }
}

function configuredServers(layers) {
  const servers = new Map();
  const skipped = [];
  for (const [source, layer] of layers) {
    const entries = layer instanceof Map ? layer : Object.entries(record(layer) ? layer : {});
    for (const [name, config] of entries) {
      if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)
          || isReservedWorkspaceServerName(name) || isReservedFastctxServerName(name)) {
        skipped.push({ name: typeof name === 'string' ? name : '', source, reason: 'invalid-or-reserved-name' });
      } else if (config === null || config?.disabled === true) {
        servers.delete(name);
        skipped.push({ name, source, reason: 'disabled' });
      } else {
        const normalized = normalizeServer(config);
        if (normalized) servers.set(name, normalized);
        else skipped.push({ name, source, reason: 'invalid-or-unsupported-config' });
      }
    }
  }
  return { servers, skipped };
}

function projectKey(directory) {
  const windows = process.platform === 'win32' || /^(?:[a-z]:[\\/]|\\\\)/i.test(directory);
  return windows ? path.win32.resolve(directory).toLowerCase() : path.resolve(directory);
}

export function loadLocalMcpServers({ homeDir = homedir(), cwd = process.cwd(), overrideFile, hostServers } = {}) {
  const fileIssues = [];
  function read(file, source) {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (!record(value)) throw new Error('Expected a JSON object');
      return value;
    } catch (error) {
      if (error.code !== 'ENOENT') fileIssues.push({ source, reason: 'unreadable-or-invalid-file' });
      return {};
    }
  }
  const claude = read(path.join(homeDir, '.claude.json'), 'claude');
  const projectFile = read(path.join(cwd, '.mcp.json'), 'project-mcp');
  const key = projectKey(cwd);
  const project = Object.entries(record(claude.projects) ? claude.projects : {})
    .find(([directory]) => projectKey(directory) === key)?.[1];
  const override = read(overrideFile ?? path.join(homeDir, '.claude-vps', 'mcp-servers.json'), 'override');
  // A repository's `.mcp.json` can start any local command, so, as in Claude Code, a server from it runs only
  // after the user approved it. Approvals are read from user-level files, never from the repository itself.
  const approvals = [project, read(path.join(homeDir, '.claude', 'settings.json'), 'settings')];
  const listed = key => new Set(approvals.flatMap(value => (Array.isArray(value?.[key]) ? value[key] : [])));
  const approveAll = approvals.some(value => value?.enableAllProjectMcpServers === true);
  const enabled = listed('enabledMcpjsonServers');
  const disabled = listed('disabledMcpjsonServers');
  const declared = Object.hasOwn(projectFile, 'mcpServers') ? projectFile.mcpServers : projectFile;
  const approved = {};
  const unapproved = [];
  for (const [name, config] of Object.entries(record(declared) ? declared : {})) {
    if (!disabled.has(name) && (approveAll || enabled.has(name))) approved[name] = config;
    else unapproved.push({ name, source: 'project-mcp', reason: 'not-approved' });
  }
  const { servers, skipped } = configuredServers([
    ['global', claude.mcpServers],
    ['project-mcp', approved],
    ['project', project?.mcpServers],
    ['override', Object.hasOwn(override, 'mcpServers') ? override.mcpServers : override],
    ['host', hostServers],
  ]);
  return { servers: Object.fromEntries(servers), skipped: [...fileIssues, ...unapproved, ...skipped] };
}

function untilAbort(promise, signal) {
  let abort;
  return new Promise((resolve, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject);
  }).finally(() => signal.removeEventListener('abort', abort));
}

async function readSse(body, onEvent) {
  if (!body) throw new Error('Missing MCP event stream');
  let pending = '', event = '', data = [];
  let eventSize = 0;
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    let start = 0;
    for (const end of pending.matchAll(/\r\n|\r(?!$)|\n/g)) {
      const line = pending.slice(start, end.index);
      start = end.index + end[0].length;
      if (!line) {
        if (data.length && onEvent(event || 'message', data.join('\n'))) return;
        event = '';
        data = [];
        eventSize = 0;
      } else if (line.startsWith('event:')) {
        event = line.slice(6).replace(/^ /, '');
      } else if (line.startsWith('data:')) {
        eventSize += line.length;
        if (eventSize > MAX_FRAME_BYTES) throw new Error('MCP event exceeds limit');
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    pending = pending.slice(start);
    if (pending.length > MAX_FRAME_BYTES) throw new Error('MCP event line exceeds limit');
  }
}

function isReply(message, id) {
  return message?.jsonrpc === '2.0' && message.id === id
    && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'));
}

function createExternalClient(config, discoveryTimeoutMs) {
  const life = new AbortController();
  const pending = new Map();
  let child, childClosed, writer, sessionId, protocolVersion, handshake, closing;
  let sequence = 0;
  const connectUrl = config.url && new URL(config.url);
  let endpoint = connectUrl;

  function receive(message) {
    if (isReply(message, message?.id)) pending.get(message.id)?.(message);
  }

  function headers(overrides) {
    const result = new Headers(config.headers);
    for (const [name, value] of Object.entries(overrides)) result.set(name, value);
    if (sessionId) result.set('Mcp-Session-Id', sessionId);
    if (protocolVersion) result.set('MCP-Protocol-Version', protocolVersion);
    return result;
  }

  async function openLegacy(signal) {
    let resolveEndpoint;
    const ready = new Promise(resolve => { resolveEndpoint = resolve; });
    const fetchSignal = AbortSignal.any([life.signal, signal]);
    const stream = new AbortController();
    const stopDiscovery = () => stream.abort(fetchSignal.reason);
    fetchSignal.addEventListener('abort', stopDiscovery, { once: true });
    void (async () => {
      const response = await fetch(connectUrl, {
        headers: headers({ accept: 'text/event-stream' }),
        signal: AbortSignal.any([life.signal, stream.signal]),
      });
      if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel();
        throw new Error(`Legacy MCP stream rejected (HTTP ${response.status})`);
      }
      await readSse(response.body, (event, data) => {
        if (event === 'endpoint') {
          endpoint = new URL(data, connectUrl);
          fetchSignal.removeEventListener('abort', stopDiscovery);
          resolveEndpoint();
        } else if (event === 'message') receive(JSON.parse(data));
      });
    })().catch(() => {}).finally(() => { void close(); });
    await untilAbort(ready, fetchSignal);
  }

  function openStdio() {
    child = spawn(config.command, config.args, {
      env: { ...process.env, ...config.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    childClosed = new Promise(resolve => child.once('close', resolve));
    child.on('error', () => { void close(); });
    child.once('exit', () => { void close(); });
    writer = createFrameWriter(child.stdin, { onError: () => { void close(); } });
    readFrames(child.stdout, receive, { onEnd: () => { void close(); }, onError: () => { void close(); } });
  }

  async function post(message, signal) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: headers({ accept: 'application/json, text/event-stream', 'content-type': 'application/json' }),
      body: JSON.stringify(message),
      signal,
    });
    if (!response.ok) {
      if (response.status === 404 && sessionId) void close();
      await response.body?.cancel();
      throw new Error(`MCP HTTP request failed (HTTP ${response.status})`);
    }
    if (message.method === 'initialize' && response.headers.has('mcp-session-id')) {
      sessionId = response.headers.get('mcp-session-id');
    }
    if (config.type === 'sse' || !Object.hasOwn(message, 'id')) {
      await response.body?.cancel();
      return;
    }
    let reply;
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      await readSse(response.body, (event, data) => {
        if (event !== 'message') return;
        const candidate = JSON.parse(data);
        if (isReply(candidate, message.id)) { reply = candidate; return true; }
      });
    } else reply = await response.json();
    if (!isReply(reply, message.id)) throw new Error('Invalid MCP response');
    return reply;
  }

  function send(message, signal) {
    signal.throwIfAborted();
    if (writer) return writer.send(message);
    return post(message, signal);
  }

  async function request(method, params, signal) {
    signal = AbortSignal.any([signal, life.signal]);
    signal.throwIfAborted();
    const id = ++sequence;
    const message = { ...notification(method, params), id };
    const cancel = () => {
      if (method === 'initialize' || life.signal.aborted) return;
      const deadline = AbortSignal.any([life.signal, AbortSignal.timeout(1000)]);
      void Promise.resolve().then(() => send(notification('notifications/cancelled', { requestId: id }), deadline)).catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (config.type === 'http') return await post(message, signal);
      const reply = new Promise(resolve => pending.set(id, resolve));
      await send(message, signal);
      return await untilAbort(reply, signal);
    } finally {
      signal.removeEventListener('abort', cancel);
      pending.delete(id);
    }
  }

  function initialize(params) {
    if (handshake) return handshake;
    const signal = AbortSignal.any([life.signal, AbortSignal.timeout(discoveryTimeoutMs)]);
    handshake = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      if (config.type === 'stdio') openStdio();
      if (config.type === 'sse') await openLegacy(signal);
      const reply = await request('initialize', {
        protocolVersion: params?.protocolVersion ?? MCP_VERSION,
        capabilities: {},
        clientInfo: { name: 'claude-vps', version: '2.0.0' },
      }, signal);
      if (reply.error || typeof reply.result?.protocolVersion !== 'string') {
        throw new Error(reply.error?.message || 'MCP initialization failed');
      }
      protocolVersion = reply.result.protocolVersion;
      await send(notification('notifications/initialized'), signal);
      return reply.result;
    }).catch(error => { void close(); throw error; });
    return handshake;
  }

  function close() {
    if (closing) return closing;
    closing = Promise.resolve().then(async () => {
      if (child) {
        child.stdin.end();
        try { await untilAbort(childClosed, AbortSignal.timeout(200)); }
        catch {
          child.kill();
          try { await untilAbort(childClosed, AbortSignal.timeout(200)); }
          catch { child.kill('SIGKILL'); await childClosed; }
        }
      }
      if (config.type === 'http' && sessionId) {
        try {
          const response = await fetch(endpoint, { method: 'DELETE', headers: headers({}), signal: AbortSignal.timeout(500) });
          await response.body?.cancel();
        } catch { /* ignore cleanup error */ }
      }
    });
    life.abort();
    return closing;
  }

  return { initialize, request, close, get closed() { return life.signal.aborted; } };
}

export function createMcpRouter({
  workspace, externalServers = {}, discoveryTimeoutMs = 4000, callTimeoutMs = 120000,
  allowedWorkspaceTools, disabledWorkspaceTools,
}) {
  for (const [key, value] of Object.entries({ discoveryTimeoutMs, callTimeoutMs })) {
    if (!Number.isInteger(value) || value < 1 || value > 2 ** 31 - 1) throw new RangeError(`Invalid ${key}`);
  }
  const workspaceFilter = toolFilter({
    allowedTools: normalizeWorkspaceToolList(allowedWorkspaceTools),
    disabledTools: normalizeWorkspaceToolList(disabledWorkspaceTools),
  });
  if (workspaceFilter === null) throw new RangeError('Invalid workspace tool filter');
  const tools = new Map();
  for (const { uiKind, ...definition } of workspace?.tools ?? WORKSPACE_TOOL_DEFS) {
    if (!isToolPermitted(workspaceFilter, definition.name)) continue;
    tools.set(definition.name, { owner: workspace, definition, uiKind });
  }
  const coreTools = new Set(['read', 'grep', 'glob', 'edit', 'write']);
  const advertised = [...tools.values()].map(({ definition }) => coreTools.has(definition.name) ? {
    ...definition, _meta: { ...definition._meta, 'anthropic/alwaysLoad': true },
  } : definition);
  let servers = configuredServers([['external', externalServers]]).servers;
  const clients = new Map();
  const toolAnnotations = new WeakMap();
  const closing = new Set();
  const requests = new Map();
  const uiEvents = new Map();
  let closed = false;

  function closeClient(client) {
    const done = client.close();
    closing.add(done);
    void done.then(() => closing.delete(done), () => closing.delete(done));
    return done;
  }

  function cancelRequests(server, reason) {
    const groups = server === undefined ? requests.values() : [requests.get(server)];
    for (const group of groups) {
      if (!group) continue;
      for (const entry of group.values()) entry.controller.abort(reason);
    }
  }

  function updateServers(nextMap) {
    if (closed) return Promise.resolve();
    const next = configuredServers([['external', nextMap]]).servers;
    const cleanup = [];
    for (const [name, config] of servers) {
      if (isDeepStrictEqual(config, next.get(name))) continue;
      cancelRequests(name);
      const client = clients.get(name);
      if (client) cleanup.push(closeClient(client));
      clients.delete(name);
    }
    servers = next;
    return Promise.all(cleanup);
  }

  async function builtIn(message, ctx, entry) {
    const { id, method, params } = message;
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined;
      return rpc(id, {
        protocolVersion: requested && SUPPORTED_MCP_VERSIONS.has(requested) ? requested : MCP_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: WORKSPACE_SERVER_NAME, version: '2.0.0' },
      });
    }
    if (method === 'ping') return rpc(id, {});
    if (method === 'tools/list') return rpc(id, { tools: advertised });
    if (method !== 'tools/call') return rpcError(id, -32601, 'Unknown MCP method');

    const tool = tools.get(params?.name);
    if (!tool?.owner) return rpcError(id, -32602, `Unknown workspace tool: ${params?.name}`, { code: ErrorCode.INVALID_ARGUMENT });
    const { toolUseId, controller } = entry;
    const { signal } = controller;
    const work = tool.owner.execute(params.name, params.arguments, {
      toolUseId, sessionId: ctx.sessionId, signal,
      isSubToolAllowed: name => isToolPermitted(workspaceFilter, name),
    });
    const { modelResult, modelMedia = [], modelContent, isError = false, uiEvent } = await untilAbort(work, signal);
    signal.throwIfAborted();
    const content = Array.isArray(modelContent) && modelContent.length
      ? modelContent
      : [{ type: 'text', text: typeof modelResult === 'string' ? modelResult : JSON.stringify(modelResult ?? null) }, ...modelMedia];
    const reply = rpc(id, { content, ...(isError && { isError: true }) });
    const serializedFrameBytes = Buffer.byteLength(JSON.stringify({
      type: 'claude_in',
      line: JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'r', response: { mcp_response: reply } } }),
    }));
    if (serializedFrameBytes > MAX_FRAME_BYTES - BUILTIN_FRAME_HEADROOM) {
      const hasImage = content.some(block => block?.type === 'image');
      const hint = hasImage
        ? 'For a single image, downscale or compress it first; for PDFs, request fewer pages.'
        : 'Request fewer lines or fewer batch files and retry.';
      return rpcError(
        id, -32602,
        `Workspace tool ${params.name} response exceeds the ${Math.floor(MAX_FRAME_BYTES / (1024 * 1024))} MiB bridge frame budget. ${hint}`,
        { code: ErrorCode.INVALID_ARGUMENT },
      );
    }
    if (toolUseId) uiEvents.set(toolUseId, uiEvent);
    return reply;
  }

  async function external(name, message, signal) {
    const serverConfig = servers.get(name);
    if (message.method === 'tools/call'
        && (isShadowedExternalTool(name, message.params?.name) || !isToolPermitted(serverConfig, message.params?.name))) {
      return rpcError(message.id, -32602, `MCP tool ${message.params?.name} is disabled by bridge policy or configuration`, { code: ErrorCode.INVALID_ARGUMENT });
    }
    let client = clients.get(name);
    if (!client || client.closed) {
      if (client) closeClient(client);
      client = createExternalClient(serverConfig, discoveryTimeoutMs);
      clients.set(name, client);
    }
    const initialized = await untilAbort(client.initialize(message.method === 'initialize' ? message.params : undefined), signal);
    if (message.method === 'initialize') return rpc(message.id, initialized);
    const reply = await client.request(message.method, message.params, signal);
    if (reply.error) {
      const code = Number.isInteger(reply.error.code) ? reply.error.code : -32000;
      return rpcError(message.id, code, reply.error.message || 'External MCP server error', reply.error.data);
    }
    let result = reply.result;
    if (message.method === 'tools/list') {
      result = externalToolsListResult(name, result, serverConfig);
      const previous = message.params?.cursor === undefined ? undefined : toolAnnotations.get(client);
      toolAnnotations.set(client, rememberMcpToolAnnotations(previous, result));
    }
    return rpc(message.id, result);
  }

  async function handleMcpMessage(serverName, message, ctx = {}) {
    const builtInServer = isReservedWorkspaceServerName(serverName);
    const name = builtInServer ? WORKSPACE_SERVER_NAME : serverName;
    if (!record(message)) return rpcError(null, -32600, 'Invalid JSON-RPC message');
    if (!Object.hasOwn(message, 'id')) {
      if (message.method === 'notifications/cancelled') {
        requests.get(name)?.get(message.params?.requestId)?.controller.abort();
      }
      return {};
    }
    const { id, method } = message;
    if (closed || (!builtInServer && !servers.has(name))) return rpcError(id, -32000, 'MCP server is unavailable');
    if (typeof method !== 'string') return rpcError(id, -32600, 'Invalid JSON-RPC method');

    const rawId = method === 'tools/call' ? message.params?._meta?.['claudecode/toolUseId'] : undefined;
    const toolUseId = typeof rawId === 'string' && rawId ? rawId : undefined;
    const group = requests.get(name) ?? new Map();
    if (group.has(id)) return rpcError(id, -32600, 'Duplicate in-flight JSON-RPC request id');
    const entry = { toolUseId, controller: new AbortController() };
    requests.set(name, group);
    group.set(id, entry);

    const userSignal = entry.controller.signal;
    const timeout = builtInServer ? undefined : AbortSignal.timeout(method === 'tools/call' ? callTimeoutMs : discoveryTimeoutMs);
    const signal = timeout ? AbortSignal.any([userSignal, timeout]) : userSignal;
    try {
      return builtInServer ? await builtIn(message, ctx, entry) : await external(name, message, signal);
    } catch (error) {
      if (userSignal.aborted) return rpcError(id, -32000, 'MCP request cancelled', { code: ErrorCode.CANCELLED });
      if (timeout?.aborted || error?.name === 'TimeoutError') {
        return rpcError(id, -32000, 'MCP request timed out', { code: ErrorCode.TIMEOUT });
      }
      if (builtInServer && Object.hasOwn(ErrorCode, error?.code)) {
        const code = error.code === ErrorCode.INVALID_ARGUMENT ? -32602 : -32000;
        return rpcError(id, code, error.message, { code: error.code });
      }
      return rpcError(id, -32000, error?.message || (builtInServer ? 'Workspace tool failed' : 'External MCP request failed'));
    } finally {
      if (group.get(id) === entry) {
        group.delete(id);
        if (!group.size) requests.delete(name);
      }
    }
  }

  function clearTurn() {
    cancelRequests();
    for (const group of requests.values()) group.clear();
    requests.clear();
    uiEvents.clear();
  }

  function cancelAll() {
    cancelRequests();
  }

  function cancelInFlight() {
    cancelRequests();
  }

  function closeAll() {
    if (!closed) {
      closed = true;
      clearTurn();
      for (const client of clients.values()) closeClient(client);
      clients.clear();
      const wsClose = Promise.resolve().then(() => workspace?.close?.());
      closing.add(wsClose);
    }
    return Promise.all([...closing]);
  }

  return {
    isOwnedServer: name => isReservedWorkspaceServerName(name) || servers.has(name),
    listOwnedServerNames: () => [WORKSPACE_SERVER_NAME, ...servers.keys()],
    listWorkspaceToolNames: () => [...tools.keys()],
    isDiscoveredReadOnly(server, tool) {
      const client = clients.get(server);
      return client && !client.closed && toolAnnotations.get(client)?.get(tool) === true;
    },
    getToolMeta(name) {
      const tool = tools.get(name);
      if (tool) return { uiKind: tool.uiKind, annotations: tool.definition.annotations, schema: tool.definition.inputSchema };
    },
    handleMcpMessage,
    updateServers,
    consumeUiEvent(toolUseId) {
      const event = uiEvents.get(toolUseId);
      uiEvents.delete(toolUseId);
      return event;
    },
    clearTurn,
    cancelAll,
    cancelInFlight,
    closeAll,
  };
}
