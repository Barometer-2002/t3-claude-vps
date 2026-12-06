import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCode } from '../shared/wire.mjs';
import { prepareMedia, inspectMedia } from './media.mjs';
import { resolveProjectIdentity } from './project.mjs';
import { withWriter } from './task-coordination.mjs';

const pageBytes = 24 * 1024;
const readBytes = 48 * 1024;
const readLines = 2000;
const maxFileStreamBytes = 64 * 1024 * 1024;
const maxBatchItems = 20;
const maxContext = 20;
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
  tool('read', `Read numbered text lines from a Windows file (up to ${readLines} lines or ${readBytes / 1024} KiB per call; streams large files up to 64 MiB and supports UTF-8/UTF-16/GB18030 read-only decoding). Offset counts lines from zero; startLine/endLine are 1-based inclusive.`,
    { path: string, ...paging, startLine: integer(1), endLine: integer(1) }, ['path']),
  tool('list', 'List a Windows directory or match files recursively with a glob pattern (e.g. **/*.ts), powered by ripgrep (.gitignore-aware, sorted by most recently modified first).',
    { path: string, pattern: string, includeHidden: boolean, ...paging }, []),
  tool('search', 'Search text files via ripgrep (.gitignore-aware) for literal text or a regular expression. Supports ignoreCase, glob, type, context, multiline (with regex=true), filesOnly and count.',
    { pattern: string, path: string, regex: boolean, ignoreCase: boolean, glob: string, type: string, context: integer(0), multiline: boolean, filesOnly: boolean, count: boolean, ...paging }, ['pattern']),
  tool('batch', `Execute up to ${maxBatchItems} independent read/list/search operations in a single Windows round-trip to minimize latency and repeated turns.`,
    {
      requests: {
        type: 'array',
        minItems: 1,
        maxItems: maxBatchItems,
        items: {
          type: 'object',
          required: ['tool'],
          properties: {
            tool: { type: 'string', enum: ['read', 'list', 'search'] },
            args: { type: 'object' },
          },
          additionalProperties: false,
        },
      },
    }, ['requests']),
  tool('edit', 'Replace text in a Windows UTF-8 file, preserving BOM and line endings. Pass the SHA-256 from read as expectedHash to detect stale edits.',
    { path: string, oldText: string, newText: string, replaceAll: boolean, expectedHash: string }, ['path', 'oldText', 'newText'], false),
  tool('write', 'Create or overwrite a Windows UTF-8 file. Pass expectedHash from read to guard an overwrite, or "absent" to require a new file.',
    { path: string, content: string, expectedHash: string }, ['path', 'content'], false),
  tool('media', 'Stage a Windows image or PDF onto the VPS so Read can inspect it. Images over 5 MiB are staged as a downscaled copy; for a large PDF pass pages such as "1-5" or "3,8".',
    { path: string, pages: string }, ['path']),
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

export function resolvePath(baseDir, input) {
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

function detectBomEncoding(head) {
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return { encoding: 'utf-8', bomLength: 3 };
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
    if (head.length >= 4 && head[2] === 0x00 && head[3] === 0x00) return null;
    return { encoding: 'utf-16le', bomLength: 2 };
  }
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) return { encoding: 'utf-16be', bomLength: 2 };
  return null;
}

function decode(data) {
  if (data.includes(0)) throw invalid('File contains binary data');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { throw invalid('File is not valid UTF-8'); }
}

function decodeReadable(data) {
  const bom = detectBomEncoding(data);
  if (bom && bom.encoding !== 'utf-8') {
    return { text: new TextDecoder(bom.encoding, { fatal: true }).decode(data), encoding: bom.encoding };
  }
  if (data.includes(0)) throw invalid('File contains binary data');
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(data), encoding: 'utf-8' }; }
  catch {
    for (const enc of ['gb18030', 'windows-1252']) {
      try { return { text: new TextDecoder(enc, { fatal: true }).decode(data), encoding: enc }; }
      catch { /* try next encoding */ }
    }
    throw invalid('File is not valid UTF-8 or a supported text encoding');
  }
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

