import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const tools = { Bash: 'run', Edit: 'edit', Write: 'write', Read: 'read', Glob: 'list', Grep: 'search' };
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
  try { await fs.access(file); return true; } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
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
  return { machineId, machine: os.hostname(), projectId, cwd: realCwd, worktreeRoot, name: path.basename(realCwd) };
}

export function migratePermissions(rawPermissions = {}) {
  const permissions = { allow: [], ask: [], deny: [] };
  const notices = [];
  for (const category of categories) {
    for (const rule of Array.isArray(rawPermissions?.[category]) ? rawPermissions[category] : []) {
      if (typeof rule !== 'string') continue;
      const match = /^([A-Za-z]+)(?:\(([\s\S]*)\))?$/.exec(rule);
      if (!match || !Object.hasOwn(tools, match[1])) { permissions[category].push(rule); continue; }
      const mapped = `mcp__windows-workspace__${tools[match[1]]}`;
      if (match[2] === undefined) permissions[category].push(mapped);
      else if (category === 'allow') notices.push(`Dropped scoped allow rule ${rule}; it cannot safely be mapped.`);
      else {
        permissions.ask.push(mapped);
        notices.push(`Scoped ${category} rule ${rule} requires approval for ${mapped}.`);
      }
    }
  }
  for (const category of categories) permissions[category] = [...new Set(permissions[category])];
  return { permissions, notices };
}

// Deliberately small YAML subset: scalars, inline arrays and indented scalar lists.
function scalar(value) {
  value = value.trim();
  if (value.startsWith('"') && value.endsWith('"')) { try { return JSON.parse(value); } catch { throw new Error('Invalid quoted frontmatter scalar'); } }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value.replace(/\s+#.*$/, '').trim();
}
function splitInline(value) {
  const parts = []; let start = 0; let quote = null;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quote === '"' && c === '\\') { i++; continue; }
    if (quote === "'" && c === "'" && value[i + 1] === "'") { i++; continue; }
    if (quote && c === quote) quote = null;
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else if (!quote && c === ',') { parts.push(scalar(value.slice(start, i))); start = i + 1; }
  }
  if (quote) throw new Error('Unclosed frontmatter quote');
  if (value.slice(start).trim()) parts.push(scalar(value.slice(start)));
  return parts;
}
function frontmatter(text) {
  if (!/^---\s*\r?\n/.test(text)) return { attributes: {}, body: text };
  const lines = text.split(/\r?\n/); const end = lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line));
  if (end < 0) throw new Error('Unclosed frontmatter');
  const attributes = {}; let listKey; let blockKey; let blockStyle;
  for (const line of lines.slice(1, end)) {
    if (blockKey && /^\s+/.test(line)) {
      attributes[blockKey] += (attributes[blockKey] ? (blockStyle === '>' ? ' ' : '\n') : '') + line.trim();
      continue;
    }
    blockKey = undefined;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const item = /^\s+-\s+(.+)$/.exec(line);
    if (item && listKey) { attributes[listKey].push(scalar(item[1])); continue; }
    const match = /^([\w-]+):(?:\s+(.*))?\s*$/.exec(line);
    if (!match) throw new Error(`Unsupported frontmatter: ${line}`);
    const value = (match[2] ?? '').trim(); listKey = undefined;
    if (value === '>' || value === '|') { blockKey = match[1]; blockStyle = value; attributes[blockKey] = ''; }
    else if (!value) { attributes[match[1]] = []; listKey = match[1]; }
    else if (value.startsWith('[') && value.endsWith(']')) attributes[match[1]] = splitInline(value.slice(1, -1));
    else attributes[match[1]] = scalar(value);
  }
  return { attributes, body: lines.slice(end + 1).join('\n') };
}

