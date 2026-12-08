import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { MAX_FRAME_BYTES } from '../shared/wire.mjs';
import { isReservedWorkspaceServerName, WORKSPACE_SERVER_NAME } from './mcp.mjs';

const ROUTE_RE = /^\/mcp\/([a-zA-Z0-9_-]{1,64})\/?$/;
const PRE_TOOL_USE_PATH = '/hook/pre-tool-use';
const VALID_HOOK_DECISIONS = new Set(['allow', 'deny', 'ask']);
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function tokenMatches(expected, header) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice(7), 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function isAllowedOrigin(origin) {
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || !origin.trim()) return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': String(body.length), ...extraHeaders });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (status, message, rpcCode) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(message), { status, rpcCode }));
    };
    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        fail(413, 'Request body exceeds limit', -32600);
        return;
      }
      chunks.push(buf);
    });
    req.on('error', err => fail(400, err.message || 'Request stream error', -32600));
    req.on('aborted', () => fail(499, 'Client aborted request', -32000));
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks, total).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { status: 400, rpcCode: -32700 }));
      }
    });
  });
}

// Exposes a local MCP router over stateless Streamable HTTP on loopback so an interactive
// VPS `claude` CLI can reach local Windows MCP servers through an SSH `-R` tunnel without
// sending upstream credentials or commands to the VPS.
export function createMcpHttpBridge({
  router,
  localPermissions,
  onPreToolUse,
  host = '127.0.0.1',
  port = 0,
  token = randomBytes(32).toString('hex'),
  maxBodyBytes = MAX_FRAME_BYTES,
  sessionId,
} = {}) {
  if (!router || typeof router.handleMcpMessage !== 'function') {
    throw new Error('createMcpHttpBridge requires an MCP router');
  }
  if (typeof token !== 'string' || token.length < 16) {
    throw new Error('MCP HTTP bridge requires a non-trivial Bearer token');
  }
  const expectedToken = Buffer.from(token, 'utf8');
  let bound = null;

  const server = http.createServer(async (req, res) => {
    if (!isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32003, message: 'Forbidden Origin' } });
      return;
    }

    if (!tokenMatches(expectedToken, req.headers.authorization)) {
      sendJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }, {
        'www-authenticate': 'Bearer',
      });
      return;
    }

    const protocolHeader = req.headers['mcp-protocol-version'];
    if (protocolHeader !== undefined) {
      const value = Array.isArray(protocolHeader) ? protocolHeader[0] : protocolHeader;
      if (!SUPPORTED_PROTOCOL_VERSIONS.has(String(value).trim())) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `Unsupported MCP-Protocol-Version: ${value}` },
        });
        return;
      }
    }

    const pathname = (req.url ?? '/').split('?', 1)[0];
    if (pathname === PRE_TOOL_USE_PATH) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method Not Allowed' }, { allow: 'POST' });
        return;
      }
      const failClosed = reason => sendJson(res, 200, {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      });
      if (typeof onPreToolUse !== 'function') {
        failClosed('Windows PreToolUse hook evaluator is unavailable.');
        return;
      }
      let payload;
      try {
        payload = await readJsonBody(req, Math.min(maxBodyBytes, 1024 * 1024));
      } catch (error) {
        failClosed(`Invalid PreToolUse hook payload: ${error?.message || 'parse error'}`);
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        failClosed('Invalid PreToolUse hook payload: expected JSON object.');
        return;
      }
      try {
        const result = await onPreToolUse(payload);
        if (!result || typeof result !== 'object' || Array.isArray(result)) {
          failClosed('Windows PreToolUse hook returned an invalid response.');
          return;
        }
        const decision = result.hookSpecificOutput?.permissionDecision;
        if (decision !== undefined && !VALID_HOOK_DECISIONS.has(decision)) {
          failClosed('Windows PreToolUse hook returned an invalid permissionDecision.');
          return;
        }
        sendJson(res, 200, result);
      } catch (error) {
        failClosed(`Windows PreToolUse hook failed: ${error?.message || 'unknown error'}`);
      }
      return;
    }
    const match = ROUTE_RE.exec(pathname);
    if (!match) {
      sendJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32004, message: 'Unknown MCP endpoint' } });
      return;
    }
    const rawName = match[1];
    const serverName = isReservedWorkspaceServerName(rawName) ? WORKSPACE_SERVER_NAME : rawName;
    const owned = new Set(router.listOwnedServerNames());
    if (!owned.has(serverName)) {
      sendJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32004, message: `Unknown MCP server: ${rawName}` } });
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE', 'cache-control': 'no-store' });
      res.end();
      return;
    }

    let message;
    try {
      message = await readJsonBody(req, maxBodyBytes);
    } catch (error) {
      if (error.status === 499) return;
      sendJson(res, error.status ?? 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: error.rpcCode ?? -32600, message: error.message },
      });
      return;
    }

    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Expected a single JSON-RPC object' },
      });
      return;
    }

    if (!Object.hasOwn(message, 'id')) {
      try { await router.handleMcpMessage(serverName, message, { sessionId }); }
      catch { /* Notifications do not return JSON-RPC errors. */ }
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202, { 'cache-control': 'no-store' });
        res.end();
      }
      return;
    }

    // Signal cleanly to MCP 2026-07-28 clients probing `server/discover` to fall back to initialize + tools/list.
    if (message.method === 'server/discover') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Method not found' },
      });
      return;
    }

    // Enforce explicit local deny rules at dispatch (native interactive Claude still handles `ask`).
    if (localPermissions && message.method === 'tools/call') {
      try {
        const decision = await localPermissions(serverName, message.params?.name, message.params?.arguments ?? {});
        if (decision?.kind === 'deny') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: decision.reason },
          });
          return;
        }
      } catch (error) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: error?.message || 'Local permission check failed' },
        });
        return;
      }
    }

    const onAbort = () => {
      if (res.writableEnded) return;
      void router.handleMcpMessage(serverName, {
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: message.id, reason: 'HTTP client disconnected' },
      }, { sessionId }).catch(() => {});
    };
    res.once('close', onAbort);
    try {
      const reply = await router.handleMcpMessage(serverName, message, { sessionId });
      sendJson(res, 200, reply);
    } catch (error) {
      sendJson(res, 500, {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: error?.message || 'Internal MCP bridge error' },
      });
    } finally {
      res.removeListener('close', onAbort);
    }
  });

  return {
    token,
    address: () => bound,
    start() {
      if (bound) return Promise.resolve(bound);
      return new Promise((resolve, reject) => {
        const onError = err => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.removeListener('error', onError);
          const info = server.address();
          bound = { host: info.address, port: info.port };
          resolve(bound);
        });
      });
    },
    close() {
      if (!server.listening) {
        bound = null;
        return Promise.resolve();
      }
      return new Promise(resolve => {
        server.closeIdleConnections?.();
        server.close(() => {
          bound = null;
          resolve();
        });
        server.closeAllConnections?.();
      });
    },
    buildRemoteMcpConfig(remotePort, { servers, alwaysLoad = {}, includeWorkspace = true } = {}) {
      if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
        throw new Error('Invalid remote MCP tunnel port');
      }
      const names = servers ?? router.listOwnedServerNames();
      const mcpServers = {};
      for (const name of names) {
        if (!includeWorkspace && isReservedWorkspaceServerName(name)) continue;
        mcpServers[name] = {
          type: 'http',
          url: `http://127.0.0.1:${remotePort}/mcp/${encodeURIComponent(name)}`,
          headers: { Authorization: `Bearer ${token}` },
          ...(typeof alwaysLoad[name] === 'boolean' ? { alwaysLoad: alwaysLoad[name] } : {}),
        };
      }
      return { mcpServers };
    },
  };
}
