import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCode } from '../shared/wire.mjs';
import {
  FASTCTX_TOOL_DEFS,
  createFastctxClient,
  createReadTracker,
  normalizeFastctxArgs,
  resolveLocalPath,
  splitFastctxContent,
} from './fastctx.mjs';
import { resolveProjectIdentity } from './project.mjs';
import { withWriter } from './task-coordination.mjs';

const windows = process.platform === 'win32';
const MAX_EDIT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_DIFF_D = 2048;
const MAX_DIFF_BYTES = 128 * 1024;
const MAX_BATCH_EDITS = 64;
const MAX_AMBIGUOUS_LINES = 10;

const editOperationSchema = {
  type: 'object',
  required: ['oldText', 'newText'],
  properties: {
    oldText: { type: 'string', minLength: 1 },
    newText: { type: 'string' },
    replaceAll: { type: 'boolean' },
  },
  additionalProperties: false,
};

export const WORKSPACE_TOOL_DEFS = [
  ...FASTCTX_TOOL_DEFS,
  {
    name: 'edit',
    uiKind: 'edit',
    description: 'Replace exact text in a file: oldText/newText for one block, or edits[] for several applied all-or-nothing (do not mix). The file must have been read with the read tool first. Preserves the file\'s original encoding, BOM and line endings; an ambiguous oldText reports its line numbers unless replaceAll is true. Returns the new SHA-256.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string' },
        oldText: { type: 'string', minLength: 1 },
        newText: { type: 'string' },
        replaceAll: { type: 'boolean' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH_EDITS,
          items: editOperationSchema,
          description: 'Applied in order; if any fails, none are written.',
        },
        expectedHash: { type: 'string', description: 'SHA-256 the file must currently have.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'write',
    uiKind: 'write',
    description: 'Create a file or overwrite an existing one (read it with the read tool first). Preserves the existing encoding, BOM and line endings. expectedHash="absent" requires the file not to exist yet.',
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string' },
        content: { type: 'string', description: 'Complete file content.' },
        expectedHash: { type: 'string', description: 'SHA-256 the file must currently have, or "absent".' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
];

const failure = (code, message) => Object.assign(new Error(message), { code });
const invalid = message => failure(ErrorCode.INVALID_ARGUMENT, message);
const conflict = message => failure(ErrorCode.CONFLICT, message);
const missing = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
const sha256Hex = data => createHash('sha256').update(data).digest('hex');
const lf = text => text.replaceAll('\r\n', '\n');
const slash = value => value.split(path.sep).join('/');

export function resolvePath(baseDir, input) {
  return resolveLocalPath(baseDir, input);
}

function displayPath(baseDir, target) {
  const rel = path.relative(baseDir, target);
  if (!rel) return '.';
  if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return slash(rel);
  return target;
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

function decodeWritable(data) {
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    const payload = data.subarray(3);
    if (payload.includes(0)) throw invalid('File contains binary data');
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(payload), encoding: 'utf-8', bom: true };
    } catch {
      throw invalid('File is not valid UTF-8');
    }
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    if (data.length >= 4 && data[2] === 0x00 && data[3] === 0x00) {
      throw invalid('UTF-32 files are not supported for direct editing');
    }
    try {
      return { text: new TextDecoder('utf-16le', { fatal: true }).decode(data.subarray(2)), encoding: 'utf-16le', bom: true };
    } catch {
      throw invalid('File is not valid UTF-16LE');
    }
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    try {
      return { text: new TextDecoder('utf-16be', { fatal: true }).decode(data.subarray(2)), encoding: 'utf-16be', bom: true };
    } catch {
      throw invalid('File is not valid UTF-16BE');
    }
  }
  if (data.includes(0)) throw invalid('File contains binary data');
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(data), encoding: 'utf-8', bom: false };
  } catch {
    throw invalid('File is not valid UTF-8 (only UTF-8 and BOM-marked UTF-16LE/UTF-16BE are writable)');
  }
}

function encodeWritable(text, { encoding = 'utf-8', bom = false } = {}) {
  const clean = bom && text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (encoding === 'utf-16le') {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(clean, 'utf16le')]);
  }
  if (encoding === 'utf-16be') {
    const body = Buffer.from(clean, 'utf16le');
    body.swap16();
    return Buffer.concat([Buffer.from([0xfe, 0xff]), body]);
  }
  const body = Buffer.from(clean, 'utf8');
  return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
}

