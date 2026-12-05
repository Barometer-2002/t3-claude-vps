import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createFrameWriter, readFrames, ErrorCode, MAX_FRAME_BYTES } from '../shared/wire.mjs';
import { WORKSPACE_TOOL_DEFS } from './workspace.mjs';
import { RUNNER_TOOL_DEFS } from './runner.mjs';

export const WORKSPACE_SERVER_NAME = 'windows-workspace';
const MCP_VERSION = '2025-11-25';
const MAX_TURN_ENTRIES = 256;
const rpc = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message, data) => ({
  jsonrpc: '2.0', id, error: { code, message, ...(data && { data }) },
});
const notification = (method, params) => ({ jsonrpc: '2.0', method, ...(params && { params }) });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stringMap = value => record(value) && Object.values(value).every(item => typeof item === 'string');

export function isReservedWorkspaceServerName(name) {
  return typeof name === 'string' && /^windows[-_]workspace$/i.test(name);
}

function normalizeServer(input) {
  if (!record(input)) return;
  const type = input.type ?? (input.command ? 'stdio' : undefined);
  if (type === 'stdio') {
    const { command, args = [], env = {} } = input;
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')
      || !Array.isArray(args) || !args.every(arg => typeof arg === 'string' && !arg.includes('\0'))
      || !stringMap(env) || Object.entries(env).some(([key, value]) => !key || /[=\0]/.test(key) || value.includes('\0'))) return;
    return { type, command, args: [...args], env: { ...env } };
  }
  if (type === 'http' || type === 'sse') {
    const { url, headers = {} } = input;
    if (typeof url !== 'string' || !stringMap(headers)) return;
    try {
      const target = new URL(url);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) return;
      new Headers(headers);
    } catch { return; }
    return { type, url, headers: { ...headers } };
  }
}