export function globToRegExp(glob) {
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

async function readPage(baseDir, target, args, signal) {
  if (args.offset !== undefined && (args.startLine !== undefined || args.endLine !== undefined)) {
    throw invalid('offset cannot be combined with startLine or endLine');
  }
  const offset = args.offset === undefined ? number(args.startLine, 1, 1) - 1 : number(args.offset, 0);
  const requestedEnd = args.endLine === undefined ? null : number(args.endLine, 1, 1);
  if (requestedEnd !== null && requestedEnd <= offset) throw invalid('endLine must be at or after startLine');
  const maxLines = number(args.limit, readLines, 1);
  const file = displayPath(baseDir, target);

  const { handle, stat } = await openRegular(target);
  try {
    const size = Number(stat.size);
    if (size > maxFileStreamBytes) throw invalid(`File exceeds the ${maxFileStreamBytes / (1024 * 1024)} MiB read limit`);

    // Fast path for files <= 2 MiB: full encoding fallback (UTF-8 / UTF-16 BOM / GB18030).
    if (size <= 2 * 1024 * 1024) {
      const data = await handle.readFile();
      signal?.throwIfAborted();
      const { text, encoding } = decodeReadable(data);
      const lines = linesOf(text);
      const end = requestedEnd === null ? lines.length : Math.min(requestedEnd, lines.length);
      const stop = Math.min(end, offset + maxLines);
      const sha256 = hash(data);
      return formatReadPage({ file, lines, offset, stop, end, totalLines: lines.length, sha256, encoding, args });
    }

    // Streaming path for large files (> 2 MiB up to 64 MiB): bounded memory slice + exact SHA-256,
    // supporting UTF-8, UTF-16 LE/BE BOM, and GB18030 read-only fallback.
    const chunkBuf = Buffer.allocUnsafe(65536);
    const windowCap = requestedEnd === null ? maxLines : Math.min(maxLines, requestedEnd - offset);
    const maxBudget = Math.max(256, readBytes - Buffer.byteLength(file) - 512);

    const streamDecode = async forcedEncoding => {
      const hasher = createHash('sha256');
      const selected = [];
      let selectedBudget = maxBudget;
      let decoder = null;
      let encoding = forcedEncoding ?? 'utf-8';
      let firstChunk = true;
      let carry = '';
      let lineIndex = 0;
      let endsWithNewline = false;
      let position = 0;

      const pushLine = rawLine => {
        const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (lineIndex >= offset && selected.length < windowCap && selectedBudget > 0) {
          const lineBytes = Buffer.byteLength(clean) + String(lineIndex + 1).length + 3;
          if (lineBytes <= selectedBudget) {
            selected.push(clean);
            selectedBudget -= lineBytes;
          } else if (!selected.length) {
            selected.push(clip(clean, Math.max(64, selectedBudget)));
            selectedBudget = 0;
          } else {
            selectedBudget = 0;
          }
        }
        lineIndex += 1;
      };

      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        const view = chunkBuf.subarray(0, bytesRead);
        hasher.update(view);
        if (firstChunk) {
          firstChunk = false;
          if (!forcedEncoding) {
            const bom = detectBomEncoding(view);
            encoding = bom && bom.encoding !== 'utf-8' ? bom.encoding : 'utf-8';
          }
          decoder = new TextDecoder(encoding, { fatal: true });
        }
        if ((encoding === 'utf-8' || encoding === 'gb18030') && view.includes(0)) throw invalid('File contains binary data');
        let decoded;
        try { decoded = decoder.decode(view, { stream: true }); }
        catch {
          const err = invalid(`Large file is not valid ${encoding}`);
          err.decodeFailed = true;
          err.failedEncoding = encoding;
          throw err;
        }
        carry += decoded;
        let start = 0;
        let nl;
        while ((nl = carry.indexOf('\n', start)) !== -1) {
          pushLine(carry.slice(start, nl));
          start = nl + 1;
        }
        carry = start > 0 ? carry.slice(start) : carry;
        endsWithNewline = start > 0 && carry.length === 0;
        if (carry.length > readBytes * 2) carry = clip(carry, readBytes);
      }
      if (decoder) {
        try { carry += decoder.decode(); }
        catch {
          const err = invalid(`Large file is not valid ${encoding}`);
          err.decodeFailed = true;
          err.failedEncoding = encoding;
          throw err;
        }
      }
      if (carry.length > 0 || (!endsWithNewline && lineIndex > 0)) pushLine(carry);
      return { selected, totalLines: lineIndex, sha256: hasher.digest('hex'), encoding };
    };

    let streamed;
    try {
      streamed = await streamDecode(null);
    } catch (error) {
      if (error.decodeFailed && error.failedEncoding === 'utf-8') {
        streamed = await streamDecode('gb18030');
      } else {
        throw error;
      }
    }
    const { selected, totalLines, sha256, encoding } = streamed;
    const end = requestedEnd === null ? totalLines : Math.min(requestedEnd, totalLines);
    return formatReadPage({
      file, lines: selected, lineOffsetBase: offset, offset, stop: Math.min(end, offset + selected.length),
      end, totalLines, sha256, encoding, args,
    });
  } finally {
    await handle.close();
  }
}