function dominantEol(text) {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const totalLf = (text.match(/\n/g) ?? []).length;
  return crlfCount > totalLf - crlfCount ? '\r\n' : '\n';
}

function splitLinesKeepNewline(text) {
  if (!text.length) return [];
  const normalized = lf(text);
  const out = [];
  let start = 0;
  for (let nl = normalized.indexOf('\n'); nl !== -1; nl = normalized.indexOf('\n', start)) {
    out.push(normalized.slice(start, nl + 1));
    start = nl + 1;
  }
  if (start < normalized.length) out.push(normalized.slice(start));
  return out;
}

// Bounded Myers O(ND) line diff; degrades cleanly to a single trimmed block only past MAX_DIFF_D edits.
function myersDiffRows(before, after) {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let bEnd = before.length;
  let aEnd = after.length;
  while (bEnd > prefix && aEnd > prefix && before[bEnd - 1] === after[aEnd - 1]) {
    bEnd--;
    aEnd--;
  }
  const a = before.slice(prefix, bEnd);
  const b = after.slice(prefix, aEnd);
  const n = a.length;
  const m = b.length;
  const rows = [];
  for (let i = 0; i < prefix; i++) rows.push([' ', before[i]]);

  if (n === 0) {
    for (let j = 0; j < m; j++) rows.push(['+', b[j]]);
  } else if (m === 0) {
    for (let i = 0; i < n; i++) rows.push(['-', a[i]]);
  } else {
    const maxD = Math.min(n + m, MAX_DIFF_D);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;
    for (let d = 0; d <= maxD; d++) {
      trace.push(v.slice(offset - d, offset + d + 1));
      for (let k = -d; k <= d; k += 2) {
        const ki = k + offset;
        let x = (k === -d || (k !== d && v[ki - 1] < v[ki + 1])) ? v[ki + 1] : v[ki - 1] + 1;
        let y = x - k;
        while (x < n && y < m && a[x] === b[y]) { x++; y++; }
        v[ki] = x;
        if (x >= n && y >= m) { foundD = d; break; }
      }
      if (foundD !== -1) break;
    }
    if (foundD === -1) {
      for (let i = 0; i < n; i++) rows.push(['-', a[i]]);
      for (let j = 0; j < m; j++) rows.push(['+', b[j]]);
    } else {
      const mid = [];
      let x = n;
      let y = m;
      for (let d = foundD; d > 0; d--) {
        const snap = trace[d];
        const k = x - y;
        const prevK = (k === -d || (k !== d && snap[k - 1 + d] < snap[k + 1 + d])) ? k + 1 : k - 1;
        const prevX = snap[prevK + d];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) { mid.push([' ', a[--x]]); y--; }
        if (x === prevX) mid.push(['+', b[--y]]);
        else mid.push(['-', a[--x]]);
      }
      while (x > 0 && y > 0) { mid.push([' ', a[--x]]); y--; }
      for (let i = mid.length - 1; i >= 0; i--) rows.push(mid[i]);
    }
  }
  for (let i = bEnd; i < before.length; i++) rows.push([' ', before[i]]);
  return rows;
}

export function buildUnifiedDiff(file, before, after, creating, { maxBytes = MAX_DIFF_BYTES } = {}) {
  const rows = myersDiffRows(splitLinesKeepNewline(before), splitLinesKeepNewline(after));
  let added = 0;
  let removed = 0;
  const hunks = [];
  for (let i = 0; i < rows.length; i++) {
    const op = rows[i][0];
    if (op === ' ') continue;
    if (op === '+') added++;
    else removed++;
    const start = Math.max(0, i - 3);
    const end = Math.min(rows.length, i + 4);
    const last = hunks.at(-1);
    if (last && start <= last.end) last.end = end;
    else hunks.push({ start, end });
  }
  if (!hunks.length) return { diff: '', added: 0, removed: 0, truncated: false };
  const diffPath = prefix => /[\t\r\n"\\]/.test(file) ? JSON.stringify(prefix + file) : prefix + file;
  const parts = [`--- ${creating ? '/dev/null' : diffPath('a/')}\n`, `+++ ${diffPath('b/')}\n`];
  let totalBytes = Buffer.byteLength(parts[0]) + Buffer.byteLength(parts[1]);
  let truncated = false;
  const marker = '... [diff truncated]\n';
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
    const header = `@@ -${oldCount ? oldLine : Math.max(0, oldLine - 1)},${oldCount} +${newCount ? newLine : Math.max(0, newLine - 1)},${newCount} @@\n`;
    const body = hunk.map(([op, line]) => `${op}${line}${line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'}`);
    for (const piece of [header, ...body]) {
      const pieceBytes = Buffer.byteLength(piece);
      if (totalBytes + pieceBytes + marker.length > maxBytes) {
        parts.push(marker);
        truncated = true;
        break;
      }
      parts.push(piece);
      totalBytes += pieceBytes;
    }
    if (truncated) break;
    while (cursor < end) {
      if (rows[cursor][0] !== '+') oldLine++;
      if (rows[cursor][0] !== '-') newLine++;
      cursor++;
    }
  }
  return { diff: parts.join(''), added, removed, truncated };
}