export async function loadProjectSnapshot(cwd, { homeDir = os.homedir(), stateDir } = {}) {
  const realCwd = await directory(cwd);
  const notices = []; const rules = []; const skills = []; const commands = []; const agents = [];
  const hooks = []; const rawPermissions = { allow: [], ask: [], deny: [] };
  const seen = new Set(); let bytes = 0; let count = 0;
  async function read(file) {
    const data = await fs.readFile(file);
    if (data.length > maxFileBytes || (bytes += data.length) > maxTotalBytes || ++count > maxFiles) throw new Error('Project snapshot size or file count limit exceeded');
    return data.toString('utf8');
  }
  async function readRule(file, depth = 0, stack = new Set()) {
    if (depth > 5) throw new Error(`Rule import depth exceeds 5: ${file}`);
    if (!await exists(file)) return;
    const real = await fs.realpath(file);
    if (stack.has(real)) { notices.push(`Rule import cycle skipped: ${file}`); return; }
    if (seen.has(real)) return;
    seen.add(real);
    const parsed = frontmatter(await read(real));
    rules.push({ path: real, ...parsed });
    const next = new Set(stack); next.add(real);
    const imports = /(?:^|\s)@([^\s`]+\.md)(?=$|\s|[),;])/gm;
    for (const match of parsed.body.matchAll(imports)) {
      const imported = match[1].startsWith('~/') ? path.join(homeDir, match[1].slice(2)) : path.resolve(path.dirname(real), match[1]);
      if (!await exists(imported)) { notices.push(`Rule import not found: ${imported}`); continue; }
      await readRule(imported, depth + 1, next);
    }
  }
  async function files(dir, recursive = false) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []; throw error; }
    const result = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      if (recursive && entry.isDirectory()) result.push(...await files(file, true));
      else if (entry.isFile() && entry.name.endsWith('.md')) result.push(file);
    }
    return result;
  }
  async function catalog(file, kind, target) {
    let attributes = {};
    try {
      ({ attributes } = frontmatter(await read(file)));
    } catch (err) {
      notices.push(`Skipped invalid ${kind} frontmatter (${file}): ${err.message}`);
      return;
    }
    const name = typeof attributes.name === 'string' && attributes.name || (kind === 'skill' ? path.basename(path.dirname(file)) : path.basename(file, '.md'));
    target.push({ name, path: file, ...attributes });
    if (kind === 'agent') {
      const agentTools = Array.isArray(attributes.tools) ? attributes.tools : String(attributes.tools ?? '').split(',');
      if (agentTools.some(item => /^(Read|Edit|Bash)$/.test(String(item).trim()))) notices.push(`Agent ${name} declares native workspace tools; VPS tools differ.`);
    }
  }
  const roots = [...new Set([path.resolve(homeDir), ...ancestors(realCwd)])];
  for (const root of roots) {
    const claude = path.join(root, '.claude');
    // Home's top-level files are not project instructions unless home is an ancestor.
    if (root !== path.resolve(homeDir) || ancestors(realCwd).includes(root)) {
      for (const name of ['CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md']) await readRule(path.join(root, name));
    }
    await readRule(path.join(claude, 'CLAUDE.md'));
    for (const file of await files(path.join(claude, 'rules'), true)) await readRule(file);
    let skillDirs = [];
    try { skillDirs = await fs.readdir(path.join(claude, 'skills'), { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    for (const entry of skillDirs.sort((a, b) => a.name.localeCompare(b.name))) if (entry.isDirectory()) {
      const file = path.join(claude, 'skills', entry.name, 'SKILL.md');
      if (await exists(file)) await catalog(file, 'skill', skills);
    }
    for (const file of await files(path.join(claude, 'commands'))) await catalog(file, 'command', commands);
    for (const file of await files(path.join(claude, 'agents'))) await catalog(file, 'agent', agents);
    for (const name of ['settings.json', 'settings.local.json']) {
      const file = path.join(claude, name);
      if (!await exists(file)) continue;
      const settings = JSON.parse(await read(file));
      for (const category of categories) if (Array.isArray(settings.permissions?.[category])) rawPermissions[category].push(...settings.permissions[category]);
      if (settings.hooks && typeof settings.hooks === 'object') hooks.push({ path: file, hooks: settings.hooks });
    }
  }
  const migrated = migratePermissions(rawPermissions); notices.push(...migrated.notices);
  const index = [ ['Skills', skills], ['Commands', commands], ['Agents', agents] ].filter(([, values]) => values.length).map(([label, values]) => `${label}: ${values.map(item => `${item.name}${item.description ? ` — ${item.description}` : ''}`).join('; ')}`).join('\n');
  const systemPromptAdditions = [ ...rules.map(rule => `# ${rule.path}${rule.attributes.paths ? ` (paths: ${[].concat(rule.attributes.paths).join(', ')})` : ''}\n${rule.body}`), index, notices.length ? `Migration notices:\n${notices.join('\n')}` : '' ].filter(Boolean).join('\n\n');
  return { rules, skills, commands, agents, hooks, notices, systemPromptAdditions, forwardedSettings: { permissions: migrated.permissions } };
}