function formatReadPage({ file, lines, lineOffsetBase = 0, offset, stop, end, totalLines, sha256, encoding = 'utf-8', args }) {
  const rows = [];
  const rawSelected = [];
  let budget = readBytes - Buffer.byteLength(file) - 512;
  for (let i = offset; i < stop; i++) {
    const lineText = lines[i - lineOffsetBase];
    let row = `${i + 1}: ${lineText}`;
    if (Buffer.byteLength(row) + 1 > budget) {
      if (rows.length) break;
      row = clip(row, Math.max(64, budget - 1));
    }
    rows.push(row);
    rawSelected.push(lineText);
    budget -= Buffer.byteLength(row) + 1;
  }
  const startLine = rows.length ? offset + 1 : 0;
  const endLine = rows.length ? offset + rows.length : 0;
  const next = offset + rows.length;
  const continuation = next < Math.min(end, totalLines)
    ? (args.startLine !== undefined || args.endLine !== undefined
      ? `\nContinue with startLine=${next + 1}${args.endLine === undefined ? '' : ` and endLine=${end}`}.`
      : `\nContinue with offset=${next}.`)
    : '';
  const encTag = encoding && encoding !== 'utf-8' ? ` | encoding=${encoding}` : '';
  return output(
    { kind: 'read', path: file, startLine, endLine, totalLines, sha256, ...(encoding !== 'utf-8' ? { encoding } : {}), content: rawSelected.join('\n') },
    `${clip(file, 4096)} | lines ${startLine}-${endLine} | totalLines=${totalLines} | sha256=${sha256}${encTag}\n${rows.join('\n')}${continuation}`,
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
    const matchLines = [];
    let scan = 0;
    let lineNo = 1;
    let count = 0;
    let pos = first;
    while (pos !== -1) {
      count++;
      if (matchLines.length < 10) {
        for (let i = scan; i < pos; i++) if (normalized.charCodeAt(i) === 10) lineNo++;
        matchLines.push(lineNo);
        scan = pos;
      }
      pos = normalized.indexOf(needle, pos + Math.max(1, needle.length));
    }
    const suffix = count > matchLines.length ? ', ...' : '';
    throw failure(ErrorCode.CONFLICT, `oldText matched ${count} locations (lines ${matchLines.join(', ')}${suffix}); provide more context or set replaceAll=true`);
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

async function atomicWrite(target, data, mode, signal, checkCurrent) {
  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true });
  const temp = path.join(parent, `.workspace-${randomUUID()}.tmp`);
  let tempExists = false;
  try {
    await fs.writeFile(temp, data, { flag: 'wx', mode });
    tempExists = true;
    const deadline = performance.now() + 500;
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      await checkCurrent();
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

async function currentFile(target) {
  try { return await readRegular(target); }
  catch (error) { if (!missing(error)) throw error; }
}

async function mutate(baseDir, name, args, signal) {
  const target = resolvePath(baseDir, args.path);
  const original = await currentFile(target);
  if (!original && name === 'edit') throw failure(ErrorCode.NOT_FOUND, `Path not found: ${args.path}`);
  const digest = file => file ? hash(file.data) : 'absent';
  const beforeHash = digest(original);
  if (args.expectedHash !== undefined) {
    if (typeof args.expectedHash !== 'string' || !/^(?:[0-9a-f]{64}|absent)$/i.test(args.expectedHash)) throw invalid('expectedHash must be a SHA-256 value or "absent"');
    if (args.expectedHash.toLowerCase() !== beforeHash) throw failure(ErrorCode.CONFLICT, 'The file no longer matches expectedHash. Read it again before writing.');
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
  await atomicWrite(target, data, original ? Number(original.stat.mode & 0o777n) : 0o666, signal, async () => {
    if (digest(await currentFile(target)) !== beforeHash) throw failure(ErrorCode.CONFLICT, 'The file changed during the write. Read it again before retrying.');
  });
  const sha256 = hash(data);
  return output(
    { kind: name, path: file, changeKind: creating ? 'add' : 'update', unifiedDiff: diff, sha256 },
    `${creating ? 'Created' : 'Updated'} ${file}`,
  );
}

async function resolveWriteScope(target, project, stateDir) {
  let directory = path.dirname(target);
  for (;;) {
    if (directory === project.cwd) return project;
    try { return await resolveProjectIdentity(directory, { stateDir }); }
    catch (error) {
      const parent = path.dirname(directory);
      if (error.code !== 'ENOENT' || parent === directory) throw error;
      directory = parent;
    }
  }
}

async function entriesIn(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

function spawnRg(args, cwd, signal) {
  const child = spawn('rg', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let killedEarly = false;
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-4096); });
  const onAbort = () => { killedEarly = true; child.kill(); };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const done = new Promise((resolve, reject) => {
    child.once('error', error => {
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.once('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (killedEarly || code === 0 || code === 1) resolve(code ?? 0);
      else reject(Object.assign(new Error(stderr.trim() || `rg exited with code ${code}`), { code: 'RG_FAILED', exitCode: code }));
    });
  });
  done.catch(() => {});
  return {
    child,
    done,
    stopEarly() { killedEarly = true; if (child.exitCode === null) child.kill(); },
  };
}

async function rgListFiles(target, pattern, { includeHidden = false, signal } = {}) {
  if (/[\r\n\0]/.test(pattern)) throw invalid('Glob pattern must fit on one line');
  const rgArgs = ['--files', '--null', '--glob=!.git/**', '--glob=!node_modules/**'];
  if (includeHidden) rgArgs.push('--hidden');
  rgArgs.push(`--glob=${pattern}`, '--', '.');
  const proc = spawnRg(rgArgs, target, signal);
  const files = [];
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let pending = '';
  const addFile = rawPath => {
    const rel = slash(rawPath).replace(/^\.\//, '');
    if (rel) files.push({ fullPath: path.resolve(target, rel), rel });
  };
  try {
    for await (const chunk of proc.child.stdout) {
      signal?.throwIfAborted();
      pending += decoder.decode(chunk, { stream: true });
      let start = 0;
      let end;
      while ((end = pending.indexOf('\0', start)) !== -1) {
        addFile(pending.slice(start, end));
        start = end + 1;
      }
      pending = pending.slice(start);
      if (Buffer.byteLength(pending) > 1024 * 1024) throw invalid('Unbounded filename from file enumeration');
    }
    pending += decoder.decode();
    if (pending) addFile(pending);
    await proc.done;
  } finally {
    proc.stopEarly();
  }
  // Sort by mtime descending so recently modified files surface first.
  const withTime = [];
  for (let i = 0; i < files.length; i += 64) {
    const batch = files.slice(i, i + 64);
    const stats = await Promise.all(batch.map(async item => {
      try { return { ...item, mtimeMs: (await fs.stat(item.fullPath)).mtimeMs }; }
      catch { return null; }
    }));
    for (const entry of stats) if (entry) withTime.push(entry);
  }
  withTime.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.rel.localeCompare(b.rel));
  return withTime;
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
    const pattern = textArg(args.pattern, 'pattern');
    let matchedItems;
    try {
      matchedItems = await rgListFiles(target, pattern, { includeHidden: args.includeHidden === true, signal });
    } catch (error) {
      if (error.code === 'ENOENT') throw failure(ErrorCode.NOT_FOUND, 'ripgrep (rg) is required on Windows for glob list; install ripgrep or configure preferredFileMcp');
      throw error;
    }
    total = matchedItems.length;
    for (const item of matchedItems.slice(offset)) {
      if (page.length >= limit) { nextOffset = offset + page.length; break; }
      const itemPath = displayPath(baseDir, item.fullPath);
      bytes += Buffer.byteLength(item.rel) + 1;
      if (page.length && bytes > pageBytes) { nextOffset = offset + page.length; break; }
      page.push({ name: item.rel, path: itemPath, type: 'file' });
      rows.push(item.rel);
    }
    return output(
      { kind: 'list', path: file, pattern, entries: page, offset, nextOffset, totalEntries: total },
      `${clip(file, 4096)} | pattern=${pattern} | matches=${page.length}${total > page.length ? `/${total}` : ''}\n${rows.join('\n')}${nextOffset === null ? '' : `\nContinue with offset=${nextOffset}.`}`,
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

function utf8ByteOffsetToCharIndex(text, byteOffset) {
  if (!Number.isInteger(byteOffset) || byteOffset <= 0) return 0;
  const buf = Buffer.from(text, 'utf8');
  if (byteOffset >= buf.length) return text.length;
  return buf.subarray(0, byteOffset).toString('utf8').length;
}

function rgText(field) {
  if (!field) return '';
  if (typeof field.text === 'string') return field.text.replace(/\r?\n$/, '');
  if (typeof field.bytes === 'string') return Buffer.from(field.bytes, 'base64').toString('utf8').replace(/\r?\n$/, '');
  return '';
}

async function rgSearch(baseDir, target, stat, args, signal) {
  const pattern = textArg(args.pattern, 'pattern');
  const useRegex = args.regex === true;
  const multiline = args.multiline === true;
  const filesOnly = args.filesOnly === true;
  const countMode = args.count === true && !filesOnly;
  const offset = number(args.offset, 0);
  const limit = number(args.limit, 100, 1);
  const context = Math.min(number(args.context, 0), maxContext);
  const file = displayPath(baseDir, target);
  const rgCwd = stat.isFile() ? path.dirname(target) : target;
  const rgTarget = stat.isFile() ? path.basename(target) : '.';

  const rgArgs = ['--color=never', '--sort=path', '--glob=!.git/**', '--glob=!node_modules/**'];
  if (!useRegex) rgArgs.push('--fixed-strings');
  if (args.ignoreCase === true) rgArgs.push('--ignore-case');
  if (multiline) rgArgs.push('--multiline', '--multiline-dotall');
  if (args.glob !== undefined) {
    const g = textArg(args.glob, 'glob');
    if (/[\r\n\0]/.test(g)) throw invalid('glob must be a single-line pattern');
    rgArgs.push(`--glob=${g}`);
  }
  if (args.type !== undefined) {
    const t = textArg(args.type, 'type');
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(t)) throw invalid('type must be an alphanumeric ripgrep type name');
    rgArgs.push(`--type=${t}`);
  }

  if (filesOnly || countMode) {
    rgArgs.push(filesOnly ? '--files-with-matches' : '--count', '--with-filename', '-e', pattern, '--', rgTarget);
    const proc = spawnRg(rgArgs, rgCwd, signal);
    const matches = [];
    const rows = [];
    let seen = 0;
    let nextOffset = null;
    let bytes = Buffer.byteLength(file) + 512;
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    let carry = '';
    const handleLine = rawLine => {
      const line = rawLine.replace(/\r$/, '');
      if (!line) return false;
      let rawPath = line;
      let countVal;
      if (countMode) {
        const sep = line.lastIndexOf(':');
        if (sep === -1) return false;
        rawPath = line.slice(0, sep);
        countVal = Number(line.slice(sep + 1));
      }
      const resolved = path.resolve(rgCwd, rawPath);
      const matchedPath = displayPath(baseDir, resolved);
      if (seen++ < offset) return false;
      const row = countMode ? `${clip(matchedPath, 4096)}:${countVal}` : clip(matchedPath, 4096);
      bytes += Buffer.byteLength(row) + 1;
      if (matches.length >= limit || (matches.length && bytes > pageBytes)) {
        nextOffset = offset + matches.length;
        return true;
      }
      matches.push(countMode
        ? { path: matchedPath, line: 0, lineNumber: 0, column: 1, count: countVal, content: String(countVal) }
        : { path: matchedPath, line: 1, lineNumber: 1, column: 1, content: '' });
      rows.push(row);
      return false;
    };
    try {
      for await (const chunk of proc.child.stdout) {
        signal?.throwIfAborted();
        carry += decoder.decode(chunk, { stream: true });
        let start = 0;
        let nl;
        let stopped = false;
        while ((nl = carry.indexOf('\n', start)) !== -1) {
          if (handleLine(carry.slice(start, nl))) { stopped = true; break; }
          start = nl + 1;
        }
        carry = carry.slice(start);
        if (stopped) { proc.stopEarly(); break; }
      }
      carry += decoder.decode();
      if (nextOffset === null && carry) handleLine(carry);
      await proc.done;
    } catch (error) {
      if (error.code === 'RG_FAILED' && useRegex) throw invalid(`Invalid regular expression or search error: ${error.message}`);
      throw error;
    } finally {
      proc.stopEarly();
    }
    const outputMode = filesOnly ? 'files_with_matches' : 'count';
    return output(
      { kind: 'search', path: file, offset, nextOffset, matches, outputMode },
      `${clip(file, 4096)} | offset=${offset} | matches=${matches.length}\n${rows.join('\n')}${nextOffset === null ? '' : `\nContinue with offset=${nextOffset}.`}`,
    );
  }

  rgArgs.push('--json');
  if (context > 0) rgArgs.push('-C', String(context));
  rgArgs.push('-e', pattern, '--', rgTarget);
  const proc = spawnRg(rgArgs, rgCwd, signal);
  const matches = [];
  const rows = [];
  let seen = 0;
  let nextOffset = null;
  let bytes = Buffer.byteLength(file) + 512;
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let carry = '';
  let pendingBefore = [];
  let activeFile = null;
  let trailingAfter = 0;

  const flushMatch = data => {
    const rawPath = rgText(data.path);
    const resolved = path.resolve(rgCwd, rawPath);
    const matchedPath = displayPath(baseDir, resolved);
    const line = data.line_number ?? 1;
    const content = rgText(data.lines);
    const rawByteStart = data.submatches?.[0]?.start ?? 0;
    const subStart = utf8ByteOffsetToCharIndex(content, rawByteStart);
    const column = subStart + 1;
    if (seen++ < offset) {
      pendingBefore = [];
      return false;
    }
    const name = clip(matchedPath, 4096);
    const sliceStart = Math.max(0, subStart - 120);
    const matchLine = `${name}:${line}: ${clip((sliceStart ? '…' : '') + content.slice(sliceStart), 4 * 1024)}`;
    const rowLines = context > 0 ? [...pendingBefore, matchLine] : [matchLine];
    pendingBefore = [];
    const block = rowLines.join('\n');
    bytes += Buffer.byteLength(block) + 1;
    if (matches.length >= limit || (matches.length && bytes > pageBytes)) {
      nextOffset = offset + matches.length;
      return true;
    }
    matches.push({ path: matchedPath, line, lineNumber: line, column, content });
    rows.push(block);
    trailingAfter = context;
    return false;
  };

  const handleLine = line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return false; }
    if (frame.type === 'begin') {
      activeFile = rgText(frame.data?.path);
      pendingBefore = [];
      trailingAfter = 0;
    } else if (frame.type === 'context' && context > 0) {
      const rawPath = rgText(frame.data?.path) || activeFile || '';
      const matchedPath = displayPath(baseDir, path.resolve(rgCwd, rawPath));
      const ctxLine = `${clip(matchedPath, 4096)}-${frame.data?.line_number ?? 0}- ${clip(rgText(frame.data?.lines), 512)}`;
      if (trailingAfter > 0 && rows.length > 0) {
        rows[rows.length - 1] += '\n' + ctxLine;
        bytes += Buffer.byteLength(ctxLine) + 1;
        trailingAfter -= 1;
        if (trailingAfter === 0) {
          rows[rows.length - 1] += '\n--';
          bytes += 3;
        }
      } else {
        pendingBefore.push(ctxLine);
        if (pendingBefore.length > context) pendingBefore.shift();
      }
    } else if (frame.type === 'match') {
      if (trailingAfter > 0 && rows.length > 0) {
        rows[rows.length - 1] += '\n--';
        bytes += 3;
        trailingAfter = 0;
      }
      return flushMatch(frame.data);
    }
    return false;
  };

  try {
    for await (const chunk of proc.child.stdout) {
      signal?.throwIfAborted();
      carry += decoder.decode(chunk, { stream: true });
      let start = 0;
      let nl;
      let stopped = false;
      while ((nl = carry.indexOf('\n', start)) !== -1) {
        if (handleLine(carry.slice(start, nl))) { stopped = true; break; }
        start = nl + 1;
      }
      carry = carry.slice(start);
      if (stopped) { proc.stopEarly(); break; }
    }
    carry += decoder.decode();
    if (nextOffset === null && carry.trim()) handleLine(carry);
    await proc.done;
  } catch (error) {
    if (error.code === 'RG_FAILED' && useRegex) throw invalid(`Invalid regular expression or search error: ${error.message}`);
    throw error;
  } finally {
    proc.stopEarly();
  }
  return output(
    { kind: 'search', path: file, offset, nextOffset, matches, outputMode: 'content' },
    `${clip(file, 4096)} | offset=${offset} | matches=${matches.length}\n${rows.join('\n')}${nextOffset === null ? '' : `\nContinue with offset=${nextOffset}.`}`,
  );
}

async function search(baseDir, args, signal) {
  const pattern = textArg(args.pattern, 'pattern');
  const multiline = args.multiline === true;
  if (multiline && args.regex !== true) throw invalid('multiline search requires regex=true');
  if (pattern.includes('\0') || (!multiline && /[\r\n]/.test(pattern))) {
    throw invalid(multiline ? 'Search pattern cannot contain NUL bytes' : 'Search pattern must fit on one line');
  }
  const target = resolvePath(baseDir, args.path ?? '.');
  const stat = await fs.stat(target);
  try {
    return await rgSearch(baseDir, target, stat, args, signal);
  } catch (error) {
    if (error.code === 'ENOENT') throw failure(ErrorCode.NOT_FOUND, 'ripgrep (rg) is required on Windows for search; install ripgrep or configure preferredFileMcp');
    throw error;
  }
}

async function runBatch(baseDir, args, signal, ctx) {
  if (!Array.isArray(args.requests) || args.requests.length < 1 || args.requests.length > maxBatchItems) {
    throw invalid(`batch requires 1 to ${maxBatchItems} requests`);
  }
  const allowed = new Set(['read', 'list', 'search']);
  const results = await Promise.all(args.requests.map(async (item, index) => {
    if (!item || typeof item !== 'object' || !allowed.has(item.tool)) {
      return { index, tool: item?.tool ?? 'unknown', ok: false, error: 'Batch item tool must be read, list, or search' };
    }
    if (ctx?.isSubToolAllowed && !ctx.isSubToolAllowed(item.tool)) {
      return { index, tool: item.tool, ok: false, error: `Workspace tool ${item.tool} is disabled by configuration` };
    }
    const subArgs = item.args && typeof item.args === 'object' && !Array.isArray(item.args) ? item.args : {};
    try {
      let res;
      if (item.tool === 'read') res = await readPage(baseDir, resolvePath(baseDir, subArgs.path), subArgs, signal);
      else if (item.tool === 'list') res = await list(baseDir, subArgs, signal);
      else res = await search(baseDir, subArgs, signal);
      return { index, tool: item.tool, args: subArgs, ok: true, modelResult: res.modelResult, uiEvent: res.uiEvent };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { index, tool: item.tool, args: subArgs, ok: false, error: error.message };
    }
  }));
  const sections = results.map(r => (
    r.ok
      ? `=== [${r.index + 1}] ${r.tool} ===\n${r.modelResult}`
      : `=== [${r.index + 1}] ${r.tool} (error) ===\n${r.error}`
  ));
  return output(
    { kind: 'batch', results: results.map(({ index, tool, ok, error, uiEvent }) => ({ index, tool, ok, ...(error ? { error } : {}), ...(uiEvent ? { uiEvent } : {}) })) },
    sections.join('\n\n'),
    readBytes,
  );
}

async function media(baseDir, args, stageMedia, mediaPaths, signal) {
  if (typeof stageMedia !== 'function') throw invalid('Media staging is unavailable');
  const target = await fs.realpath(resolvePath(baseDir, args.path));
  const { data, ext, note } = await prepareMedia(target, { pages: args.pages, signal });
  signal?.throwIfAborted();
  const sha256 = hash(data);
  const staged = await stageMedia({ sha256, ext, base64: data.toString('base64'), sourcePath: target });
  const remotePath = typeof staged === 'string' ? staged : staged?.remotePath;
  if (typeof remotePath !== 'string' || !remotePath) throw failure(ErrorCode.INTERNAL_ERROR, 'Media staging did not return a remote path');
  mediaPaths.set(remotePath, target);
  return output(
    { kind: 'media', path: target, sourcePath: target, remotePath, sha256, size: data.length },
    `Staged ${remotePath} | ${data.length} bytes | sha256=${sha256}${note ? `\n${note}` : ''}`,
  );
}

export function createWorkspaceTools({ project, stageMedia, directMedia = false, writerRoot }) {
  const mediaPaths = new Map();
  const tools = directMedia ? WORKSPACE_TOOL_DEFS.map(definition => definition.name === 'media' ? {
    ...definition,
    description: 'Inspect a Windows image or PDF and return visual content. A PDF returns text and previews for up to five pages. Pass pages such as "1-5" or "3,8".',
  } : definition) : WORKSPACE_TOOL_DEFS;
  let baseDir;
  return {
    tools,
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
            return await readPage(baseDir, target, args, signal);
          }
          case 'list': return await list(baseDir, args, signal);
          case 'search': return await search(baseDir, args, signal);
          case 'batch': return await runBatch(baseDir, args, signal, ctx);
          case 'edit':
          case 'write': {
            const change = () => mutate(baseDir, toolName, args, signal);
            if (!writerRoot) return await change();
            const scope = await resolveWriteScope(resolvePath(baseDir, args.path), project, writerRoot);
            return await withWriter(writerRoot, scope.writerId ?? scope.projectId, {
              worktreeRoot: scope.worktreeRoot ?? scope.cwd, isCancelled: () => Boolean(signal?.aborted),
            }, change);
          }
          case 'media': {
            if (!directMedia) return await media(baseDir, args, stageMedia, mediaPaths, signal);
            const target = await fs.realpath(resolvePath(baseDir, args.path));
            const { text, images } = await inspectMedia(target, { pages: args.pages, signal });
            return { ...output({ kind: 'media', path: target }, text), modelMedia: images };
          }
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