function diagnoseMissingMatch(normalized, needle) {
  const fileLines = normalized.split('\n');
  const needleLines = needle.split('\n');
  if (!needleLines.length) return 'oldText was not found in the file.';

  const findRelaxed = transform => {
    const want = needleLines.map(transform);
    const hits = [];
    for (let i = 0; i <= fileLines.length - want.length; i++) {
      let ok = true;
      for (let j = 0; j < want.length; j++) {
        if (transform(fileLines[i + j]) !== want[j]) { ok = false; break; }
      }
      if (ok) {
        hits.push(i + 1);
        if (hits.length >= 5) break;
      }
    }
    return hits;
  };

  const trailingHits = findRelaxed(line => line.replace(/[ \t]+$/, ''));
  if (trailingHits.length) {
    return `oldText was not found in the file (matches at line ${trailingHits.join(', ')} if trailing whitespace is ignored; call read to verify exact whitespace).`;
  }
  const indentHits = findRelaxed(line => line.trim());
  if (indentHits.length) {
    return `oldText was not found in the file (matches at line ${indentHits.join(', ')} if leading/trailing indentation is ignored; call read to verify exact indentation).`;
  }
  const anchor = needleLines.map(line => line.trim()).find(line => line.length >= 4);
  if (anchor) {
    const anchorHits = [];
    for (let i = 0; i < fileLines.length; i++) {
      if (fileLines[i].includes(anchor)) {
        anchorHits.push(i + 1);
        if (anchorHits.length >= 5) break;
      }
    }
    if (anchorHits.length) {
      return `oldText was not found in the file (closest anchor line(s): ${anchorHits.join(', ')}; call read to verify surrounding lines).`;
    }
  }
  return 'oldText was not found in the file. Call read to inspect the current content.';
}

function applySingleEdit(original, oldText, newText, replaceAll, editLabel) {
  const prefix = editLabel ? `${editLabel}: ` : '';
  const normalized = lf(original);
  const needle = lf(oldText);
  const replacementLf = lf(newText);
  if (needle === replacementLf) {
    throw invalid(`${prefix}newText must differ from oldText (no-op edit rejected).`);
  }
  const first = normalized.indexOf(needle);
  if (first === -1) {
    throw conflict(`${prefix}${diagnoseMissingMatch(normalized, needle)}`);
  }
  if (!replaceAll && normalized.indexOf(needle, first + 1) !== -1) {
    const matchLines = [];
    let scan = 0;
    let lineNo = 1;
    let count = 0;
    let pos = first;
    while (pos !== -1) {
      count++;
      if (matchLines.length < MAX_AMBIGUOUS_LINES) {
        for (let i = scan; i < pos; i++) if (normalized.charCodeAt(i) === 10) lineNo++;
        matchLines.push(lineNo);
        scan = pos;
      }
      pos = normalized.indexOf(needle, pos + Math.max(1, needle.length));
    }
    const suffix = count > matchLines.length ? ', ...' : '';
    throw conflict(`${prefix}oldText matched ${count} locations (lines ${matchLines.join(', ')}${suffix}); provide more context or set replaceAll=true.`);
  }
  const eol = dominantEol(original);
  const replacement = replacementLf.replaceAll('\n', eol);
  const crOffsets = [];
  for (const match of original.matchAll(/\r\n/g)) crOffsets.push(match.index);
  // Matches advance through the text in order, so each CR is counted at most once.
  let skippedCr = 0;
  const toOrig = offset => {
    while (crOffsets[skippedCr] < offset + skippedCr) skippedCr++;
    return offset + skippedCr;
  };
  let out = '';
  let cursor = 0;
  let matchAt = first;
  let replacements = 0;
  while (matchAt !== -1) {
    out += original.slice(toOrig(cursor), toOrig(matchAt)) + replacement;
    cursor = matchAt + needle.length;
    replacements++;
    matchAt = replaceAll ? normalized.indexOf(needle, cursor) : -1;
  }
  return { text: out + original.slice(toOrig(cursor)), replacements };
}

