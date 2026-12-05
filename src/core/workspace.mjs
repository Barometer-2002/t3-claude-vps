import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCode } from '../shared/wire.mjs';

const pageBytes = 24 * 1024;
const mediaBytes = 5 * 1024 * 1024;
const mediaExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf']);
const windows = process.platform === 'win32';
const mutations = new Map();
const string = { type: 'string' };
const integer = minimum => ({ type: 'integer', minimum });
const paging = { offset: integer(0), limit: integer(1) };
const expectedHash = { type: 'string', pattern: '^(?:[a-fA-F0-9]{64}|absent)$' };

function tool(name, description, properties, required, readOnlyHint = true) {
  return {
    name, description, uiKind: name,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: false },
  };
}

export const WORKSPACE_TOOL_DEFS = [
  tool('read', 'Read numbered UTF-8 lines and the file SHA-256. Offset counts lines from zero. Line ranges start at one and include endLine.',
    { path: string, ...paging, startLine: integer(1), endLine: integer(1) }, ['path']),
  tool('list', 'List a workspace directory with offset pagination.', { path: string, ...paging }, []),
  tool('search', 'Find lines containing case-sensitive literal text. Continue using searchId and the returned offset.',
    { pattern: string, searchId: string, path: string, ...paging }, []),
  tool('edit', 'Replace exactly one occurrence using the current file SHA-256.',
    { path: string, oldText: string, newText: string, expectedHash: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' } },
    ['path', 'oldText', 'newText', 'expectedHash'], false),
  tool('write', 'Write UTF-8 content using the current file SHA-256 or absent to create a new file.',
    { path: string, content: string, expectedHash }, ['path', 'content', 'expectedHash'], false),
  tool('media', 'Stage an authorized image or PDF of up to 5 MiB.', { path: string }, ['path']),
  tool('skill', 'Read a cataloged skill or command, or an asset relative to its directory.', { id: string, path: string }, ['id']),
];

WORKSPACE_TOOL_DEFS[0].inputSchema.not = { anyOf: [
  { required: ['offset', 'startLine'] }, { required: ['offset', 'endLine'] },
] };
WORKSPACE_TOOL_DEFS[2].inputSchema.oneOf = [
  { required: ['pattern'], not: { required: ['searchId'] } },
  { required: ['searchId'], not: { anyOf: [{ required: ['pattern'] }, { required: ['path'] }] } },
];

function failure(code, message, reason) {
  return Object.assign(new Error(message), { code }, reason ? { reason } : {});
}

const invalid = message => failure(ErrorCode.INVALID_ARGUMENT, message);
const outside = () => failure(ErrorCode.PATH_OUTSIDE_PROJECT, 'Path escapes its authorized directory or uses an unsafe path component');
const changed = () => failure(ErrorCode.CONFLICT, 'FILE_CHANGED: Obtain the current file hash before retrying', 'FILE_CHANGED');
const missing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';
const key = file => windows ? file.toLowerCase() : file;
const hash = data => createHash('sha256').update(data).digest('hex');
const lf = text => text.replaceAll('\r\n', '\n');

function validatePath(input) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw invalid('A nonempty path is required');
  if (/^[\\/]{2}[?.][\\/]/.test(input)) throw outside();
  const tail = input.replace(/^[A-Za-z]:(?=[\\/])/, '');
  if (tail.includes(':')) throw outside();
  for (const part of tail.split(/[\\/]/)) {
    if (part === '.') continue;
    if (part === '..' || (windows && /[. ]$/.test(part)) ||
        /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part)) throw outside();
  }
}

function relativeTo(root, target) {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw outside();
  return relative;
}

async function scope(directory) {
  const lexical = path.resolve(directory);
  const real = await fs.realpath(lexical);
  if (!(await fs.stat(real)).isDirectory()) throw invalid('Authorized root must be a directory');
  return { lexical, real };
}

