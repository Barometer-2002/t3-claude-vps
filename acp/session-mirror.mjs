import { existsSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { replaceFile, withOwnerLock } from '../src/core/atomic-file.mjs';
import { loadBridgeConfig } from '../src/core/config.mjs';
import { resolveProjectIdentity } from '../src/core/project.mjs';
import { remotePath, runSshInput, shellQuote } from '../src/core/ssh.mjs';

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DEFAULT_LIST_TTL_MS = 2_000;

function javaHash32(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return hash;
}

function canonicalCwd(cwd) {
  try { return realpathSync(cwd); }
  catch { return path.resolve(cwd); }
}

function projectKey(cwd) {
  let real = cwd;
  try { real = realpathSync.native(cwd); } catch {}
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function belongsTo(meta, cwd) {
  return typeof meta?.localCwd === 'string' && projectKey(meta.localCwd) === projectKey(cwd);
}

function assertProject(meta, cwd) {
  if (meta && !belongsTo(meta, cwd)) throw new Error('Session belongs to a different workspace.');
}

export function encodeWinProjectDir(cwd) {
  const normalized = canonicalCwd(cwd);
  const replaced = normalized.replace(/[^a-zA-Z0-9]/g, '-');
  if (replaced.length <= 200) return replaced;
  return `${replaced.slice(0, 200)}-${Math.abs(javaHash32(normalized)).toString(36)}`;
}

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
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
  const config = await loadBridgeConfig();
  return { config, projectInfo: cwd => resolveProjectIdentity(cwd, { stateDir: config.stateDir }) };
}

export async function defaultRunRemoteOp({ config }, op, payload) {
  const relay = config.remoteRelay ?? config.remoteRoot.replace(/\/+$/, '') + '/current/relay.mjs';
  const mirrorScript = relay.slice(0, relay.lastIndexOf('/') + 1) + 'acp-session-mirror.mjs';
  const root = config.remoteWorkspaceRoot ? ' ' + remotePath(config.remoteWorkspaceRoot) : '';
  const command = `exec ${remotePath(config.remoteNode)} ${remotePath(mirrorScript)} ${shellQuote(op)}${root}`;
  const result = await runSshInput(config, command, JSON.stringify(payload), { maxOutputBytes: 128 * 1024 * 1024 });
  if (result.code !== 0) throw new Error(`VPS session mirror ${op} failed (${result.category ?? 'unknown'})`);
  return JSON.parse(result.stdout);
}

export async function uploadForkIfNeeded(config, project, sessionId, {
  mirrorDir = resolveMirrorDir(), runRemoteOp = defaultRunRemoteOp,
} = {}) {
  if (process.env.CLAUDE_VPS_ACP_DISABLE_MIRROR === '1' || !isValidUuid(sessionId)) return;
  const mirror = createSessionMirror({ mirrorDir });
  const existing = await mirror.assertSessionProject(sessionId, project.cwd);
  const winKey = encodeWinProjectDir(project.cwd);
  if (existing?.remoteCwd) return;
  const file = path.join(mirrorDir, 'projects', winKey, sessionId + '.jsonl');
  let content;
  try { content = await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  await runRemoteOp({ config }, 'upload_fork', {
    workspaceInfo: { cwd: project.cwd, projectId: project.projectId, machineId: project.machineId },
    localCwd: project.cwd, sessionId, content, ifAbsent: true,
  });
}

export function resolveMirrorDir() {
  return process.env.CLAUDE_VPS_ACP_MIRROR_DIR
    ? path.resolve(process.env.CLAUDE_VPS_ACP_MIRROR_DIR)
    : path.join(process.env.USERPROFILE || os.homedir(), '.claude-vps', 'v2', 'state', 'acp', 'claude-config');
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
      if (parsed?.version === 1 && parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
        return parsed;
      }
      throw new Error('Unsupported ACP session mirror index.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return { version: 1, sessions: {} };
  }

  function updateIndex(update) {
    return withOwnerLock(indexPath + '.lock', async () => {
      const index = await readIndex();
      if (await update(index.sessions)) {
        const tmp = `${indexPath}.${randomUUID()}.tmp`;
        try {
          await writeFile(tmp, JSON.stringify(index, null, 2), 'utf8');
          await replaceFile(tmp, indexPath);
        } finally {
          await rm(tmp, { force: true }).catch(() => {});
        }
      }
    }, { timeoutMs: 15_000 });
  }

  function mirrorFile(winKey, sessionId) {
    return path.join(mirrorDir, 'projects', winKey, `${sessionId}.jsonl`);
  }

  async function assertSessionProject(sessionId, cwd) {
    if (!isValidUuid(sessionId)) return;
    const meta = (await readIndex()).sessions[sessionId];
    if (cwd) assertProject(meta, canonicalCwd(cwd));
    return meta;
  }

  async function filterSessionList(sessions, cwd) {
    const canonical = canonicalCwd(cwd);
    const index = await readIndex();
    return sessions.filter(session => {
      const meta = isValidUuid(session?.sessionId) ? index.sessions[session.sessionId] : undefined;
      if (meta) return belongsTo(meta, canonical);
      return typeof session?.cwd === 'string' && projectKey(canonicalCwd(session.cwd)) === projectKey(canonical);
    });
  }

  async function writeMirroredFile(localCwd, sessionId, rawContent, mtimeMs, { remoteCwd } = {}) {
    const winKey = encodeWinProjectDir(localCwd);
    const dir = path.join(mirrorDir, 'projects', winKey);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    const tmp = `${file}.${randomUUID()}.tmp`;
    const rewritten = rewriteJsonlRemoteToLocal(rawContent, { remoteCwd, localCwd });
    try {
      await writeFile(tmp, rewritten, 'utf8');
      await replaceFile(tmp, file);
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
    if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
      const sec = mtimeMs / 1000;
      await utimes(file, sec, sec).catch(() => {});
    }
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
    listCache.delete(projectKey(canonicalCwd(cwd)));
  }

  async function syncSessionList(cwd) {
    await ensureDirs();
    if (!cwd || typeof cwd !== 'string') return { skipped: true };
    const bridge = await getBridge();
    if (!bridge) return { skipped: true };

    const wsInfo = await buildWorkspaceInfo(bridge, cwd);
    const cacheKey = projectKey(wsInfo.cwd);
    const cachedAt = listCache.get(cacheKey);
    if (cachedAt && Date.now() - cachedAt < listTtlMs) {
      return { cached: true, cwd: wsInfo.cwd };
    }

    const index = await readIndex();
    const winKey = encodeWinProjectDir(wsInfo.cwd);
    const known = {};
    for (const [sid, meta] of Object.entries(index.sessions)) {
      if (isValidUuid(sid) && belongsTo(meta, wsInfo.cwd) && meta.remoteCwd) {
        known[sid] = { mtimeMs: meta.mtimeMs, size: meta.size, hasHead: meta.hasHead === true && existsSync(mirrorFile(winKey, sid)) };
      }
    }

    const res = await runRemoteOp(bridge, 'list', { workspaceInfo: wsInfo, known });
    const remoteCwd = res.remoteCwd;
    const activeIds = new Set();

    await updateIndex(async sessions => {
      let changed = false;
      for (const item of res.sessions ?? []) {
        if (!isValidUuid(item?.id)) continue;
        activeIds.add(item.id);
        if (typeof item.content !== 'string') continue;
        const current = sessions[item.id];
        if (current && !belongsTo(current, wsInfo.cwd)) continue;
        // A fetch, retitle or other list may have updated this entry during the remote call.
        if (!isDeepStrictEqual(current, index.sessions[item.id])) continue;
        await writeMirroredFile(wsInfo.cwd, item.id, item.content, item.mtimeMs, { remoteCwd });
        sessions[item.id] = {
          localCwd: wsInfo.cwd, winKey, remoteCwd, mtimeMs: item.mtimeMs,
          size: item.size, full: item.full === true, hasHead: true,
        };
        changed = true;
      }
      for (const sid of Object.keys(known)) {
        if (activeIds.has(sid) || !isDeepStrictEqual(sessions[sid], index.sessions[sid])) continue;
        await unlink(mirrorFile(winKey, sid)).catch(error => { if (error.code !== 'ENOENT') throw error; });
        delete sessions[sid];
        changed = true;
      }
      return changed;
    });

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
    const prev = index.sessions[sessionId];
    assertProject(prev, wsInfo.cwd);
    const localExists = existsSync(mirrorFile(winKey, sessionId));

    const req = {
      workspaceInfo: wsInfo,
      sessionId,
      ...(prev?.remoteCwd && prev.full === true && localExists ? { mtimeMs: prev.mtimeMs, size: prev.size } : {}),
    };
    const res = await runRemoteOp(bridge, 'fetch', req);
    if (!res?.ok) {
      return res ?? { ok: false, notFound: true };
    }
    if (res.unchanged && prev?.full === true && localExists) {
      return { ok: true, id: sessionId, unchanged: true, localCwd: wsInfo.cwd };
    }
    if (typeof res.content === 'string') {
      await updateIndex(async sessions => {
        const current = sessions[sessionId];
        assertProject(current, wsInfo.cwd);
        if (!isDeepStrictEqual(current, prev) && current?.full && current.mtimeMs >= res.mtimeMs) return false;
        await writeMirroredFile(wsInfo.cwd, sessionId, res.content, res.mtimeMs, { remoteCwd: res.remoteCwd });
        sessions[sessionId] = {
          localCwd: wsInfo.cwd, winKey, remoteCwd: res.remoteCwd, mtimeMs: res.mtimeMs,
          size: res.size, full: true, hasHead: true,
        };
        return true;
      });
      invalidateCacheForCwd(wsInfo.cwd);
    }
    return { ok: true, id: sessionId, synced: true, localCwd: wsInfo.cwd };
  }

  async function registerSessionLocal(sessionId, cwd) {
    if (!isValidUuid(sessionId) || !cwd) return;
    const resolved = canonicalCwd(cwd);
    await updateIndex(sessions => {
      const existing = sessions[sessionId];
      assertProject(existing, resolved);
      if (existing) return false;
      sessions[sessionId] = {
        localCwd: resolved,
        winKey: encodeWinProjectDir(resolved),
        remoteCwd: null,
        mtimeMs: Date.now(),
        size: 0,
        full: true,
        hasHead: true,
      };
      return true;
    });
    invalidateCacheForCwd(resolved);
  }

  async function deleteRemoteSession(sessionId, cwd) {
    if (!isValidUuid(sessionId)) return { skipped: true };
    const bridge = await getBridge();
    const existing = await assertSessionProject(sessionId, cwd);
    const resolvedCwd = cwd ? canonicalCwd(cwd) : existing?.localCwd;
    const result = bridge && resolvedCwd
      ? await runRemoteOp(bridge, 'delete', { workspaceInfo: await buildWorkspaceInfo(bridge, resolvedCwd), sessionId })
      : { skipped: true };
    if (resolvedCwd) await updateIndex(async sessions => {
      const current = sessions[sessionId];
      assertProject(current, resolvedCwd);
      if (!current) return false;
      await unlink(mirrorFile(encodeWinProjectDir(resolvedCwd), sessionId)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      delete sessions[sessionId];
      return true;
    });
    invalidateCacheForCwd(resolvedCwd);
    return result;
  }

  async function retitleRemoteSession(sessionId, title, cwd) {
    if (!isValidUuid(sessionId) || typeof title !== 'string' || !title.trim()) return { skipped: true };
    const bridge = await getBridge();
    const existing = await assertSessionProject(sessionId, cwd);
    const resolvedCwd = cwd ? canonicalCwd(cwd) : existing?.localCwd;
    invalidateCacheForCwd(resolvedCwd);
    if (!bridge || !resolvedCwd) return { skipped: true };
    const wsInfo = await buildWorkspaceInfo(bridge, resolvedCwd);
    const res = await runRemoteOp(bridge, 'retitle', { workspaceInfo: wsInfo, sessionId, title: title.trim() });
    if (res?.ok) await updateIndex(sessions => {
      const current = sessions[sessionId];
      assertProject(current, wsInfo.cwd);
      if (!current?.remoteCwd) return false;
      current.full = false;
      current.hasHead = false;
      return true;
    });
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
    assertSessionProject,
    filterSessionList,
    registerSessionLocal,
    deleteRemoteSession,
    retitleRemoteSession,
    resetMirror,
    readIndex,
    invalidateCacheForCwd,
  };
}