function normalizeEditOps(args) {
  const hasSingle = args.oldText !== undefined || args.newText !== undefined || args.replaceAll !== undefined;
  const hasBatch = args.edits !== undefined;
  if (hasSingle && hasBatch) {
    throw invalid('Pass either oldText/newText or edits[], not both.');
  }
  if (hasBatch) {
    if (!Array.isArray(args.edits) || args.edits.length === 0 || args.edits.length > MAX_BATCH_EDITS) {
      throw invalid(`edits must be an array of 1 to ${MAX_BATCH_EDITS} operations.`);
    }
    return args.edits.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw invalid(`edits[${idx}] must be an object.`);
      }
      if (typeof item.oldText !== 'string' || !item.oldText.length) {
        throw invalid(`edits[${idx}].oldText must be a nonempty string.`);
      }
      if (typeof item.newText !== 'string') {
        throw invalid(`edits[${idx}].newText must be a string.`);
      }
      if (item.replaceAll !== undefined && typeof item.replaceAll !== 'boolean') {
        throw invalid(`edits[${idx}].replaceAll must be a boolean.`);
      }
      return { oldText: item.oldText, newText: item.newText, replaceAll: item.replaceAll === true, label: `edits[${idx}]` };
    });
  }
  if (typeof args.oldText !== 'string' || !args.oldText.length) {
    throw invalid('oldText must be a nonempty string.');
  }
  if (typeof args.newText !== 'string') {
    throw invalid('newText must be a string.');
  }
  if (args.replaceAll !== undefined && typeof args.replaceAll !== 'boolean') {
    throw invalid('replaceAll must be a boolean.');
  }
  return [{ oldText: args.oldText, newText: args.newText, replaceAll: args.replaceAll === true, label: '' }];
}

async function readRegular(file) {
  const handle = await fs.open(file, constants.O_RDONLY | (windows ? 0 : constants.O_NONBLOCK));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw invalid('Path must refer to a regular file.');
    if (stat.size > MAX_EDIT_FILE_BYTES) {
      throw invalid(`File exceeds maximum direct write/edit size (${MAX_EDIT_FILE_BYTES / (1024 * 1024)} MiB).`);
    }
    const data = await handle.readFile();
    return { data, stat };
  } finally {
    await handle.close();
  }
}

async function currentFile(target) {
  try { return await readRegular(target); }
  catch (error) { if (!missing(error)) throw error; }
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
      try {
        await fs.rename(temp, target);
        tempExists = false;
        return;
      } catch (error) {
        if (!windows || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 5 || performance.now() >= deadline) {
          throw error;
        }
        await delay(Math.min(25 * attempt, Math.max(0, deadline - performance.now())), undefined, { signal });
      }
    }
  } finally {
    if (tempExists) await fs.unlink(temp).catch(() => {});
  }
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

// The reply may spell a path differently from the request (short 8.3 names, aliases), so compare real paths.
const batchPathKey = async file => path.normalize(await fs.realpath(file).catch(() => file)).toLowerCase();

// A file that was read has a header like `=== <path> (lines 1-40 of 120) ===`. A failed or missing file has a
// bare `=== <path> ===` header followed by the error text, and a file the reply did not reach has no header.
function parseBatchReadPaths(text) {
  const shown = new Set();
  if (!text) return shown;
  for (const line of text.split(/\r?\n/)) {
    const match = /^===\s+(.+?)\s+\(([^)]*)\)\s+===$/.exec(line.trim());
    if (match && !/^(?:error|failed|skipped)\b/i.test(match[2].trim())) shown.add(match[1].trim());
  }
  return shown;
}

function buildReadUiEvent(baseDir, normalizedArgs, text, media) {
  const lines = text.trimEnd() ? text.trimEnd().split(/\r?\n/) : [];
  if (Array.isArray(normalizedArgs.files)) {
    const paths = normalizedArgs.files.map(item => displayPath(baseDir, item.path));
    return {
      kind: 'read',
      batch: true,
      paths,
      path: paths[0] ?? '.',
      content: text,
      numLines: lines.length,
      mediaCount: media.length,
    };
  }
  const filePath = normalizedArgs.file_path ?? '';
  const startLine = Number.isInteger(normalizedArgs.offset) ? normalizedArgs.offset : 1;
  return {
    kind: 'read',
    path: displayPath(baseDir, filePath),
    filePath,
    content: text,
    startLine,
    numLines: lines.length,
    totalLines: startLine - 1 + lines.length,
    mediaCount: media.length,
  };
}