async function resolveTarget(root, input, { allowMissing = false, allowRoot = false } = {}) {
  validatePath(input);
  const absolute = path.resolve(root.lexical, input);
  let relative;
  try { relative = relativeTo(root.lexical, absolute); }
  catch { relative = relativeTo(root.real, absolute); }
  let target = root.real;
  const parts = relative ? relative.split(path.sep) : [];
  for (const [index, part] of parts.entries()) {
    const candidate = path.join(target, part);
    try {
      target = await fs.realpath(candidate);
    } catch (error) {
      if (!allowMissing || error.code !== 'ENOENT' || index !== parts.length - 1) throw error;
      // A dangling link still occupies this name and must never be published through.
      try { await fs.lstat(candidate); } catch (statError) {
        if (statError.code === 'ENOENT') return candidate;
        throw statError;
      }
      throw outside();
    }
    const relativeReal = relativeTo(root.real, target);
    if (!relativeReal || path.join(root.real, relativeReal) !== target) throw outside();
  }
  if (!allowRoot && !relative) throw outside();
  return target;
}

function number(value, fallback, min = 0) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min) throw invalid(`Expected an integer of at least ${min}`);
  return value;
}

function textArg(value, name, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.length)) throw invalid(`${name} must be a ${allowEmpty ? '' : 'nonempty '}string`);
  return value;
}

function decode(data) {
  if (data.includes(0)) throw invalid('File contains binary data');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { throw invalid('File is not valid UTF-8'); }
}

function linesOf(text) {
  if (!text.length) return [];
  const lines = lf(text).split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function clip(text, limit) {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const suffix = '… [truncated]';
  let end = limit - Buffer.byteLength(suffix);
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end) + suffix;
}

function output(uiEvent, modelResult) {
  return { modelResult: clip(modelResult, pageBytes), uiEvent };
}

function label(root, target) {
  return (path.relative(root.real, target) || '.').split(path.sep).join('/');
}

