import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DEFAULT_LIST_TTL_MS = 2_000;
const SSH_TIMEOUT_MS = 20_000;
const here = path.dirname(fileURLToPath(import.meta.url));

function javaHash32(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return hash;
}

export function encodeWinProjectDir(cwd) {
  let normalized;
  try {
    normalized = realpathSync(cwd);
  } catch {
    normalized = path.resolve(cwd);
  }
  const replaced = normalized.replace(/[^a-zA-Z0-9]/g, '-');
  if (replaced.length <= 200) return replaced;
  return `${replaced.slice(0, 200)}-${Math.abs(javaHash32(normalized)).toString(36)}`;
}

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'"'"'`)}'`;
}

export function rewriteJsonlRemoteToLocal(content, { remoteCwd, localCwd }) {
  const lines = [];
  for (const raw of String(content ?? '').split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') {
        if (typeof obj.cwd === 'string' && (!remoteCwd || obj.cwd === remoteCwd)) {
          obj.cwd = localCwd;
        }
        if (typeof obj.relocatedCwd === 'string' && (!remoteCwd || obj.relocatedCwd === remoteCwd)) {
          obj.relocatedCwd = localCwd;
        }
        lines.push(JSON.stringify(obj));
        continue;
      }
    } catch {}
    lines.push(trimmed);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

export async function defaultLoadBridgeContext() {
  if (process.env.CLAUDE_VPS_ACP_DISABLE_MIRROR === '1') return null;
  const pluginRoot = process.env.CLAUDE_VPS_PLUGIN_DIR
    ? path.resolve(process.env.CLAUDE_VPS_PLUGIN_DIR)
    : path.join(os.homedir(), '.codexhost', 'plugins', 'claude-vps');
  const manifestPath = path.join(pluginRoot, 'manifest.json');
  let manifest;
  try {
    manifest = JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (manifest.id !== 'claude-vps' || manifest.adapterApiVersion !== 1) return null;
  const runtimeDir = path.join(pluginRoot, 'runtime');
  const [cfgMod, routesMod, wsMod, muxMod] = await Promise.all([
    import(pathToFileURL(path.join(runtimeDir, 'bridge-config.mjs')).href),
    import(pathToFileURL(path.join(runtimeDir, 'ssh-routes.mjs')).href),
    import(pathToFileURL(path.join(runtimeDir, 'workspace-runtime.mjs')).href),
    import(pathToFileURL(path.join(runtimeDir, 'ssh-mux.mjs')).href).catch(() => null),
  ]);
  let config;
  try {
    config = cfgMod.getBridgeConfig();
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  return {
    config,
    SshRoutes: routesMod.SshRoutes,
    classifySshFailure: routesMod.classifySshFailure,
    projectInfo: wsMod.projectInfo,
    trySpawnViaMux: muxMod?.trySpawnViaMux ?? null,
  };
}

const READ_ONLY_MIRROR_OPS = new Set(['list', 'fetch']);

export async function defaultRunRemoteOp(bridge, op, payload) {
  const { config, SshRoutes, classifySshFailure, trySpawnViaMux } = bridge;
  const routes = new SshRoutes(config);
  const remoteNode = config.remoteNodeExecutable || 'node';
  const mirrorScript = `${config.remoteRoot}/acp-session-mirror.mjs`;
  const remoteCmd = `${shellQuote(remoteNode)} ${shellQuote(mirrorScript)} ${shellQuote(op)}`;
  const body = JSON.stringify(payload);
  const readOnly = READ_ONLY_MIRROR_OPS.has(op);

  const runOnChild = child => new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let dispatched = false;
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(Object.assign(new Error(`SSH mirror ${op} timed out${dispatched ? '; remote outcome is unknown and was not replayed' : ''}`), {
        code: dispatched ? 'OUTCOME_UNKNOWN' : 'HANDSHAKE_TIMEOUT',
        notDispatched: !dispatched,
      }));
    }, SSH_TIMEOUT_MS);

    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', err => {
      clearTimeout(timer);
      reject(Object.assign(err, { notDispatched: !child.pid }));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        const sshFailure = typeof classifySshFailure === 'function' ? classifySshFailure(stderr) : null;
        reject(Object.assign(new Error(stderr.trim() || `Remote mirror ${op} failed with exit code ${code}`), {
          sshFailure,
          notDispatched: !dispatched,
        }));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (err) {
        reject(Object.assign(new Error(`Invalid JSON from remote mirror ${op}: ${err.message}`), {
          notDispatched: false,
        }));
      }
    });
    dispatched = true;
    child.stdin.on('error', () => {});
    child.stdin.end(body, 'utf8');
  });

  if (typeof trySpawnViaMux === 'function') {
    // trySpawnViaMux returns null ONLY when confirmed not dispatched;
    // uncertain open errors propagate so mutating ops are never silently replayed.
    const muxChild = await trySpawnViaMux(config, remoteCmd, { stdinClosed: false, timeoutMs: SSH_TIMEOUT_MS });
    if (muxChild) {
      return runOnChild(muxChild);
    }
  }

  return routes.firstAvailable(route => {
    const sshArgs = route.args(remoteCmd, { connectTimeout: 12, keepAlive: false });
    const child = spawn(config.sshExecutable, sshArgs, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return runOnChild(child);
  }, err => readOnly || err?.notDispatched === true || err?.code === 'ROUTE_HELPER_UNAVAILABLE');
}