function buildSearchUiEvent(baseDir, normalizedArgs, text) {
  const lines = text.trimEnd() ? text.trimEnd().split(/\r?\n/) : [];
  const mode = normalizedArgs.output_mode ?? 'files_with_matches';
  const filenames = [...new Set(lines
    .filter(line => line.trim() && !line.startsWith('(Complete') && !line.startsWith('(Partial') && line !== '--')
    .map(line => mode === 'files_with_matches'
      ? line.trim()
      : (!/^\d+[:-]/.test(line) ? /^([A-Za-z]:[\\/].+|[^:\s]+?)(?::\d+|$)/.exec(line)?.[1] : null))
    .filter(Boolean))];
  return {
    kind: 'search',
    path: displayPath(baseDir, normalizedArgs.path ?? baseDir),
    outputMode: mode,
    filenames,
    numFiles: filenames.length,
    content: text,
    numLines: lines.length,
  };
}

function buildGlobUiEvent(baseDir, normalizedArgs, text) {
  const lines = text.trimEnd() ? text.trimEnd().split(/\r?\n/) : [];
  const filenames = lines.filter(line => line.trim() && !line.startsWith('(Complete') && !line.startsWith('(Partial'));
  const truncated = lines.some(line => line.startsWith('(Partial'));
  return {
    kind: 'list',
    path: displayPath(baseDir, normalizedArgs.path ?? baseDir),
    filenames,
    numFiles: filenames.length,
    truncated,
  };
}