async function openRegular(file) {
  // O_NONBLOCK also prevents an unexpected FIFO from hanging a POSIX read.
  const handle = await fs.open(file, constants.O_RDONLY | (windows ? 0 : constants.O_NONBLOCK | constants.O_NOFOLLOW));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw invalid('Path must refer to a regular file');
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readRegular(file, forMutation = false) {
  const { handle, stat } = await openRegular(file);
  try {
    if (forMutation && stat.nlink > 1n) throw failure(ErrorCode.CONFLICT, 'Cannot modify a file with multiple hard links');
    return { data: await handle.readFile(), stat };
  } finally { await handle.close(); }
}

function readPage(root, target, data, args) {
  if (args.offset !== undefined && (args.startLine !== undefined || args.endLine !== undefined)) throw invalid('offset cannot be combined with startLine or endLine');
  const lines = linesOf(decode(data));
  const offset = args.offset === undefined ? number(args.startLine, 1, 1) - 1 : number(args.offset, 0);
  const end = number(args.endLine, lines.length, 1);
  if (args.endLine !== undefined && end <= offset) throw invalid('endLine must be at or after startLine');
  const stop = Math.min(end, lines.length, offset + number(args.limit, 200, 1));
  const file = label(root, target);
  const sha256 = hash(data);
  const rows = [];
  const displayPath = clip(file, 4096);
  let budget = pageBytes - Buffer.byteLength(displayPath) - 512;
  for (let i = offset; i < stop; i++) {
    let row = `${i + 1}: ${lines[i]}`;
    if (Buffer.byteLength(row) + 1 > budget) {
      if (rows.length) break;
      row = clip(row, budget - 1);
    }
    rows.push(row);
    budget -= Buffer.byteLength(row) + 1;
  }
  const startLine = rows.length ? offset + 1 : 0;
  const endLine = rows.length ? offset + rows.length : 0;
  const next = offset + rows.length;
  const continuation = next < Math.min(end, lines.length)
    ? (args.startLine !== undefined || args.endLine !== undefined
      ? `\nContinue with startLine=${next + 1}${args.endLine === undefined ? '' : ` and endLine=${end}`}.`
      : `\nContinue with offset=${next}.`)
    : '';
  return output({ kind: 'read', path: file, startLine, endLine, totalLines: lines.length, sha256,
    content: lines.slice(offset, next).join('\n') },
  `${displayPath} | lines ${startLine}-${endLine} | totalLines=${lines.length} | sha256=${sha256}\n${rows.join('\n')}${continuation}`);
}

function diffLines(text) {
  return text.match(/[^\n]*\n|[^\n]+(?![\s\S])/g) ?? [];
}

function diffRows(before, after) {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const rows = before.slice(0, start).map(line => [' ', line]);
  const width = newEnd - start + 1;
  const cells = (oldEnd - start + 1) * width;
  // Bound the LCS cost. A single replacement block remains a valid diff for large rewrites.
  if (cells <= 1_000_000) {
    const lcs = new Uint32Array(cells);
    for (let i = oldEnd - 1; i >= start; i--) {
      for (let j = newEnd - 1; j >= start; j--) {
        const at = (i - start) * width + j - start;
        lcs[at] = before[i] === after[j] ? 1 + lcs[at + width + 1] : Math.max(lcs[at + width], lcs[at + 1]);
      }
    }
    let i = start;
    let j = start;
    while (i < oldEnd || j < newEnd) {
      const at = (i - start) * width + j - start;
      if (i < oldEnd && j < newEnd && before[i] === after[j]) {
        rows.push([' ', before[i++]]);
        j++;
      } else if (i < oldEnd && (j === newEnd || lcs[at + width] >= lcs[at + 1])) rows.push(['-', before[i++]]);
      else rows.push(['+', after[j++]]);
    }
  } else {
    for (let i = start; i < oldEnd; i++) rows.push(['-', before[i]]);
    for (let j = start; j < newEnd; j++) rows.push(['+', after[j]]);
  }
  for (let i = oldEnd; i < before.length; i++) rows.push([' ', before[i]]);
  return rows;
}

function unifiedDiff(file, before, after, creating) {
  const rows = diffRows(diffLines(before), diffLines(after));
  const hunks = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i][0] === ' ') continue;
    const start = Math.max(0, i - 3);
    const end = Math.min(rows.length, i + 4);
    const last = hunks.at(-1);
    if (last && start <= last.end) last.end = end;
    else hunks.push({ start, end });
  }
  if (!hunks.length) return '';
  const diffPath = prefix => /[\t\r\n"\\]/.test(file) ? JSON.stringify(prefix + file) : prefix + file;
  const output = [`--- ${creating ? '/dev/null' : diffPath('a/')}\n`, `+++ ${diffPath('b/')}\n`];
  let oldLine = 1;
  let newLine = 1;
  let cursor = 0;
  for (const { start, end } of hunks) {
    while (cursor < start) {
      if (rows[cursor][0] !== '+') oldLine++;
      if (rows[cursor][0] !== '-') newLine++;
      cursor++;
    }
    const hunk = rows.slice(start, end);
    const oldCount = hunk.filter(([op]) => op !== '+').length;
    const newCount = hunk.filter(([op]) => op !== '-').length;
    output.push(`@@ -${oldCount ? oldLine : Math.max(0, oldLine - 1)},${oldCount} +${newCount ? newLine : Math.max(0, newLine - 1)},${newCount} @@\n`);
    for (const [op, line] of hunk) output.push(`${op}${line}${line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'}`);
  }
  return output.join('');
}