export function resolveMirrorDir() {
  return process.env.CLAUDE_VPS_ACP_MIRROR_DIR
    ? path.resolve(process.env.CLAUDE_VPS_ACP_MIRROR_DIR)
    : path.join(here, 'claude-config');
}

export function createSessionMirror({
  mirrorDir = resolveMirrorDir(),
  loadBridgeContext = defaultLoadBridgeContext,
  runRemoteOp = defaultRunRemoteOp,
  listTtlMs = DEFAULT_LIST_TTL_MS,
} = {}) {
  const indexPath = path.join(mirrorDir, '.mirror-index.json');
  const listCache = new Map();
  let bridgePromise = null;
  let indexWriteChain = Promise.resolve();

  async function getBridge() {
    if (!bridgePromise) {
      bridgePromise = loadBridgeContext().catch(err => {
        bridgePromise = null;
        throw err;
      });
    }
    return bridgePromise;
  }

  async function ensureDirs() {
    await mkdir(path.join(mirrorDir, 'projects'), { recursive: true });
  }

  async function readIndex() {
    try {
      const parsed = JSON.parse(await readFile(indexPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
        return parsed;
      }
    } catch {}
    return { version: 1, sessions: {} };
  }

  async function writeIndex(nextIndex) {
    const write = async () => {
      await ensureDirs();
      const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(nextIndex, null, 2), 'utf8');
      await rename(tmp, indexPath);
    };
    const next = indexWriteChain.catch(() => {}).then(write);
    indexWriteChain = next;
    await next;
  }

  async function writeMirroredFile(localCwd, sessionId, rawContent, mtimeMs, { remoteCwd } = {}) {
    const winKey = encodeWinProjectDir(localCwd);
    const dir = path.join(mirrorDir, 'projects', winKey);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    const rewritten = rewriteJsonlRemoteToLocal(rawContent, { remoteCwd, localCwd });
    await writeFile(tmp, rewritten, 'utf8');
    await rename(tmp, file);
    if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
      const sec = mtimeMs / 1000;
      await utimes(file, sec, sec).catch(() => {});
    }
    return { winKey, file };
  }

  async function buildWorkspaceInfo(bridge, cwd) {
    const info = await bridge.projectInfo(cwd);
    return {
      cwd: info.cwd,
      projectId: info.projectId,
      machineId: info.machineId,
      machine: info.machine,
    };
  }

  function invalidateCacheForCwd(cwd) {
    if (!cwd) {
      listCache.clear();
      return;
    }
    const key = path.resolve(cwd).toLowerCase();
    listCache.delete(key);
  }

  async function syncSessionList(cwd) {
    await ensureDirs();
    if (!cwd || typeof cwd !== 'string') return { skipped: true };
    const bridge = await getBridge();
    if (!bridge) return { skipped: true };

    const wsInfo = await buildWorkspaceInfo(bridge, cwd);
    const cacheKey = wsInfo.cwd.toLowerCase();
    const cachedAt = listCache.get(cacheKey);
    if (cachedAt && Date.now() - cachedAt < listTtlMs) {
      return { cached: true, cwd: wsInfo.cwd };
    }

    const index = await readIndex();
    const winKey = encodeWinProjectDir(wsInfo.cwd);
    const known = {};
    for (const [sid, meta] of Object.entries(index.sessions)) {
      if (meta && meta.winKey === winKey) {
        known[sid] = { mtimeMs: meta.mtimeMs, size: meta.size, hasHead: meta.hasHead === true };
      }
    }

    const res = await runRemoteOp(bridge, 'list', { workspaceInfo: wsInfo, known });
    const remoteCwd = res.remoteCwd;
    const activeIds = new Set();

    for (const item of res.sessions ?? []) {
      if (!isValidUuid(item?.id)) continue;
      activeIds.add(item.id);
      if (item.unchanged && index.sessions[item.id]) {
        continue;
      }
      if (typeof item.content === 'string') {
        await writeMirroredFile(wsInfo.cwd, item.id, item.content, item.mtimeMs, { remoteCwd });
        index.sessions[item.id] = {
          localCwd: wsInfo.cwd,
          winKey,
          remoteCwd,
          mtimeMs: item.mtimeMs,
          size: item.size,
          full: item.full === true,
          hasHead: true,
        };
      }
    }

    // Prune sessions previously synced from VPS for this workspace that no longer exist on VPS.
    // Preserve unsynced local-only forks (remoteCwd === null) until their first resume uploads them.
    for (const [sid, meta] of Object.entries(index.sessions)) {
      if (meta && meta.winKey === winKey && meta.remoteCwd && !activeIds.has(sid)) {
        delete index.sessions[sid];
        await unlink(path.join(mirrorDir, 'projects', winKey, `${sid}.jsonl`)).catch(() => {});
      }
    }

    await writeIndex(index);
    listCache.set(cacheKey, Date.now());
    return { ok: true, cwd: wsInfo.cwd, count: activeIds.size };
  }

  async function ensureFullSession(sessionId, cwd) {
    await ensureDirs();
    if (!isValidUuid(sessionId)) return { skipped: true };
    const bridge = await getBridge();
    if (!bridge) return { skipped: true };

    const index = await readIndex();
    const resolvedCwd = cwd || index.sessions[sessionId]?.localCwd;
    if (!resolvedCwd) return { skipped: true };

    const wsInfo = await buildWorkspaceInfo(bridge, resolvedCwd);
    const winKey = encodeWinProjectDir(wsInfo.cwd);
    const localFile = path.join(mirrorDir, 'projects', winKey, `${sessionId}.jsonl`);
    const prev = index.sessions[sessionId];
    const localExists = existsSync(localFile);

    const req = {
      workspaceInfo: wsInfo,
      sessionId,
      ...(prev && prev.full === true && localExists ? { mtimeMs: prev.mtimeMs, size: prev.size } : {}),
    };
    const res = await runRemoteOp(bridge, 'fetch', req);
    if (!res?.ok) {
      return res ?? { ok: false, notFound: true };
    }
    if (res.unchanged && prev?.full === true && localExists) {
      return { ok: true, id: sessionId, unchanged: true, localCwd: wsInfo.cwd };
    }
    if (typeof res.content === 'string') {
      await writeMirroredFile(wsInfo.cwd, sessionId, res.content, res.mtimeMs, { remoteCwd: res.remoteCwd });
      index.sessions[sessionId] = {
        localCwd: wsInfo.cwd,
        winKey,
        remoteCwd: res.remoteCwd,
        mtimeMs: res.mtimeMs,
        size: res.size,
        full: true,
        hasHead: true,
      };
      await writeIndex(index);
      invalidateCacheForCwd(wsInfo.cwd);
    }
    return { ok: true, id: sessionId, synced: true, localCwd: wsInfo.cwd };
  }

  async function registerSessionLocal(sessionId, cwd) {
    if (!isValidUuid(sessionId) || !cwd) return;
    await ensureDirs();
    const index = await readIndex();
    const resolved = (() => {
      try { return realpathSync(cwd); } catch { return path.resolve(cwd); }
    })();
    const winKey = encodeWinProjectDir(resolved);
    const existing = index.sessions[sessionId];
    if (!existing) {
      index.sessions[sessionId] = {
        localCwd: resolved,
        winKey,
        remoteCwd: null,
        mtimeMs: Date.now(),
        size: 0,
        full: true,
        hasHead: true,
      };
      await writeIndex(index);
    }
    invalidateCacheForCwd(resolved);
  }

  async function deleteRemoteSession(sessionId, cwd) {
    if (!isValidUuid(sessionId)) return { skipped: true };
    const bridge = await getBridge();
    const index = await readIndex();
    const resolvedCwd = cwd || index.sessions[sessionId]?.localCwd;
    if (index.sessions[sessionId]) {
      const { winKey } = index.sessions[sessionId];
      delete index.sessions[sessionId];
      await writeIndex(index);
      if (winKey) {
        await unlink(path.join(mirrorDir, 'projects', winKey, `${sessionId}.jsonl`)).catch(() => {});
      }
    }
    invalidateCacheForCwd(resolvedCwd);
    if (!bridge || !resolvedCwd) return { skipped: true };
    const wsInfo = await buildWorkspaceInfo(bridge, resolvedCwd);
    return runRemoteOp(bridge, 'delete', { workspaceInfo: wsInfo, sessionId });
  }

  async function retitleRemoteSession(sessionId, title, cwd) {
    if (!isValidUuid(sessionId) || typeof title !== 'string' || !title.trim()) return { skipped: true };
    const bridge = await getBridge();
    const index = await readIndex();
    const resolvedCwd = cwd || index.sessions[sessionId]?.localCwd;
    invalidateCacheForCwd(resolvedCwd);
    if (!bridge || !resolvedCwd) return { skipped: true };
    const wsInfo = await buildWorkspaceInfo(bridge, resolvedCwd);
    const res = await runRemoteOp(bridge, 'retitle', { workspaceInfo: wsInfo, sessionId, title: title.trim() });
    if (res?.ok && index.sessions[sessionId]) {
      index.sessions[sessionId].mtimeMs = res.mtimeMs;
      index.sessions[sessionId].size = res.size;
      await writeIndex(index);
      const localFile = path.join(mirrorDir, 'projects', encodeWinProjectDir(wsInfo.cwd), `${sessionId}.jsonl`);
      await utimes(localFile, res.mtimeMs / 1000, res.mtimeMs / 1000).catch(() => {});
    }
    return res;
  }

  async function resetMirror() {
    listCache.clear();
    await rm(mirrorDir, { recursive: true, force: true });
    await ensureDirs();
  }

  return {
    mirrorDir,
    ensureDirs,
    syncSessionList,
    ensureFullSession,
    registerSessionLocal,
    deleteRemoteSession,
    retitleRemoteSession,
    resetMirror,
    readIndex,
    invalidateCacheForCwd,
  };
}
