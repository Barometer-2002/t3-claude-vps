import fs from 'node:fs/promises';
import path from 'node:path';
import { loadDirectoryRules, loadProjectSnapshot } from './project.mjs';
import { globToRegExp, resolvePath } from './workspace.mjs';

const normalizePrompt = text => text.replaceAll('\r\n', '\n').trimEnd();
const workspaceFileTool = /^mcp__windows[-_]workspace__(read|edit|write|media)$/;

export function joinPromptSections(sections) {
  return [...new Set(sections.filter(section => section?.trim()).map(normalizePrompt))].join('\n\n');
}

function containsPromptSection(prompt, section) {
  return `\n\n${prompt}\n\n`.includes(`\n\n${section}\n\n`);
}

export function mergeInitializePrompt(sections, hostPrompt) {
  const startup = joinPromptSections(sections);
  const host = normalizePrompt(hostPrompt);
  if (!host || containsPromptSection(startup, host)) return startup;
  return joinPromptSections([
    ...sections.filter(section => section?.trim() && !containsPromptSection(host, normalizePrompt(section))),
    host,
  ]);
}

function ruleSections(rules) {
  return rules.map(rule => {
    const filters = rule.pathFilters?.map(group => group.join(', ')).join(' and ');
    const scope = rule.scoped ? ` (directory: ${rule.scope}${filters ? `, paths: ${filters}` : ''})` : '';
    return `# ${rule.path}${scope}\n${rule.body}`;
  });
}

const globalRules = rules => rules.filter(rule => !rule.pathFilters?.length);

function relativeTo(root, target) {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join('/');
}

function matchesRule(rule, file) {
  const relative = relativeTo(rule.scope, file);
  if (relative === null) return false;
  return rule.pathFilters.every(group => group.some(pattern => {
    const glob = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
    if (!path.posix.matchesGlob) return globToRegExp(glob).test(relative);
    return process.platform === 'win32'
      ? path.posix.matchesGlob(relative.toLowerCase(), glob.toLowerCase())
      : path.posix.matchesGlob(relative, glob);
  }));
}

async function resolveRuleTarget(file) {
  try { return await fs.realpath(file); }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    const parent = path.dirname(file);
    return parent === file ? file : path.join(await resolveRuleTarget(parent), path.basename(file));
  }
}

function contextOutput(event, text) {
  return text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : {};
}

export function createProjectRuleContext({ cwd, homeDir, snapshot, onNotice = () => {} }) {
  let rules = snapshot.rules;
  let started = false;
  const directories = new Map();
  const loaded = new Map();
  const toolMessages = new Map();

  function directoryRules(dir) {
    if (!directories.has(dir)) directories.set(dir, loadDirectoryRules(dir, { homeDir }).then(result => {
      for (const notice of result.notices) onNotice(notice);
      return result.rules;
    }).catch(error => {
      directories.delete(dir);
      throw error;
    }));
    return directories.get(dir);
  }

  async function applicableRules(file) {
    if (relativeTo(cwd, file) === null) return [];
    const ancestors = [];
    for (let dir = path.dirname(file); relativeTo(cwd, dir); dir = path.dirname(dir)) ancestors.unshift(dir);
    const nested = await Promise.all(ancestors.map(directoryRules));
    return [...rules.filter(rule => rule.pathFilters.length), ...nested.flat()].filter(rule => matchesRule(rule, file));
  }

  return {
    observe(message) {
      if (message.type === 'result') toolMessages.clear();
      if (message.type !== 'assistant' || !Array.isArray(message.message?.content)) return;
      const batch = message.message.id ?? message.uuid;
      const scope = message.parent_tool_use_id ?? '';
      for (const block of message.message.content) {
        if (block?.type === 'tool_use' && workspaceFileTool.test(block.name)) toolMessages.set(block.id, { batch, scope });
      }
    },
    start() {
      if (started) return {};
      started = true;
      return contextOutput('UserPromptSubmit', joinPromptSections(ruleSections(globalRules(rules))));
    },
    async refresh({ source }) {
      if (source !== 'compact' && source !== 'clear') return {};
      const current = await loadProjectSnapshot(cwd, { homeDir, rulesOnly: true });
      for (const notice of current.notices) onNotice(notice);
      const updated = globalRules(current.rules);
      const paths = new Set(updated.map(rule => rule.path));
      const removed = source === 'compact' ? globalRules(rules).filter(rule => !paths.has(rule.path)).map(rule => rule.path) : [];
      rules = current.rules;
      directories.clear();
      loaded.clear();
      toolMessages.clear();
      started = true;
      return contextOutput('SessionStart', joinPromptSections([
        ...ruleSections(updated), removed.length ? `Removed Windows rules:\n${removed.join('\n')}` : '',
      ]));
    },
    async beforeTool(input) {
      const kind = workspaceFileTool.exec(input.tool_name)?.[1];
      if (!kind) return {};
      let requested;
      try { requested = resolvePath(cwd, input.tool_input?.path); }
      catch { return {}; } // The workspace tool reports its usual validation error.
      const file = await resolveRuleTarget(requested);
      const matching = await applicableRules(file);
      if (!matching.length) return {};
      const context = toolMessages.get(input.tool_use_id);
      const scope = context?.scope ?? input.agent_id ?? '';
      const batch = context?.batch;
      const previous = loaded.get(scope) ?? new Map();
      loaded.set(scope, previous);
      const added = [];
      let waiting = false;
      for (const rule of matching) {
        const key = rule.path + '\0' + rule.scope;
        if (!previous.has(key)) {
          added.push({ ...rule, scoped: true });
          previous.set(key, batch);
          waiting = true;
        } else if (batch !== undefined && previous.get(key) === batch) {
          waiting = true;
        }
      }
      const output = contextOutput('PreToolUse', joinPromptSections(ruleSections(added)));
      // Sibling tool calls from one response were planned before the new rules arrived.
      if (waiting && (kind === 'write' || kind === 'edit')) {
        output.hookSpecificOutput = {
          hookEventName: 'PreToolUse', ...output.hookSpecificOutput,
          permissionDecision: 'deny',
          permissionDecisionReason: 'Apply the newly loaded Windows project rules for this path, then retry.',
        };
      }
      return output;
    },
  };
}