function configuredServers(layers) {
  const servers = new Map();
  const skipped = [];
  for (const [source, layer] of layers) {
    const entries = layer instanceof Map ? layer : Object.entries(record(layer) ? layer : {});
    for (const [name, config] of entries) {
      if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name) || isReservedWorkspaceServerName(name)) {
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
  const key = projectKey(cwd);
  const project = Object.entries(record(claude.projects) ? claude.projects : {})
    .find(([directory]) => projectKey(directory) === key)?.[1];
  const override = read(overrideFile ?? path.join(homeDir, '.claude-vps', 'mcp-servers.json'), 'override');
  const { servers, skipped } = configuredServers([
    ['global', claude.mcpServers], ['project', project?.mcpServers],
    ['override', Object.hasOwn(override, 'mcpServers') ? override.mcpServers : override], ['host', hostServers],
  ]);
  return { servers: Object.fromEntries(servers), skipped: [...fileIssues, ...skipped] };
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

function createPool(limit) {
  let active = 0;
  const waiting = new Set();
  function drain() {
    for (const entry of waiting) {
      if (active >= limit) break;
      waiting.delete(entry);
      if (!entry.signal.aborted) {
        active++;
        entry.granted = true;
        entry.resolve();
      }
    }
  }
  return async (signal, operation) => {
    signal.throwIfAborted();
    const entry = { signal };
    const ready = new Promise(resolve => { entry.resolve = resolve; });
    waiting.add(entry);
    drain();
    try {
      await untilAbort(ready, signal);
      signal.throwIfAborted();
      return await operation();
    } finally {
      waiting.delete(entry);
      if (entry.granted) active--;
      drain();
    }
  };
}

// Return when the handler accepts an event, even if the server keeps the stream open.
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

function createExternalClient(config, discoveryTimeoutMs, withSlot) {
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
    // The discovery signal only covers endpoint discovery. The stream lives with the client.
    const stream = new AbortController();
    const stopDiscovery = () => stream.abort(fetchSignal.reason);
    fetchSignal.addEventListener('abort', stopDiscovery, { once: true });
    void (async () => {
      const response = await fetch(connectUrl, {
        headers: headers({ accept: 'text/event-stream' }),
        signal: AbortSignal.any([life.signal, stream.signal]), redirect: 'error',
      });
      if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel();
        throw new Error('Legacy MCP stream rejected');
      }
      await readSse(response.body, (event, data) => {
        if (event === 'endpoint') {
          const target = new URL(data, connectUrl);
          if (target.origin !== connectUrl.origin || target.username || target.password) throw new Error('Invalid MCP endpoint');
          endpoint = target;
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
      method: 'POST', headers: headers({ accept: 'application/json, text/event-stream', 'content-type': 'application/json' }),
      body: JSON.stringify(message), signal, redirect: 'error',
    });
    if (!response.ok) {
      if (response.status === 404 && sessionId) void close();
      await response.body?.cancel();
      throw new Error('MCP HTTP request failed');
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
        if (isReply(candidate, message.id)) {
          reply = candidate;
          return true;
        }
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
    handshake = withSlot(signal, async () => {
      signal.throwIfAborted();
      if (config.type === 'stdio') openStdio();
      if (config.type === 'sse') await openLegacy(signal);
      const reply = await request('initialize', {
        protocolVersion: params?.protocolVersion ?? MCP_VERSION,
        capabilities: {},
        clientInfo: { name: 'claude-vps', version: '2.0.0' },
      }, signal);
      if (reply.error || typeof reply.result?.protocolVersion !== 'string') throw new Error('MCP initialization failed');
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
          const response = await fetch(endpoint, {
            method: 'DELETE', headers: headers({}), signal: AbortSignal.timeout(500), redirect: 'error',
          });
          await response.body?.cancel();
        } catch { /* An expired or unreachable session needs no further local cleanup. */ }
      }
    });
    life.abort();
    return closing;
  }

  return { initialize, request, close, get closed() { return life.signal.aborted; } };
}

export function createMcpRouter({
  workspace, runner, externalServers = {}, discoveryTimeoutMs = 4000,
  callTimeoutMs = 120000, maxExternalConcurrency = 4,
}) {
  for (const [key, value] of Object.entries({ discoveryTimeoutMs, callTimeoutMs, maxExternalConcurrency })) {
    if (!Number.isInteger(value) || value < 1 || value > 2 ** 31 - 1) throw new RangeError(`Invalid ${key}`);
  }
  const tools = new Map();
  for (const [owner, definitions] of [[workspace, WORKSPACE_TOOL_DEFS], [runner, RUNNER_TOOL_DEFS]]) {
    for (const { uiKind, ...definition } of owner?.tools ?? definitions) {
      tools.set(definition.name, { owner, definition, uiKind });
    }
  }
  const advertised = [...tools.values()].map(tool => tool.definition);
  const withSlot = createPool(maxExternalConcurrency);
  let servers = configuredServers([['external', externalServers]]).servers;
  const clients = new Map();
  const closing = new Set();
  const requests = new Map();
  const turnTools = new Map();
  let pendingWithoutToolId = 0;
  let closed = false;

  function closeClient(client) {
    const done = client.close();
    closing.add(done);
    void done.then(() => closing.delete(done), () => closing.delete(done));
    return done;
  }

  function cancelRequests(server) {
    const groups = server === undefined ? requests.values() : [requests.get(server)];
    for (const group of groups) {
      if (!group) continue;
      for (const entry of group.values()) entry.controller.abort();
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
      return rpc(id, {
        protocolVersion: params?.protocolVersion ?? MCP_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: WORKSPACE_SERVER_NAME, version: '2.0.0' },
      });
    }
    if (method === 'ping') return rpc(id, {});
    if (method === 'tools/list') return rpc(id, { tools: advertised });
    if (method !== 'tools/call') return rpcError(id, -32601, 'Unknown MCP method');

    const tool = tools.get(params?.name);
    if (!tool?.owner) return rpcError(id, -32602, 'Unknown workspace tool', { code: ErrorCode.INVALID_ARGUMENT });
    const { toolUseId, controller } = entry;
    const { signal } = controller;
    const work = tool.owner.execute(params.name, params.arguments, { toolUseId, sessionId: ctx.sessionId, signal });
    const { modelResult, uiEvent } = await untilAbort(work, signal);
    signal.throwIfAborted();
    const text = typeof modelResult === 'string' ? modelResult : JSON.stringify(modelResult ?? null);
    if (toolUseId && turnTools.get(toolUseId) === entry) entry.uiEvent = uiEvent;
    return rpc(id, { content: [{ type: 'text', text }] });
  }

  async function external(name, message, signal) {
    let client = clients.get(name);
    if (!client || client.closed) {
      if (client) closeClient(client);
      client = createExternalClient(servers.get(name), discoveryTimeoutMs, withSlot);
      clients.set(name, client);
    }
    const initialized = await untilAbort(client.initialize(message.method === 'initialize' ? message.params : undefined), signal);
    if (message.method === 'initialize') return rpc(message.id, initialized);
    const reply = await withSlot(signal, () => client.request(message.method, message.params, signal));
    if (reply.error) {
      // Transport details and upstream error data can contain private local configuration.
      const code = Number.isInteger(reply.error.code) ? reply.error.code : -32000;
      return rpcError(message.id, code, 'External MCP server rejected the request');
    }
    return rpc(message.id, reply.result);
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
    if (toolUseId && turnTools.has(toolUseId)) return rpcError(id, -32600, 'Duplicate toolUseId');
    if (turnTools.size + pendingWithoutToolId >= MAX_TURN_ENTRIES) {
      // Discovery and keepalives for the in-process server do not use the turn registry.
      if (builtInServer && method !== 'tools/call') return builtIn(message, ctx);
      return rpcError(id, -32000, 'MCP turn registry is full');
    }
    const entry = { toolUseId, controller: new AbortController() };
    requests.set(name, group);
    group.set(id, entry);
    if (toolUseId) turnTools.set(toolUseId, entry);
    else pendingWithoutToolId++;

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
        return rpcError(id, code, error.message, { code: error.code, ...(error.reason && { reason: error.reason }) });
      }
      return rpcError(id, -32000, builtInServer ? 'Workspace tool failed' : 'External MCP request failed');
    } finally {
      if (group.get(id) === entry) {
        group.delete(id);
        if (!toolUseId) pendingWithoutToolId--;
        if (!group.size) requests.delete(name);
      }
    }
  }

  function clearTurn() {
    cancelRequests();
    for (const group of requests.values()) group.clear();
    requests.clear();
    turnTools.clear();
    pendingWithoutToolId = 0;
  }

  function cancelAll(reason) {
    cancelRequests();
    return runner?.cancelAll?.(reason);
  }

  function closeAll() {
    if (!closed) {
      closed = true;
      clearTurn();
      for (const client of clients.values()) closeClient(client);
      clients.clear();
      const jobs = Promise.resolve().then(() => runner?.cancelAll?.('MCP router closed'));
      closing.add(jobs);
    }
    return Promise.all([...closing]);
  }

  return {
    isOwnedServer: name => isReservedWorkspaceServerName(name) || servers.has(name),
    listOwnedServerNames: () => [WORKSPACE_SERVER_NAME, ...servers.keys()],
    getToolMeta(name) {
      const tool = tools.get(name);
      if (tool) return { uiKind: tool.uiKind, annotations: tool.definition.annotations, schema: tool.definition.inputSchema };
    },
    handleMcpMessage,
    updateServers,
    consumeUiEvent(toolUseId) {
      const entry = turnTools.get(toolUseId);
      const uiEvent = entry?.uiEvent;
      if (entry) delete entry.uiEvent;
      return uiEvent;
    },
    clearTurn,
    cancelAll,
    closeAll,
  };
}