export function createWorkspaceTools({
  project,
  writerRoot,
  fastctxClient,
  fastctxPath,
  env = process.env,
  requireReadBeforeWrite = true,
  maxDiffBytes = MAX_DIFF_BYTES,
} = {}) {
  const baseDir = project.cwd;
  const ownsClient = !fastctxClient;
  const client = fastctxClient ?? createFastctxClient({ cwd: baseDir, fastctxPath, env });
  const readTracker = createReadTracker({ baseDir });

  async function mutate(name, args, signal) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw invalid(`${name} arguments must be an object.`);
    }
    const target = resolveLocalPath(baseDir, args.path);
    const original = await currentFile(target);
    if (!original && name === 'edit') {
      throw failure(ErrorCode.NOT_FOUND, `Path not found: ${args.path}`);
    }
    const digest = file => file ? sha256Hex(file.data) : 'absent';
    const beforeHash = digest(original);
    if (args.expectedHash !== undefined) {
      if (typeof args.expectedHash !== 'string' || !/^(?:[0-9a-f]{64}|absent)$/i.test(args.expectedHash)) {
        throw invalid('expectedHash must be a 64-character hex SHA-256 value or "absent".');
      }
      if (args.expectedHash.toLowerCase() !== beforeHash) {
        throw conflict('The file no longer matches expectedHash. Call read again before writing.');
      }
    }
    if (requireReadBeforeWrite && original) {
      await readTracker.checkOverwrite(target);
    }

    const creating = !original;
    let decodedMeta = { encoding: 'utf-8', bom: false };
    let beforeText = '';
    if (original) {
      const decoded = decodeWritable(original.data);
      beforeText = decoded.text;
      decodedMeta = { encoding: decoded.encoding, bom: decoded.bom };
    }

    let afterText;
    let totalReplacements = 0;
    let editCount = 0;
    if (name === 'edit') {
      const ops = normalizeEditOps(args);
      editCount = ops.length;
      let working = beforeText;
      for (const op of ops) {
        const step = applySingleEdit(working, op.oldText, op.newText, op.replaceAll, ops.length > 1 ? op.label : '');
        working = step.text;
        totalReplacements += step.replacements;
      }
      afterText = working;
    } else {
      if (typeof args.content !== 'string') throw invalid('content must be a string.');
      afterText = args.content;
      if (original && !afterText.includes('\r\n') && dominantEol(beforeText) === '\r\n') {
        afterText = afterText.replaceAll('\n', '\r\n');
      }
    }

    const data = encodeWritable(afterText, decodedMeta);
    if (data.length > MAX_EDIT_FILE_BYTES) {
      throw invalid(`Result exceeds maximum direct write/edit size (${MAX_EDIT_FILE_BYTES / (1024 * 1024)} MiB).`);
    }
    const file = displayPath(baseDir, target);
    const { diff, added, removed, truncated } = buildUnifiedDiff(file, beforeText, afterText, creating, { maxBytes: maxDiffBytes });

    await atomicWrite(target, data, original ? Number(original.stat.mode & 0o777) : 0o666, signal, async () => {
      if (digest(await currentFile(target)) !== beforeHash) {
        throw conflict('The file changed during the write. Call read again before retrying.');
      }
    });

    await readTracker.recordMutation(target);
    const sha256 = sha256Hex(data);
    const encNote = decodedMeta.encoding !== 'utf-8' ? `, encoding=${decodedMeta.encoding}` : '';
    const lineCount = splitLinesKeepNewline(afterText).length;
    const summary = creating
      ? `Created ${file} (${lineCount} lines, sha256=${sha256})`
      : name === 'edit'
        ? `Updated ${file} (+${added} -${removed}, ${editCount === 1 ? `${totalReplacements} replacement${totalReplacements === 1 ? '' : 's'}` : `${editCount} edits, ${totalReplacements} replacements`}${encNote}, sha256=${sha256})`
        : `Updated ${file} (+${added} -${removed}${encNote}, sha256=${sha256})`;

    return {
      modelResult: summary,
      uiEvent: { kind: name, path: file, changeKind: creating ? 'add' : 'update', unifiedDiff: diff, diffTruncated: truncated, sha256 },
    };
  }

  async function runFastctx(name, rawArgs, signal) {
    const normalized = normalizeFastctxArgs(baseDir, name, rawArgs);
    let singleSnap = null;
    let batchSnaps = null;
    if (name === 'read') {
      if (Array.isArray(normalized.files)) {
        batchSnaps = await Promise.all(normalized.files.map(item =>
          item?.path ? readTracker.snapshot(item.path).catch(() => null) : Promise.resolve(null),
        ));
      } else if (typeof normalized.file_path === 'string') {
        singleSnap = await readTracker.snapshot(normalized.file_path).catch(() => null);
      }
    }

    const result = await client.callTool(name, normalized, { signal });
    const { isError, text, media, rawContent } = splitFastctxContent(result);

    if (name === 'read' && !isError) {
      if (singleSnap) {
        await readTracker.recordRead(normalized.file_path, singleSnap).catch(() => {});
      } else if (batchSnaps) {
        // Only files whose content section appears in the reply count as read. Files skipped by pagination
        // ("Partial: n of m files processed"), failed files and missing files have no successful header.
        const shown = new Set(await Promise.all([...parseBatchReadPaths(text)].map(batchPathKey)));
        await Promise.all(batchSnaps.map(async (snap, index) => {
          const requested = normalized.files[index]?.path;
          if (!snap || typeof requested !== 'string' || !shown.has(await batchPathKey(requested))) return;
          await readTracker.recordRead(snap.resolved, snap).catch(() => {});
        }));
      }
    }

    const uiEvent = name === 'read'
      ? buildReadUiEvent(baseDir, normalized, text, media)
      : name === 'grep'
        ? buildSearchUiEvent(baseDir, normalized, text)
        : buildGlobUiEvent(baseDir, normalized, text);

    return {
      modelResult: text,
      modelMedia: media,
      modelContent: rawContent.length ? rawContent : [{ type: 'text', text }],
      isError,
      uiEvent,
    };
  }

  return {
    tools: WORKSPACE_TOOL_DEFS,
    readTracker,
    async ready() { await client.ensureReady?.(); },
    async execute(name, args = {}, { signal } = {}) {
      signal?.throwIfAborted();
      if (name === 'read' || name === 'grep' || name === 'glob') {
        return await runFastctx(name, args, signal);
      }
      if (name === 'edit' || name === 'write') {
        const change = () => mutate(name, args, signal);
        if (!writerRoot) return await change();
        const target = resolveLocalPath(baseDir, args?.path);
        const scope = await resolveWriteScope(target, project, writerRoot);
        return await withWriter(writerRoot, scope.writerId ?? scope.projectId, {
          worktreeRoot: scope.worktreeRoot ?? scope.cwd,
          isCancelled: () => Boolean(signal?.aborted),
        }, change);
      }
      throw invalid(`Unknown workspace tool: ${name}`);
    },
    async close() {
      if (ownsClient) await client.close();
    },
  };
}