function catalogSections({ skills = [], commands = [], agents = [] }) {
  return [
    ['Skills', 'When a task matches a skill, read its file with windows-workspace read and follow it. Paths it mentions are relative to its folder.', skills],
    ['Commands', 'Prompt templates the user can invoke as /name.', commands],
    ['Agents', 'Role descriptions; read the file before taking on or delegating that role.', agents],
  ].filter(([, , entries]) => entries.length).map(([label, usage, entries]) => [
    `# ${label} on the Windows machine`, usage,
    ...entries.map(item => `- ${item.name}${item.description ? `: ${item.description}` : ''} (${item.path})`),
  ].join('\n'));
}

export function buildSessionContext({
  project, snapshot = {}, directMedia = false, preferredFileMcp, disabledWorkspaceTools = [],
}) {
  const disabled = new Set(Array.isArray(disabledWorkspaceTools) ? disabledWorkspaceTools : []);
  const fileMcp = typeof preferredFileMcp === 'string' && preferredFileMcp.trim() ? preferredFileMcp.trim() : '';
  const hasWorkspaceRead = !disabled.has('read');
  const hasWorkspaceMedia = !disabled.has('media');
  return {
    bridgePrompt: [
      `The project workspace is on Windows at ${project.cwd}.`,
      ...(fileMcp ? [`Prefer the local ${fileMcp} MCP server (mcp__${fileMcp}__*) for reading, searching, listing, and editing Windows project files.`] : []),
      hasWorkspaceRead
        ? (directMedia ? 'Read text files with mcp__windows-workspace__read. Use the windows-workspace MCP tools for project files and commands.'
          : 'Use the windows-workspace MCP tools for project files and commands.')
        : 'Use the configured local MCP tools for project files and windows-workspace run for Windows commands.',
      'Relative paths resolve from the project workspace. Run scripts in PowerShell.',
      ...(hasWorkspaceMedia ? [
        directMedia ? 'Inspect Windows images and PDFs with mcp__windows-workspace__media.'
          : 'For a Windows image or PDF, call windows-workspace media, then use Read on the returned path.',
      ] : []),
      'Link project files using their absolute Windows paths.',
    ].join('\n'),
    appendSystemPrompt: joinPromptSections(catalogSections(snapshot)),
    standaloneRules: joinPromptSections(ruleSections(globalRules(snapshot.rules ?? []))),
  };
}
