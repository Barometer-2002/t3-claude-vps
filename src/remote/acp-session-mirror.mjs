import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { defaultWorkspaceRoot, prepareProjectDir, publishFile } from './relay.mjs';

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const META_SLICE_BYTES = 64 * 1024;
const FULL_THRESHOLD_BYTES = META_SLICE_BYTES * 2;
const MAX_FIRST_LINE_BYTES = 512 * 1024;
const MAX_FULL_SESSION_BYTES = 64 * 1024 * 1024;

function javaHash32(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return hash;
}

export function encodeProjectDir(dirPath) {
  const resolved = path.resolve(dirPath);
  const replaced = resolved.replace(/[^a-zA-Z0-9]/g, '-');
  if (replaced.length <= 200) return replaced;
  return `${replaced.slice(0, 200)}-${Math.abs(javaHash32(resolved)).toString(36)}`;
}

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function getProjectsRoot(configDir = process.env.CLAUDE_CONFIG_DIR) {
  return path.join(configDir || path.join(os.homedir(), '.claude'), 'projects');
}

function normalizeWinPath(value) {
  return typeof value === 'string' ? value.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : '';
}

function parseJsonLines(text) {
  const records = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') records.push(obj);
    } catch {
      // Ignore partial boundary lines when slicing fixed byte ranges.
    }
  }
  return records;
}

function completeHeadText(buf) {
  const str = buf.toString('utf8');
  const lastNl = str.lastIndexOf('\n');
  if (lastNl < 0) return '';
  const validLines = [];
  for (const raw of str.slice(0, lastNl).split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      JSON.parse(trimmed);
      validLines.push(trimmed);
    } catch {}
  }
  return validLines.length ? `${validLines.join('\n')}\n` : '';
}

function completeTailText(buf) {
  const str = buf.toString('utf8');
  const firstNl = str.indexOf('\n');
  const body = firstNl >= 0 ? str.slice(firstNl + 1) : str;
  const validLines = [];
  for (const raw of body.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      JSON.parse(trimmed);
      validLines.push(trimmed);
    } catch {}
  }
  return validLines.length ? `${validLines.join('\n')}\n` : '';
}

async function openRegularNoFollow(filePath) {
  let fh;
  try {
    fh = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ELOOP') return null;
    throw err;
  }
  const st = await fh.stat();
  if (!st.isFile()) {
    await fh.close();
    return null;
  }
  return { fh, stat: st };
}

function recordsBelongToWorkspace(records, allowedCwds) {
  let sawCwd = false;
  for (const rec of records) {
    const cwd = typeof rec.cwd === 'string' ? rec.cwd : (typeof rec.relocatedCwd === 'string' ? rec.relocatedCwd : null);
    if (!cwd) continue;
    sawCwd = true;
    if (!allowedCwds.has(cwd)) return false;
  }
  return sawCwd;
}

