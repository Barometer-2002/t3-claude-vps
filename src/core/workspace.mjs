import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCode } from '../shared/wire.mjs';

const pageBytes = 24 * 1024;
const mediaBytes = 5 * 1024 * 1024;
const readBytes = 48 * 1024;
const readLines = 2000;
const maxContext = 20;
const mediaExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf']);
const ignoredDirs = new Set(['.git', 'node_modules']);
const windows = process.platform === 'win32';
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = minimum => ({ type: 'integer', minimum });
const paging = { offset: integer(0), limit: integer(1) };

function tool(name, description, properties, required, readOnlyHint = true) {
  return {
    name, description, uiKind: name,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: false },
  };
}

export const WORKSPACE_TOOL_DEFS = [
  tool('read', `Read numbered UTF-8 lines from a Windows file (up to ${readLines} lines or ${readBytes / 1024} KiB per call). Offset counts lines from zero; startLine/endLine are 1-based inclusive.`,
    { path: string, ...paging, startLine: integer(1), endLine: integer(1) }, ['path']),
  tool('list', 'List a Windows directory or match files recursively with a glob pattern (e.g. **/*.ts).',
    { path: string, pattern: string, ...paging }, []),
  tool('search', 'Search UTF-8 text files for literal text or a regular expression (skips .git and node_modules by default). context adds surrounding lines; filesOnly lists each matching file once.',
    { pattern: string, path: string, regex: boolean, ignoreCase: boolean, glob: string, context: integer(0), filesOnly: boolean, ...paging }, ['pattern']),
  tool('edit', 'Replace text in a Windows UTF-8 file, preserving BOM and line endings.',
    { path: string, oldText: string, newText: string, replaceAll: boolean }, ['path', 'oldText', 'newText'], false),
  tool('write', 'Create or overwrite a Windows UTF-8 file, creating missing parent directories automatically.',
    { path: string, content: string }, ['path', 'content'], false),
  tool('media', 'Stage a Windows image or PDF (up to 5 MiB) onto the VPS so Read can inspect it.',
    { path: string }, ['path']),
];

WORKSPACE_TOOL_DEFS[0].inputSchema.not = { anyOf: [
  { required: ['offset', 'startLine'] }, { required: ['offset', 'endLine'] },
] };

const failure = (code, message) => Object.assign(new Error(message), { code });
const invalid = message => failure(ErrorCode.INVALID_ARGUMENT, message);
const missing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';
const hash = data => createHash('sha256').update(data).digest('hex');
const lf = text => text.replaceAll('\r\n', '\n');
const slash = value => value.split(path.sep).join('/');

function resolvePath(baseDir, input) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw invalid('A nonempty path is required');
  if (/^[\\/]{2}[?.][\\/]/.test(input)) throw invalid('Device namespace paths are not supported');
  const expanded = input === '~' ? os.homedir()
    : input.startsWith('~/') || input.startsWith('~\\') ? path.join(os.homedir(), input.slice(2)) : input;
  return path.resolve(baseDir, expanded);
}

function displayPath(baseDir, target) {
  const rel = path.relative(baseDir, target);
  if (!rel) return '.';
  if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return slash(rel);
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
  let end = Math.max(0, limit - Buffer.byteLength(suffix));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end) + suffix;
}

function output(uiEvent, modelResult, limit = pageBytes) {
  return { modelResult: clip(modelResult, limit), uiEvent };
}

function globToRegExp(glob) {
  const normalized = glob.replaceAll('\\', '/').replace(/^\.\//, '');
  let source = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') { source += '(?:.*/)?'; i += 2; }
      else { source += '.*'; i++; }
    } else if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else if ('[.+^${}()|\\]'.includes(ch)) source += '\\' + ch;
    else source += ch;
  }
  return new RegExp(source + '$', windows ? 'i' : '');
}