function replaceUnique(original, oldText, newText) {
  const normalized = lf(original);
  const needle = lf(oldText);
  const start = normalized.indexOf(needle);
  if (start === -1 || normalized.indexOf(needle, start + 1) !== -1) {
    throw failure(ErrorCode.CONFLICT, 'oldText must match exactly once');
  }
  const crlfCount = (original.match(/\r\n/g) ?? []).length;
  const lfCount = (normalized.match(/\n/g) ?? []).length;
  const eol = crlfCount > lfCount - crlfCount ? '\r\n' : '\n';
  // Translate the two offsets back to the original to preserve untouched mixed endings.
  const originalOffset = offset => {
    let result = offset;
    for (const match of original.matchAll(/\r\n/g)) {
      if (match.index >= result) break;
      result++;
    }
    return result;
  };
  return original.slice(0, originalOffset(start)) + lf(newText).replaceAll('\n', eol) +
    original.slice(originalOffset(start + needle.length));
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

async function serialize(file, operation) {
  const normalized = key(file);
  const prior = mutations.get(normalized) ?? Promise.resolve();
  const pending = prior.catch(() => {}).then(operation);
  mutations.set(normalized, pending);
  try { return await pending; }
  finally { if (mutations.get(normalized) === pending) mutations.delete(normalized); }
}

async function mutate(root, name, args, signal) {
  const supplied = textArg(args.expectedHash, 'expectedHash');
  const creating = supplied === 'absent' && name === 'write';
  if (!creating && !/^[\da-f]{64}$/i.test(supplied)) throw invalid('expectedHash must be a SHA-256 hex digest or absent for write');
  const replacement = name === 'edit' ? textArg(args.newText, 'newText', true) : textArg(args.content, 'content', true);
  const oldText = name === 'edit' ? textArg(args.oldText, 'oldText') : undefined;
  const target = await resolveTarget(root, args.path, { allowMissing: true });
  return serialize(target, async () => {
    const parent = path.dirname(target);
    const parentStat = await fs.stat(parent, { bigint: true });
    async function verifyTarget() {
      signal?.throwIfAborted();
      try {
        const current = await resolveTarget(root, args.path, { allowMissing: true });
        if (key(current) !== key(target) || !sameFile(parentStat, await fs.stat(parent, { bigint: true }))) throw changed();
        if (creating) return undefined;
        const currentFile = await readRegular(target, true);
        if (hash(currentFile.data) !== supplied.toLowerCase()) throw changed();
        return currentFile;
      } catch (error) {
        if (missing(error)) throw changed();
        throw error;
      }
    }
    const original = await verifyTarget();
    const before = original ? original.data.toString('utf8') : '';
    const bom = name === 'edit' && original.data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const after = name === 'edit' ? (bom ? '\uFEFF' : '') + replaceUnique(decode(original.data), oldText, replacement) : replacement;
    const data = Buffer.from(after);
    const file = label(root, target);
    const diff = unifiedDiff(file, before, data.toString('utf8'), creating);
    await verifyTarget();
    const temp = path.join(parent, `.workspace-${randomUUID()}.tmp`);
    let tempExists = false;
    try {
      const handle = await fs.open(temp, 'wx', original ? Number(original.stat.mode & 0o777n) : 0o666);
      tempExists = true;
      try { await handle.writeFile(data); }
      finally { await handle.close(); }
      if (creating) {
        await verifyTarget();
        try { await fs.link(temp, target); }
        catch (error) { if (error.code === 'EEXIST') throw changed(); throw error; }
      } else {
        const deadline = performance.now() + 500;
        for (let attempt = 1; ; attempt++) {
          const verified = await verifyTarget();
          if (!sameFile(original.stat, verified.stat)) throw changed();
          if (attempt > 1 && performance.now() >= deadline) throw failure(ErrorCode.CONFLICT, 'Timed out retrying file replacement');
          try { await fs.rename(temp, target); tempExists = false; break; }
          catch (error) {
            if (!windows || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 5 || performance.now() >= deadline) throw error;
            await delay(Math.min(25 * attempt, Math.max(0, deadline - performance.now())), undefined, { signal });
          }
        }
      }
    } finally { if (tempExists) await fs.unlink(temp); }
    const sha256 = hash(data);
    return output({ kind: name, path: file, changeKind: creating ? 'add' : 'update', unifiedDiff: diff, sha256 },
      `${creating ? 'Created' : 'Updated'} ${file} | sha256=${sha256}`);
  });
}

async function entriesIn(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

async function list(root, args) {
  const target = await resolveTarget(root, args.path ?? '.', { allowRoot: true });
  const file = label(root, target);
  const entries = await entriesIn(target);
  const offset = number(args.offset, 0);
  const limit = number(args.limit, 200, 1);
  const page = [];
  const rows = [];
  const displayPath = clip(file, 4096);
  let bytes = Buffer.byteLength(displayPath) + 256;
  for (const entry of entries.slice(offset, offset + limit)) {
    const type = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other';
    const row = `${entry.name}${type === 'directory' ? '/' : ''}`;
    bytes += Buffer.byteLength(row) + 1;
    if (bytes > pageBytes) break;
    page.push({ name: entry.name, path: label(root, path.join(target, entry.name)), type });
    rows.push(row);
  }
  const nextOffset = offset + page.length < entries.length ? offset + page.length : null;
  return output({ kind: 'list', path: file, entries: page, offset, nextOffset, totalEntries: entries.length },
    `${displayPath} | entries=${entries.length}\n${rows.join('\n')}${nextOffset === null ? '' : `\nContinue with offset=${nextOffset}.`}`);
}

async function* searchFiles(root, target, signal) {
  signal?.throwIfAborted();
  const stat = await fs.stat(target);
  if (stat.isFile()) yield target;
  if (!stat.isDirectory()) return;
  for (const entry of await entriesIn(target)) {
    if (entry.name === '.git' || (!entry.isFile() && !entry.isDirectory())) continue;
    try {
      const child = await resolveTarget(root, path.join(target, entry.name));
      if (key(child) !== key(path.join(target, entry.name))) continue;
      yield* searchFiles(root, child, signal);
    } catch (error) {
      if (!missing(error) && error.code !== ErrorCode.PATH_OUTSIDE_PROJECT) throw error;
    }
  }
}

async function search(root, args, searches, signal) {
  const offset = number(args.offset, 0);
  const limit = number(args.limit, 100, 1);
  let searchId = args.searchId;
  let query;
  if (searchId !== undefined) {
    if (args.pattern !== undefined || args.path !== undefined) throw invalid('Use searchId or pattern and path');
    query = searches.get(textArg(searchId, 'searchId'));
    if (!query) throw failure(ErrorCode.NOT_FOUND, 'Unknown searchId. Start a new search with pattern.');
  } else {
    const pattern = textArg(args.pattern, 'pattern');
    if (/[\r\n]/.test(pattern)) throw invalid('Search pattern must fit on one line');
    query = { pattern, path: args.path ?? '.' };
    searchId = randomUUID();
  }
  const target = await resolveTarget(root, query.path, { allowRoot: true });
  const file = label(root, target);
  const displayPath = clip(file, 4096);
  const matches = [];
  const rows = [];
  let seen = 0;
  let nextOffset = null;
  let bytes = Buffer.byteLength(displayPath) + 512;
  scan: for await (const candidate of searchFiles(root, target, signal)) {
    let lines;
    try { lines = linesOf(decode((await readRegular(candidate)).data)); }
    catch (error) {
      if (missing(error) || error.code === ErrorCode.INVALID_ARGUMENT) continue;
      throw error;
    }
    const matchedPath = label(root, candidate);
    for (const [index, content] of lines.entries()) {
      signal?.throwIfAborted();
      const column = content.indexOf(query.pattern);
      if (column === -1 || seen++ < offset) continue;
      const line = index + 1;
      const start = Math.max(0, column - 120);
      const preview = clip((start ? '…' : '') + content.slice(start), 8 * 1024);
      const row = `${clip(matchedPath, 4096)}:${line}: ${preview}`;
      bytes += Buffer.byteLength(row) + 1;
      if (matches.length >= limit || (matches.length && bytes > pageBytes)) {
        nextOffset = offset + matches.length;
        break scan;
      }
      matches.push({ path: matchedPath, line, lineNumber: line, column: column + 1, content });
      rows.push(row);
    }
  }
  searches.delete(searchId);
  searches.set(searchId, query);
  if (searches.size > 64) searches.delete(searches.keys().next().value);
  return output({ kind: 'search', path: file, searchId, offset, nextOffset, matches },
    `${displayPath} | searchId=${searchId} | offset=${offset} | matches=${matches.length}\n${rows.join('\n')}` +
    (nextOffset === null ? '' : `\nContinue with searchId=${searchId} and offset=${nextOffset}.`));
}

async function media(roots, args, stageMedia, mediaPaths, signal) {
  validatePath(args.path);
  if (typeof stageMedia !== 'function') throw invalid('Media staging is unavailable');
  let target;
  let lastError;
  for (const root of roots) {
    try { target = await resolveTarget(root, args.path); break; }
    catch (error) {
      if (error.code !== ErrorCode.PATH_OUTSIDE_PROJECT && !missing(error)) throw error;
      if (!lastError || missing(error)) lastError = error;
    }
  }
  if (!target) throw lastError;
  const ext = path.extname(target).toLowerCase();
  if (!mediaExtensions.has(ext)) throw invalid(`Unsupported media extension: ${ext || '(none)'}`);
  const { handle, stat } = await openRegular(target);
  const oversized = size => invalid(`Media size ${size} bytes exceeds the ${mediaBytes} byte (5 MiB) limit`);
  let data;
  try {
    if (stat.size > BigInt(mediaBytes)) throw oversized(stat.size);
    const buffer = Buffer.alloc(mediaBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > mediaBytes) {
      const { size } = await handle.stat({ bigint: true });
      throw oversized(size > BigInt(length) ? size : length);
    }
    data = buffer.subarray(0, length);
  } finally { await handle.close(); }
  signal?.throwIfAborted();
  const sha256 = hash(data);
  const staged = await stageMedia({ sha256, ext, base64: data.toString('base64'), sourcePath: target });
  const remotePath = typeof staged === 'string' ? staged : staged?.remotePath;
  if (typeof remotePath !== 'string' || !remotePath) throw failure(ErrorCode.INTERNAL_ERROR, 'Media staging did not return a remote path');
  mediaPaths.set(remotePath, target);
  return output({ kind: 'media', path: target, sourcePath: target, remotePath, sha256, size: data.length },
    `Staged ${remotePath} | ${data.length} bytes | sha256=${sha256}`);
}

async function skill(snapshot, args) {
  const id = textArg(args.id, 'id');
  const match = /^(skill|command):(.+)$/.exec(id);
  if (!match) throw invalid('Use a skill:name or command:name catalog ID');
  const catalog = match[1] === 'skill' ? snapshot?.skills : snapshot?.commands;
  const entry = catalog?.findLast(item => item.name === match[2]);
  if (!entry) throw failure(ErrorCode.NOT_FOUND, `Unknown capability: ${id}`);
  const directory = path.dirname(entry.path);
  const root = await scope(directory);
  if ((await fs.lstat(directory)).isSymbolicLink()) throw outside();
  if (args.path !== undefined) {
    validatePath(args.path);
    if (path.isAbsolute(args.path) || path.win32.isAbsolute(args.path)) throw outside();
  }
  const target = await resolveTarget(root, args.path ?? path.basename(entry.path));
  const content = decode((await readRegular(target)).data);
  return output({ kind: 'skill', id, path: label(root, target), content }, `${id} | ${label(root, target)}\n${content}`);
}

export function createWorkspaceTools({ project, snapshot, stageMedia, authorizedMediaRoots = [] }) {
  const searches = new Map();
  const mediaPaths = new Map();
  let projectScope;
  return {
    tools: WORKSPACE_TOOL_DEFS,
    getMediaPathMap: () => new Map(mediaPaths),
    async execute(toolName, args = {}, ctx = {}) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Tool arguments must be an object');
      const signal = ctx?.signal;
      try {
        signal?.throwIfAborted();
        if (toolName === 'skill') return await skill(snapshot, args);
        const root = await (projectScope ??= scope(project.cwd));
        if (key(await fs.realpath(root.real)) !== key(root.real)) throw outside();
        switch (toolName) {
          case 'read': {
            const target = await resolveTarget(root, args.path);
            return readPage(root, target, (await readRegular(target)).data, args);
          }
          case 'list': return await list(root, args);
          case 'search': return await search(root, args, searches, signal);
          case 'edit':
          case 'write': return await mutate(root, toolName, args, signal);
          case 'media': return await media([root, ...await Promise.all(authorizedMediaRoots.map(scope))], args, stageMedia, mediaPaths, signal);
          default: throw invalid(`Unknown workspace tool: ${toolName}`);
        }
      } catch (error) {
        if (signal?.aborted) throw failure(ErrorCode.CANCELLED, 'Workspace operation cancelled');
        if (missing(error)) throw failure(ErrorCode.NOT_FOUND, 'Workspace path was not found');
        if (error.code === 'ELOOP') throw outside();
        throw error;
      }
    },
  };
}