async function readFileStreamOwnership(fh, sessionId, allowedCwds) {
  const stream = fh.createReadStream();
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let matched = false;
  try {
    for await (const line of rl) {
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (!rec || typeof rec !== 'object') continue;
      if (rec.sessionId && rec.sessionId !== sessionId) return false;
      const cwd = typeof rec.cwd === 'string' ? rec.cwd : (typeof rec.relocatedCwd === 'string' ? rec.relocatedCwd : null);
      if (cwd) {
        if (!allowedCwds.has(cwd)) return false;
        matched = true;
        break;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return matched;
}

async function resolveWorkspaceContext(workspaceInfo, { root = process.env.CLAUDE_VPS_WORKSPACE_ROOT ?? defaultWorkspaceRoot(), configDir } = {}) {
  const { cwd, machineId, projectId } = workspaceInfo ?? {};
  if (typeof cwd !== 'string' || !cwd || /[\0\r\n]/.test(cwd) || typeof machineId !== 'string' || !machineId
      || projectId !== createHash('sha256').update(machineId + '\n' + cwd.replace(/[\\/]+$/, '').toLowerCase()).digest('hex')) {
    throw new Error('A verified Windows project identity is required');
  }
  const directory = await prepareProjectDir(root, { localCwd: cwd, machineId, projectId });
  const expectedCwd = await realpath(directory);
  const allowedCwds = new Set([expectedCwd, directory]);
  const projectsRoot = getProjectsRoot(configDir);
  const candidateDirNames = [...new Set([encodeProjectDir(expectedCwd), encodeProjectDir(directory)])];
  return { directory, expectedCwd, allowedCwds, projectsRoot, candidateDirNames };
}

async function findOwnedSessionFile(ctx, sessionId) {
  if (!isValidUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`);
  }
  // Fast path: check canonical project directories derived from the workspace mapping first.
  const seenDirs = new Set();
  const tryDir = async dirPath => {
    const filePath = path.join(dirPath, `${sessionId}.jsonl`);
    const opened = await openRegularNoFollow(filePath);
    if (!opened) return null;
    try {
      const owned = await readFileStreamOwnership(opened.fh, sessionId, ctx.allowedCwds);
      if (!owned) return 'DISQUALIFIED';
      return { filePath, stat: opened.stat };
    } finally {
      await opened.fh.close();
    }
  };

  let matched = null;
  for (const name of ctx.candidateDirNames) {
    seenDirs.add(name);
    const res = await tryDir(path.join(ctx.projectsRoot, name));
    if (res === 'DISQUALIFIED') return null;
    if (res) matched = res;
  }

  // Fallback scan mirrors verifyAcpResume in case Claude Code encoded a variant directory name.
  if (!matched) {
    const entries = await readdir(ctx.projectsRoot, { withFileTypes: true }).catch(err => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || seenDirs.has(entry.name)) continue;
      const res = await tryDir(path.join(ctx.projectsRoot, entry.name));
      if (res === 'DISQUALIFIED') return null;
      if (res) {
        if (matched) return null;
        matched = res;
      }
    }
  }
  return matched;
}

async function readHeadAndTailSnippet(fh, size) {
  const headSize = Math.min(size, META_SLICE_BYTES);
  const headBuf = Buffer.alloc(headSize);
  const { bytesRead: headRead } = await fh.read(headBuf, 0, headSize, 0);
  const actualHead = headBuf.subarray(0, headRead);

  if (size <= FULL_THRESHOLD_BYTES) {
    if (size === headRead) {
      return { full: true, content: actualHead.toString('utf8') };
    }
    const restSize = size - headRead;
    const restBuf = Buffer.alloc(restSize);
    const { bytesRead: restRead } = await fh.read(restBuf, 0, restSize, headRead);
    return {
      full: true,
      content: Buffer.concat([actualHead, restBuf.subarray(0, restRead)]).toString('utf8'),
    };
  }

  let headText = completeHeadText(actualHead);
  if (!headText) {
    // Handle a long initial JSONL record gracefully up to MAX_FIRST_LINE_BYTES.
    const probeSize = Math.min(size, MAX_FIRST_LINE_BYTES);
    const probeBuf = Buffer.alloc(probeSize);
    const { bytesRead } = await fh.read(probeBuf, 0, probeSize, 0);
    headText = completeHeadText(probeBuf.subarray(0, bytesRead));
  }

  const tailOffset = Math.max(0, size - META_SLICE_BYTES);
  const tailSize = size - tailOffset;
  const tailBuf = Buffer.alloc(tailSize);
  const { bytesRead: tailRead } = await fh.read(tailBuf, 0, tailSize, tailOffset);
  const tailText = completeTailText(tailBuf.subarray(0, tailRead));
  return { full: false, content: `${headText}${tailText}` };
}

export async function opList(input, opts = {}) {
  const ctx = await resolveWorkspaceContext(input.workspaceInfo, opts);
  const known = input.known && typeof input.known === 'object' ? input.known : {};
  const primaryProjectDir = path.join(ctx.projectsRoot, ctx.candidateDirNames[0]);
  const sessions = [];
  const seenIds = new Set();

  for (const dirName of ctx.candidateDirNames) {
    const dirPath = path.join(ctx.projectsRoot, dirName);
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(err => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const sessionId = entry.name.slice(0, -6);
      if (!isValidUuid(sessionId) || seenIds.has(sessionId)) continue;
      seenIds.add(sessionId);

      const filePath = path.join(dirPath, entry.name);
      const st = await lstat(filePath).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink() || st.size === 0) continue;

      const prev = known[sessionId];
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs && prev.hasHead === true) {
        sessions.push({ id: sessionId, mtimeMs: st.mtimeMs, size: st.size, unchanged: true });
        continue;
      }

      const opened = await openRegularNoFollow(filePath);
      if (!opened) continue;
      try {
        const snippet = await readHeadAndTailSnippet(opened.fh, opened.stat.size);
        const records = parseJsonLines(snippet.content);
        if (!recordsBelongToWorkspace(records, ctx.allowedCwds)) continue;
        sessions.push({
          id: sessionId,
          mtimeMs: opened.stat.mtimeMs,
          size: opened.stat.size,
          full: snippet.full,
          content: snippet.content,
        });
      } finally {
        await opened.fh.close();
      }
    }
  }

  return {
    ok: true,
    remoteCwd: ctx.expectedCwd,
    remoteProjectDir: primaryProjectDir,
    sessions,
  };
}

export async function opFetch(input, opts = {}) {
  const ctx = await resolveWorkspaceContext(input.workspaceInfo, opts);
  const found = await findOwnedSessionFile(ctx, input.sessionId);
  if (!found) {
    return { ok: false, notFound: true, id: input.sessionId, remoteCwd: ctx.expectedCwd };
  }
  const { filePath, stat: st } = found;
  if (input.size === st.size && input.mtimeMs === st.mtimeMs) {
    return {
      ok: true,
      id: input.sessionId,
      remoteCwd: ctx.expectedCwd,
      mtimeMs: st.mtimeMs,
      size: st.size,
      unchanged: true,
    };
  }
  if (st.size > MAX_FULL_SESSION_BYTES) {
    throw new Error(`Session transcript exceeds ${MAX_FULL_SESSION_BYTES} bytes`);
  }
  const opened = await openRegularNoFollow(filePath);
  if (!opened) {
    return { ok: false, notFound: true, id: input.sessionId, remoteCwd: ctx.expectedCwd };
  }
  try {
    const content = await opened.fh.readFile('utf8');
    return {
      ok: true,
      id: input.sessionId,
      remoteCwd: ctx.expectedCwd,
      mtimeMs: opened.stat.mtimeMs,
      size: opened.stat.size,
      content,
    };
  } finally {
    await opened.fh.close();
  }
}

export function rewriteForkContentForRemote(content, { sessionId, localCwd, remoteCwd }) {
  const targetWin = normalizeWinPath(localCwd);
  const outLines = [];
  let sawMatchingRecord = false;
  for (const raw of String(content ?? '').split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      throw new Error('Fork transcript contains invalid JSONL');
    }
    if (!obj || typeof obj !== 'object') {
      throw new Error('Fork transcript contains non-object record');
    }
    if (obj.sessionId !== undefined && obj.sessionId !== sessionId) {
      throw new Error('Fork transcript sessionId mismatch');
    }
    if (typeof obj.cwd === 'string') {
      if (targetWin && normalizeWinPath(obj.cwd) === targetWin) {
        obj.cwd = remoteCwd;
      } else if (obj.cwd !== remoteCwd) {
        throw new Error('Fork transcript contains unexpected cwd');
      }
      sawMatchingRecord = true;
    }
    if (typeof obj.relocatedCwd === 'string') {
      if (targetWin && normalizeWinPath(obj.relocatedCwd) === targetWin) {
        obj.relocatedCwd = remoteCwd;
      } else if (obj.relocatedCwd !== remoteCwd) {
        throw new Error('Fork transcript contains unexpected relocatedCwd');
      }
    }
    outLines.push(JSON.stringify(obj));
  }
  if (!sawMatchingRecord) {
    throw new Error('Fork transcript lacks workspace cwd metadata');
  }
  return `${outLines.join('\n')}\n`;
}

export async function opUploadFork(input, opts = {}) {
  const { sessionId, localCwd, content } = input;
  if (!isValidUuid(sessionId)) throw new Error(`Invalid sessionId: ${sessionId}`);
  const ctx = await resolveWorkspaceContext(input.workspaceInfo, opts);
  const rewritten = rewriteForkContentForRemote(content, {
    sessionId,
    localCwd: localCwd || input.workspaceInfo?.cwd,
    remoteCwd: ctx.expectedCwd,
  });
  if (input.ifAbsent && await findOwnedSessionFile(ctx, sessionId)) return { ok: true, id: sessionId, alreadyExists: true };
  const targetDir = path.join(ctx.projectsRoot, ctx.candidateDirNames[0]);
  await mkdir(targetDir, { recursive: true });
  if (!(await lstat(targetDir)).isDirectory()) throw new Error('Session project path must be a directory');
  const targetFile = path.join(targetDir, `${sessionId}.jsonl`);
  try {
    await publishFile(targetFile, rewritten);
    const st = await lstat(targetFile);
    return {
      ok: true,
      id: sessionId,
      remoteCwd: ctx.expectedCwd,
      mtimeMs: st.mtimeMs,
      size: st.size,
      created: true,
    };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const opened = await openRegularNoFollow(targetFile);
    if (!opened) throw err;
    try {
      if (input.ifAbsent) {
        if (await readFileStreamOwnership(opened.fh, sessionId, ctx.allowedCwds)) {
          return { ok: true, id: sessionId, alreadyExists: true };
        }
        throw new Error(`Refusing to overwrite existing session ${sessionId} on VPS`);
      }
      const existing = await opened.fh.readFile('utf8');
      const sameHash = createHash('sha256').update(existing).digest('hex')
        === createHash('sha256').update(rewritten).digest('hex');
      if (!sameHash) {
        throw new Error(`Refusing to overwrite existing session ${sessionId} on VPS`);
      }
      return {
        ok: true,
        id: sessionId,
        remoteCwd: ctx.expectedCwd,
        mtimeMs: opened.stat.mtimeMs,
        size: opened.stat.size,
        alreadyExists: true,
      };
    } finally {
      await opened.fh.close();
    }
  }
}

export async function opDelete(input, opts = {}) {
  const ctx = await resolveWorkspaceContext(input.workspaceInfo, opts);
  const found = await findOwnedSessionFile(ctx, input.sessionId);
  if (!found) {
    return { ok: true, id: input.sessionId, deleted: false };
  }
  await unlink(found.filePath);
  return { ok: true, id: input.sessionId, deleted: true };
}

export async function opRetitle(input, opts = {}) {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) throw new Error('Title must be non-empty');
  const ctx = await resolveWorkspaceContext(input.workspaceInfo, opts);
  const found = await findOwnedSessionFile(ctx, input.sessionId);
  if (!found) {
    return { ok: false, notFound: true, id: input.sessionId };
  }
  const entry = `${JSON.stringify({
    type: 'custom-title',
    customTitle: title,
    sessionId: input.sessionId,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
  })}\n`;
  const appendFlags = fsConstants.O_WRONLY | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW || 0);
  const fh = await open(found.filePath, appendFlags);
  try {
    const preStat = await fh.stat();
    if (!preStat.isFile()) {
      throw new Error('Session transcript must be a regular file');
    }
    await fh.writeFile(entry, 'utf8');
    const st = await fh.stat();
    return { ok: true, id: input.sessionId, mtimeMs: st.mtimeMs, size: st.size };
  } finally {
    await fh.close();
  }
}

export async function handleMirrorOp(op, input, opts = {}) {
  switch (op) {
    case 'list': return await opList(input, opts);
    case 'fetch': return await opFetch(input, opts);
    case 'upload_fork': return await opUploadFork(input, opts);
    case 'delete': return await opDelete(input, opts);
    case 'retitle': return await opRetitle(input, opts);
    default: throw new Error(`Unknown mirror operation: ${op}`);
  }
}

async function readAllStdin() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 2 * MAX_FULL_SESSION_BYTES) throw new Error('Session mirror request exceeds the size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const isEntrypoint = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const op = process.argv[2] || '';
  try {
    const raw = await readAllStdin();
    const input = raw.trim() ? JSON.parse(raw) : {};
    const result = await handleMirrorOp(op, input, { root: process.argv[3] });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    process.stderr.write(`${err?.message ?? String(err)}\n`);
    process.exitCode = 1;
  }
}