async function openRegular(file) {
  const handle = await fs.open(file, constants.O_RDONLY | (windows ? 0 : constants.O_NONBLOCK));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw invalid('Path must refer to a regular file');
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readRegular(file) {
  const { handle, stat } = await openRegular(file);
  try { return { data: await handle.readFile(), stat }; }
  finally { await handle.close(); }
}

function readPage(baseDir, target, data, args) {
  if (args.offset !== undefined && (args.startLine !== undefined || args.endLine !== undefined)) {
    throw invalid('offset cannot be combined with startLine or endLine');
  }
  const lines = linesOf(decode(data));
  const offset = args.offset === undefined ? number(args.startLine, 1, 1) - 1 : number(args.offset, 0);
  const end = number(args.endLine, lines.length, 1);
  if (args.endLine !== undefined && end <= offset) throw invalid('endLine must be at or after startLine');
  const stop = Math.min(end, lines.length, offset + number(args.limit, readLines, 1));
  const file = displayPath(baseDir, target);
  const sha256 = hash(data);
  const rows = [];
  let budget = readBytes - Buffer.byteLength(file) - 512;
  for (let i = offset; i < stop; i++) {
    let row = `${i + 1}: ${lines[i]}`;
    if (Buffer.byteLength(row) + 1 > budget) {
      if (rows.length) break;
      row = clip(row, Math.max(64, budget - 1));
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
  return output(
    { kind: 'read', path: file, startLine, endLine, totalLines: lines.length, sha256, content: lines.slice(offset, next).join('\n') },
    `${clip(file, 4096)} | lines ${startLine}-${endLine} | totalLines=${lines.length}\n${rows.join('\n')}${continuation}`,
    readBytes,
  );
}

function diffLines(text) {
  return text.match(/[^\n]*\n|[^\n]+(?![\s\S])/g) ?? [];
}

function diffRows(before, after) {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
  const rows = before.slice(0, start).map(line => [' ', line]);
  const width = newEnd - start + 1;
  const cells = (oldEnd - start + 1) * width;
  if (cells <= 1_000_000) {
    const lcs = new Uint32Array(cells);
    for (let i = oldEnd - 1; i >= start; i--) {
      for (let j = newEnd - 1; j >= start; j--) {
        const at = (i - start) * width + j - start;
        lcs[at] = before[i] === after[j] ? 1 + lcs[at + width + 1] : Math.max(lcs[at + width], lcs[at + 1]);
      }
    }
    let i = start, j = start;
    while (i < oldEnd || j < newEnd) {
      const at = (i - start) * width + j - start;
      if (i < oldEnd && j < newEnd && before[i] === after[j]) { rows.push([' ', before[i++]]); j++; }
      else if (i < oldEnd && (j === newEnd || lcs[at + width] >= lcs[at + 1])) rows.push(['-', before[i++]]);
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
  const out = [`--- ${creating ? '/dev/null' : diffPath('a/')}\n`, `+++ ${diffPath('b/')}\n`];
  let oldLine = 1, newLine = 1, cursor = 0;
  for (const { start, end } of hunks) {
    while (cursor < start) {
      if (rows[cursor][0] !== '+') oldLine++;
      if (rows[cursor][0] !== '-') newLine++;
      cursor++;
    }
    const hunk = rows.slice(start, end);
    const oldCount = hunk.filter(([op]) => op !== '+').length;
    const newCount = hunk.filter(([op]) => op !== '-').length;
    out.push(`@@ -${oldCount ? oldLine : Math.max(0, oldLine - 1)},${oldCount} +${newCount ? newLine : Math.max(0, newLine - 1)},${newCount} @@\n`);
    for (const [op, line] of hunk) out.push(`${op}${line}${line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'}`);
  }
  return out.join('');
}

function replaceText(original, oldText, newText, replaceAll) {
  const normalized = lf(original);
  const needle = lf(oldText);
  const first = normalized.indexOf(needle);
  if (first === -1) throw failure(ErrorCode.CONFLICT, 'oldText was not found in the file');
  if (!replaceAll && normalized.indexOf(needle, first + 1) !== -1) {
    throw failure(ErrorCode.CONFLICT, 'oldText matched multiple locations; provide more context or set replaceAll=true');
  }
  const crlfCount = (original.match(/\r\n/g) ?? []).length;
  const lfCount = (normalized.match(/\n/g) ?? []).length;
  const eol = crlfCount > lfCount - crlfCount ? '\r\n' : '\n';
  const replacement = lf(newText).replaceAll('\n', eol);
  const crOffsets = [];
  for (const match of original.matchAll(/\r\n/g)) crOffsets.push(match.index);
  const toOrig = offset => {
    let result = offset;
    for (const index of crOffsets) {
      if (index >= result) break;
      result++;
    }
    return result;
  };
  let out = '';
  let cursor = 0;
  let matchAt = first;
  while (matchAt !== -1) {
    out += original.slice(toOrig(cursor), toOrig(matchAt)) + replacement;
    cursor = matchAt + needle.length;
    matchAt = replaceAll ? normalized.indexOf(needle, cursor) : -1;
  }
  return out + original.slice(toOrig(cursor));
}

async function atomicWrite(target, data, mode, signal) {
  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true });
  const temp = path.join(parent, `.workspace-${randomUUID()}.tmp`);
  let tempExists = false;
  try {
    await fs.writeFile(temp, data, { flag: 'wx', mode });
    tempExists = true;
    const deadline = performance.now() + 500;
    for (let attempt = 1; ; attempt++) {
      try { await fs.rename(temp, target); tempExists = false; return; }
      catch (error) {
        if (!windows || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 5 || performance.now() >= deadline) throw error;
        await delay(Math.min(25 * attempt, Math.max(0, deadline - performance.now())), undefined, { signal });
      }
    }
  } finally {
    if (tempExists) await fs.unlink(temp).catch(() => {});
  }
}

async function mutate(baseDir, name, args, signal) {
  const target = resolvePath(baseDir, args.path);
  let original;
  try { original = await readRegular(target); }
  catch (error) {
    if (name === 'edit' || !missing(error)) throw error;
  }
  const creating = !original;
  const before = original ? original.data.toString('utf8') : '';
  let after;
  if (name === 'edit') {
    const oldText = textArg(args.oldText, 'oldText');
    const newText = textArg(args.newText, 'newText', true);
    const bom = original.data.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const body = decode(original.data);
    after = (bom && !body.startsWith('\uFEFF') ? '\uFEFF' : '') + replaceText(body, oldText, newText, args.replaceAll === true);
  } else {
    after = textArg(args.content, 'content', true);
  }
  const data = Buffer.from(after, 'utf8');
  const file = displayPath(baseDir, target);
  const diff = unifiedDiff(file, before, after, creating);
  await atomicWrite(target, data, original ? Number(original.stat.mode & 0o777n) : 0o666, signal);
  const sha256 = hash(data);
  return output(
    { kind: name, path: file, changeKind: creating ? 'add' : 'update', unifiedDiff: diff, sha256 },
    `${creating ? 'Created' : 'Updated'} ${file}`,
  );
}

async function entriesIn(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

async function* walkFiles(rootDir, current, signal) {
  signal?.throwIfAborted();
  let entries;
  try { entries = await entriesIn(current); }
  catch (error) { if (missing(error) || error.code === 'EACCES' || error.code === 'EPERM') return; throw error; }
  for (const entry of entries) {
    if (ignoredDirs.has(entry.name)) continue;
    const child = path.join(current, entry.name);
    if (entry.isDirectory()) yield* walkFiles(rootDir, child, signal);
    else if (entry.isFile()) yield { fullPath: child, rel: slash(path.relative(rootDir, child)) };
  }
}

async function list(baseDir, args, signal) {
  const target = resolvePath(baseDir, args.path ?? '.');
  const file = displayPath(baseDir, target);
  const offset = number(args.offset, 0);
  const limit = number(args.limit, 200, 1);
  const page = [];
  const rows = [];
  let bytes = Buffer.byteLength(file) + 256;
  let total = 0;
  let nextOffset = null;

  if (args.pattern !== undefined) {
    const matcher = globToRegExp(textArg(args.pattern, 'pattern'));
    for await (const item of walkFiles(target, target, signal)) {
      if (!matcher.test(item.rel) && !matcher.test(path.basename(item.rel))) continue;
      if (total++ < offset) continue;
      if (page.length >= limit) { nextOffset = offset + page.length; break; }
      const itemPath = displayPath(baseDir, item.fullPath);
      bytes += Buffer.byteLength(item.rel) + 1;
      if (page.length && bytes > pageBytes) { nextOffset = offset + page.length; break; }
      page.push({ name: item.rel, path: itemPath, type: 'file' });
      rows.push(item.rel);
    }
    return output(
      { kind: 'list', path: file, pattern: args.pattern, entries: page, offset, nextOffset, totalEntries: total },
      `${clip(file, 4096)} | pattern=${args.pattern} | matches=${page.length}\n${rows.join('\n')}${nextOffset === null ? '' : `\nContinue with offset=${nextOffset}.`}`,
    );
  }

  const entries = await entriesIn(target);
  for (const entry of entries.slice(offset, offset + limit)) {
    const type = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other';
    const row = `${entry.name}${type === 'directory' ? '/' : ''}`;
    bytes += Buffer.byteLength(row) + 1;
    if (page.length && bytes > pageBytes) break;
    page.push({ name: entry.name, path: displayPath(baseDir, path.join(target, entry.name)), type });
    rows.push(row);
  }
  nextOffset = offset + page.length < entries.length ? offset + page.length : null;
  return output(
    { kind: 'list', path: file, entries: page, offset, nextOffset, totalEntries: entries.length },
    `${clip(file, 4096)} | entries=${entries.length}\n${rows.join('\n')}${nextOffset === null ? '' : `\nContinue with offset=${nextOffset}.`}`,
  );
}

function searchRow(file, lines, index, column, { context, filesOnly }) {
  const name = clip(file, 4096);
  if (filesOnly) return name;
  const start = Math.max(0, column - 120);
  const match = `${name}:${index + 1}: ${clip((start ? '…' : '') + lines[index].slice(start), 4 * 1024)}`;
  if (!context) return match;
  const around = (from, to) => lines.slice(from, to).map((text, i) => `${name}-${from + i + 1}- ${clip(text, 512)}`);
  return [...around(Math.max(0, index - context), index), match, ...around(index + 1, index + 1 + context), '--'].join('\n');
}

async function search(baseDir, args, signal) {
  const pattern = textArg(args.pattern, 'pattern');
  if (/[\r\n]/.test(pattern)) throw invalid('Search pattern must fit on one line');
  const offset = number(args.offset, 0);
  const limit = number(args.limit, 100, 1);
  const context = Math.min(number(args.context, 0), maxContext);
  const target = resolvePath(baseDir, args.path ?? '.');
  const file = displayPath(baseDir, target);
  let regex;
  if (args.regex === true) {
    try { regex = new RegExp(pattern, args.ignoreCase ? 'i' : ''); }
    catch (error) { throw invalid(`Invalid regular expression: ${error.message}`); }
  }
  const needle = args.ignoreCase ? pattern.toLowerCase() : pattern;
  const globMatcher = args.glob ? globToRegExp(textArg(args.glob, 'glob')) : null;
  const stat = await fs.stat(target);
  async function* candidates() {
    if (stat.isFile()) yield { fullPath: target, rel: path.basename(target) };
    else if (stat.isDirectory()) yield* walkFiles(target, target, signal);
  }
  const matches = [];
  const rows = [];
  let seen = 0;
  let nextOffset = null;
  let bytes = Buffer.byteLength(file) + 512;
  scan: for await (const item of candidates()) {
    if (globMatcher && !globMatcher.test(item.rel) && !globMatcher.test(path.basename(item.rel))) continue;
    let lines;
    try { lines = linesOf(decode((await readRegular(item.fullPath)).data)); }
    catch (error) {
      if (missing(error) || error.code === ErrorCode.INVALID_ARGUMENT || error.code === 'EACCES' || error.code === 'EPERM') continue;
      throw error;
    }
    const matchedPath = displayPath(baseDir, item.fullPath);
    for (const [index, content] of lines.entries()) {
      signal?.throwIfAborted();
      let column;
      if (regex) {
        const hit = regex.exec(content);
        column = hit ? hit.index : -1;
      } else {
        column = (args.ignoreCase ? content.toLowerCase() : content).indexOf(needle);
      }
      if (column === -1 || seen++ < offset) continue;
      const line = index + 1;
      const row = searchRow(matchedPath, lines, index, column, { context, filesOnly: args.filesOnly === true });
      bytes += Buffer.byteLength(row) + 1;
      if (matches.length >= limit || (matches.length && bytes > pageBytes)) {
        nextOffset = offset + matches.length;
        break scan;
      }
      matches.push({ path: matchedPath, line, lineNumber: line, column: column + 1, content });
      rows.push(row);
      if (args.filesOnly === true) break;
    }
  }
  return output(
    { kind: 'search', path: file, offset, nextOffset, matches },
    `${clip(file, 4096)} | offset=${offset} | matches=${matches.length}\n${rows.join('\n')}${nextOffset === null ? '' : `\nContinue with offset=${nextOffset}.`}`,
  );
}

async function media(baseDir, args, stageMedia, mediaPaths, signal) {
  if (typeof stageMedia !== 'function') throw invalid('Media staging is unavailable');
  const target = await fs.realpath(resolvePath(baseDir, args.path));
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
    if (length > mediaBytes) throw oversized(length);
    data = buffer.subarray(0, length);
  } finally { await handle.close(); }
  signal?.throwIfAborted();
  const sha256 = hash(data);
  const staged = await stageMedia({ sha256, ext, base64: data.toString('base64'), sourcePath: target });
  const remotePath = typeof staged === 'string' ? staged : staged?.remotePath;
  if (typeof remotePath !== 'string' || !remotePath) throw failure(ErrorCode.INTERNAL_ERROR, 'Media staging did not return a remote path');
  mediaPaths.set(remotePath, target);
  return output(
    { kind: 'media', path: target, sourcePath: target, remotePath, sha256, size: data.length },
    `Staged ${remotePath} | ${data.length} bytes | sha256=${sha256}`,
  );
}

export function createWorkspaceTools({ project, stageMedia }) {
  const mediaPaths = new Map();
  let baseDir;
  return {
    tools: WORKSPACE_TOOL_DEFS,
    getMediaPathMap: () => new Map(mediaPaths),
    async execute(toolName, args = {}, ctx = {}) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Tool arguments must be an object');
      const signal = ctx?.signal;
      try {
        signal?.throwIfAborted();
        baseDir ??= await fs.realpath(path.resolve(project.cwd));
        switch (toolName) {
          case 'read': {
            const target = resolvePath(baseDir, args.path);
            return readPage(baseDir, target, (await readRegular(target)).data, args);
          }
          case 'list': return await list(baseDir, args, signal);
          case 'search': return await search(baseDir, args, signal);
          case 'edit':
          case 'write': return await mutate(baseDir, toolName, args, signal);
          case 'media': return await media(baseDir, args, stageMedia, mediaPaths, signal);
          default: throw invalid(`Unknown workspace tool: ${toolName}`);
        }
      } catch (error) {
        if (signal?.aborted) throw failure(ErrorCode.CANCELLED, 'Workspace operation cancelled');
        if (missing(error)) throw failure(ErrorCode.NOT_FOUND, `Path not found: ${args.path ?? ''}`);
        throw error;
      }
    },
  };
}
