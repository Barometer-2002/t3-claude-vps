import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const tools = { Edit: 'edit', Write: 'write', Read: 'read', Glob: 'glob', Grep: 'grep' };
// A path-scoped native rule governs every workspace tool that reads (or writes) the same files.
const scopedRuleTools = { Edit: ['edit', 'write'], Write: ['write'], Read: ['read', 'grep', 'glob'], Glob: ['glob'], Grep: ['grep'] };
const legacyWorkspaceTools = { list: 'glob', search: 'grep', media: 'read' };
const categories = ['allow', 'ask', 'deny'];
const maxFileBytes = 256 * 1024;
const maxTotalBytes = 2 * 1024 * 1024;
const maxFiles = 200;

async function directory(cwd) {
  const real = await fs.realpath(cwd);
  if (!(await fs.stat(real)).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
  return real;
}

function ancestors(dir) {
  const result = [];
  for (;;) {
    result.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) return result.reverse();
    dir = parent;
  }
}

async function exists(file) {
  try { await fs.access(file); return true; }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
}

export async function resolveProjectIdentity(cwd, { stateDir } = {}) {
  const realCwd = await directory(cwd);
  if (!stateDir) throw new Error('stateDir is required');
  await fs.mkdir(stateDir, { recursive: true });
  const file = path.join(stateDir, 'machine-id');
  try { await fs.writeFile(file, randomUUID(), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const machineId = (await fs.readFile(file, 'utf8')).trim();
  if (!machineId) throw new Error('machine-id is empty');
  const key = realCwd.replace(/[\\/]+$/, '').toLowerCase();
  const projectId = createHash('sha256').update(`${machineId}\n${key}`).digest('hex');
  let worktreeRoot = null;
  for (const dir of ancestors(realCwd).reverse()) {
    if (await exists(path.join(dir, '.git'))) { worktreeRoot = dir; break; }
  }
  const writerId = worktreeRoot ? createHash('sha256').update(`${machineId}\n${worktreeRoot.toLowerCase()}`).digest('hex') : projectId;
  return { machineId, machine: os.hostname(), projectId, writerId, cwd: realCwd, worktreeRoot, name: path.basename(realCwd) };
}

// `localFileRules` is set when the front end can ask per call: path-scoped file rules are then evaluated on
// Windows only. Otherwise the whole tool needs approval on the VPS, so that a rule is never lost.
export function migratePermissions(rawPermissions = {}, { localFileRules = false } = {}) {
  const permissions = { allow: [], ask: [], deny: [] };
  const notices = [];
  let scopedBash = false;
  for (const category of categories) {
    for (const rule of Array.isArray(rawPermissions?.[category]) ? rawPermissions[category] : []) {
      if (typeof rule !== 'string') continue;
      const legacy = /^mcp__windows[-_]workspace__(list|search|media)(\([\s\S]*\))?$/.exec(rule);
      if (legacy) {
        const mapped = `mcp__windows-workspace__${legacyWorkspaceTools[legacy[1]]}`;
        if (legacy[2] === undefined) permissions[category].push(mapped);
        else if (category === 'allow') notices.push(`Dropped scoped allow rule ${rule}; MCP permissions match by tool name.`);
        else {
          permissions.ask.push(mapped);
          notices.push(`Scoped ${category} rule ${rule} requires approval for ${mapped}.`);
        }
        continue;
      }
      const legacyRun = /^mcp__windows[-_]workspace__run(\([\s\S]*\))?$/.exec(rule);
      if (legacyRun) {
        if (legacyRun[1] === undefined) permissions[category].push('Bash');
        else {
          scopedBash = true;
          notices.push('Scoped Bash permission rules are evaluated on Windows.');
        }
        continue;
      }
      const match = /^([A-Za-z]+)(?:\(([\s\S]*)\))?$/.exec(rule);
      if (match?.[1] === 'Bash') {
        if (match[2] === undefined) permissions[category].push('Bash');
        else {
          scopedBash = true;
          notices.push('Scoped Bash permission rules are evaluated on Windows.');
        }
        continue;
      }
      if (!match || !Object.hasOwn(tools, match[1])) { permissions[category].push(rule); continue; }
      const mapped = `mcp__windows-workspace__${tools[match[1]]}`;
      if (match[2] === undefined) permissions[category].push(mapped);
      else if (category === 'allow') notices.push(`Dropped scoped allow rule ${rule}; MCP permissions match by tool name.`);
      else if (localFileRules) notices.push(`Scoped ${category} rule ${rule} is evaluated on Windows.`);
      else {
        const governed = scopedRuleTools[match[1]].map(name => `mcp__windows-workspace__${name}`);
        permissions.ask.push(...governed);
        notices.push(`Scoped ${category} rule ${rule} requires approval for ${governed.join(', ')}.`);
      }
    }
  }
  if (scopedBash) permissions.ask.push('Bash');
  for (const category of categories) permissions[category] = [...new Set(permissions[category])];
  return { permissions, notices };
}

function parseScalar(raw) {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value.replace(/\s+#.*$/, '').trim();
}

// Permissive frontmatter reader: extracts common top-level fields and never throws on complex YAML.
function frontmatter(text) {
  const clean = text.replace(/^\uFEFF/, '');
  if (!/^---\s*\r?\n/.test(clean)) return { attributes: {}, body: clean };
  const lines = clean.split(/\r?\n/);
  const end = lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line));
  if (end < 0) return { attributes: {}, body: clean };
  const attributes = {};
  let listKey;
  let blockKey;
  let blockStyle;
  for (const line of lines.slice(1, end)) {
    if (blockKey && !line.trim()) continue;
    if (blockKey && /^\s+/.test(line)) {
      attributes[blockKey] += (attributes[blockKey] ? (blockStyle === '>' ? ' ' : '\n') : '') + line.trim();
      continue;
    }
    blockKey = undefined;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const item = /^\s+-\s+(.+)$/.exec(line);
    if (item && listKey) { attributes[listKey].push(parseScalar(item[1])); continue; }
    const match = /^([A-Za-z0-9_-]+):(?:\s+(.*))?\s*$/.exec(line);
    if (!match) { listKey = undefined; continue; }
    const [, key, rest = ''] = match;
    const value = rest.trim();
    listKey = undefined;
    // Block scalar header: > or | with optional chomping (+/-) and indentation indicators.
    const block = /^([>|])(?:[+-]\d?|\d[+-]?)?(?:\s+#.*)?$/.exec(value);
    if (block) { blockKey = key; blockStyle = block[1]; attributes[key] = ''; }
    else if (!value) { attributes[key] = []; listKey = key; }
    else if (value.startsWith('[') && value.endsWith(']')) {
      attributes[key] = value.slice(1, -1).split(/,(?=(?:[^"']*["'][^"']*["'])*[^"']*$)/).map(parseScalar).filter(v => v !== '');
    } else attributes[key] = parseScalar(value);
  }
  return { attributes, body: lines.slice(end + 1).join('\n') };
}

function snapshotReader(notices) {
  let bytes = 0;
  let count = 0;

  return async function readOptionalText(file) {
    let data;
    try { data = await fs.readFile(file); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
    if (data.length > maxFileBytes || bytes + data.length > maxTotalBytes || count >= maxFiles) {
      notices.push(`Skipped ${file} (snapshot budget reached).`);
      return null;
    }
    bytes += data.length;
    count++;
    return data.toString('utf8');
  };
}

function ruleReader(homeDir, notices, readOptionalText) {
  const rules = [];
  const seen = new Set();
  const parsedFiles = new Map();
  async function readRule(file, scope, inherited = [], stack = []) {
    if (stack.length > 5) { notices.push(`Skipped rule import deeper than 5: ${file}`); return; }
    let real;
    try { real = await fs.realpath(file); }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return; throw error; }
    if (stack.includes(real)) { notices.push(`Rule import cycle skipped: ${file}`); return; }
    if (!parsedFiles.has(real)) {
      const text = await readOptionalText(real);
      parsedFiles.set(real, text === null ? null : frontmatter(text));
    }
    const parsed = parsedFiles.get(real);
    if (!parsed) return;
    const declared = [].concat(parsed.attributes.paths ?? []);
    if (declared.some(pattern => typeof pattern !== 'string')) {
      notices.push(`Skipped invalid rule paths: ${file}`);
      return;
    }
    const paths = declared.map(pattern => pattern.trim()).filter(Boolean);
    // A rule imported by a scoped rule retains the importing rule's restrictions.
    const pathFilters = paths.length ? [...inherited, paths] : inherited;
    const key = JSON.stringify([real, scope, pathFilters]);
    if (seen.has(key)) return;
    seen.add(key);
    rules.push({ path: real, scope, pathFilters, ...parsed });
    const next = [...stack, real];
    for (const match of parsed.body.matchAll(/(?:^|\s)@([^\s`]+\.md)(?=$|\s|[),;])/gm)) {
      const imported = match[1].startsWith('~/') ? path.join(homeDir, match[1].slice(2)) : path.resolve(path.dirname(real), match[1]);
      if (!await exists(imported)) { notices.push(`Rule import not found: ${imported}`); continue; }
      await readRule(imported, scope, pathFilters, next);
    }
  }
  return { rules, readRule };
}

async function markdownFiles(dir, recursive = false) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []; throw error; }
  const result = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (recursive && entry.isDirectory()) result.push(...await markdownFiles(file, true));
    else if (entry.isFile() && entry.name.endsWith('.md')) result.push(file);
  }
  return result;
}

async function readRuleDirectory(root, scope, readRule, includeRootRules = true) {
  if (includeRootRules) {
    for (const name of ['CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md']) {
      await readRule(path.join(root, name), root);
    }
  }
  await readRule(path.join(root, '.claude', 'CLAUDE.md'), scope);
  for (const file of await markdownFiles(path.join(root, '.claude', 'rules'), true)) await readRule(file, scope);
}

export async function loadDirectoryRules(dir, { homeDir = os.homedir() } = {}) {
  const notices = [];
  const { rules, readRule } = ruleReader(homeDir, notices, snapshotReader(notices));
  await readRuleDirectory(dir, dir, readRule);
  return { rules, notices };
}

export async function loadProjectSnapshot(cwd, { homeDir = os.homedir(), rulesOnly = false } = {}) {
  const realCwd = await directory(cwd);
  const notices = [];
  const skills = [];
  const commands = [];
  const agents = [];
  const rawPermissions = { allow: [], ask: [], deny: [] };
  let defaultMode;
  const readOptionalText = snapshotReader(notices);
  const { rules, readRule } = ruleReader(homeDir, notices, readOptionalText);

  async function catalog(file, kind, target) {
    const text = await readOptionalText(file);
    if (text === null) return;
    const { attributes } = frontmatter(text);
    const name = typeof attributes.name === 'string' && attributes.name
      || (kind === 'skill' ? path.basename(path.dirname(file)) : path.basename(file, '.md'));
    target.push({ name, path: file, ...attributes });
  }

  const home = await fs.realpath(homeDir).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return path.resolve(homeDir);
    throw error;
  });
  const dirs = ancestors(realCwd);
  const roots = [...new Set([home, ...dirs])];
  for (const root of roots) {
    const isProjectDir = dirs.includes(root);
    await readRuleDirectory(root, root === home ? realCwd : root, readRule, isProjectDir);
    if (rulesOnly) continue;
    const claude = path.join(root, '.claude');
    let skillDirs = [];
    try { skillDirs = await fs.readdir(path.join(claude, 'skills'), { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    for (const entry of skillDirs.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const file = path.join(claude, 'skills', entry.name, 'SKILL.md');
        // A dangling or unreadable link (junction, symlink) must not stop the whole session.
        const present = await exists(file).catch(error => {
          notices.push(`Skipped unreadable skill ${file} (${error.code ?? 'error'}).`);
          return false;
        });
        if (present) await catalog(file, 'skill', skills);
      }
    }
    for (const file of await markdownFiles(path.join(claude, 'commands'))) await catalog(file, 'command', commands);
    for (const file of await markdownFiles(path.join(claude, 'agents'))) await catalog(file, 'agent', agents);
    for (const name of ['settings.json', 'settings.local.json']) {
      const file = path.join(claude, name);
      const text = await readOptionalText(file);
      if (text === null) continue;
      let settings;
      try { settings = JSON.parse(text.replace(/^\uFEFF/, '')); }
      catch { notices.push(`Skipped invalid JSON settings: ${file}`); continue; }
      if (typeof settings?.permissions?.defaultMode === 'string') defaultMode = settings.permissions.defaultMode;
      for (const category of categories) {
        if (Array.isArray(settings?.permissions?.[category])) rawPermissions[category].push(...settings.permissions[category]);
      }
    }
  }

  const migrated = migratePermissions(rawPermissions);
  notices.push(...migrated.notices);
  return { rules, skills, commands, agents, notices, rawPermissions, defaultMode, forwardedSettings: { permissions: migrated.permissions } };
}
