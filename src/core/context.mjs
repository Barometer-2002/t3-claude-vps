import fs from 'node:fs/promises';
import path from 'node:path';
import { loadDirectoryRules, loadProjectSnapshot } from './project.mjs';
import { globToRegExp, resolvePath } from './workspace.mjs';

const normalizePrompt = text => text.replaceAll('\r\n', '\n').trimEnd();
const workspaceFileTool = /^mcp__windows[-_]workspace__(read|edit|write)$/;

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

// `resumed`: the conversation history already carries the global rules injected when the session
// first started, so a --resume process must not inject them a second time.
export function createProjectRuleContext({ cwd, homeDir, snapshot, resumed = false, onNotice = () => {} }) {
  let rules = snapshot.rules;
  let started = resumed;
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

  // The project root can be spelled through a junction, a short 8.3 name or a symlink; a path is inside the
  // project when it lies under either the given root or that root's real path.
  let realCwd;
  async function rootOf(file) {
    if (relativeTo(cwd, file) !== null) return cwd;
    realCwd ??= await fs.realpath(cwd).catch(() => cwd);
    return relativeTo(realCwd, file) === null ? null : realCwd;
  }

  async function applicableRules(file) {
    const root = await rootOf(file);
    if (root === null) return [];
    const ancestors = [];
    for (let dir = path.dirname(file); relativeTo(root, dir); dir = path.dirname(dir)) ancestors.unshift(dir);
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
      const rawPaths = [];
      const single = kind === 'read' ? (input.tool_input?.file_path ?? input.tool_input?.path) : input.tool_input?.path;
      if (typeof single === 'string' && single.trim()) rawPaths.push(single);
      if (kind === 'read' && Array.isArray(input.tool_input?.files)) {
        for (const item of input.tool_input.files) {
          if (typeof item?.path === 'string' && item.path.trim()) rawPaths.push(item.path);
        }
      }
      if (!rawPaths.length) return {};
      const matching = [];
      const seenRule = new Set();
      for (const candidate of rawPaths) {
        let requested;
        try { requested = resolvePath(cwd, candidate); }
        catch { continue; }
        // The project root may be spelled through a junction, a short 8.3 name or a symlink, so rules are matched
        // against both the requested path and its real path; the first form that lies under the root applies.
        const file = await resolveRuleTarget(requested);
        for (const target of new Set([requested, file])) {
          for (const rule of await applicableRules(target)) {
            const key = rule.path + '\0' + rule.scope;
            if (!seenRule.has(key)) {
              seenRule.add(key);
              matching.push(rule);
            }
          }
        }
      }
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

const maxCatalogDescription = 160;

function catalogDescription(value) {
  if (typeof value !== 'string') return '';
  const chars = [...value.replace(/\s+/g, ' ').trim()];
  return chars.length > maxCatalogDescription ? chars.slice(0, maxCatalogDescription - 1).join('').trimEnd() + '…' : chars.join('');
}

function catalogSections({ skills = [], commands = [], agents = [] }) {
  return [
    ['Skills', 'When a task matches a skill, read its file and follow it; paths inside are relative to its folder.', skills],
    ['Commands', 'Prompt templates the user can invoke as /name.', commands],
    ['Agents', 'Role descriptions; read the file before taking on or delegating that role.', agents],
  ].filter(([, , entries]) => entries.length).map(([label, usage, entries]) => [
    `# ${label} on the Windows machine`, usage,
    ...entries.map(item => {
      const description = catalogDescription(item.description);
      return `- ${item.name}${description ? `: ${description}` : ''} (${item.path})`;
    }),
  ].join('\n'));
}

function toGitBashPath(winPath) {
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(winPath);
  if (!drive) return winPath.replaceAll('\\', '/');
  return `/${drive[1].toLowerCase()}/${drive[2].replaceAll('\\', '/')}`;
}

// The alias RemoteCommand does not change directory, and PreToolUse (bash-policy) already rejects
// malformed ssh commands with the exact syntax, so the prompt only carries the shape and the cwd.
function terminalPromptLines(cwd, terminal, allowVpsBash) {
  const shells = Array.isArray(terminal?.shells) ? terminal.shells : [];
  if (!shells.length) {
    return [allowVpsBash
      ? 'No Windows shell is attached; native Bash runs on the Linux VPS.'
      : 'No Windows shell is attached; use the file tools only.'];
  }
  const hasBash = shells.includes('bash');
  const psPath = String(cwd).replaceAll("'", "''");
  const shPath = toGitBashPath(String(cwd)).replaceAll("'", "'\\''");
  return [
    "Windows shell: native Bash with a quoted heredoc and no ssh flags, `ssh device-pwsh <<'PS' ... PS` (PowerShell 7)"
      + (hasBash ? " or `ssh device-bash <<'SH' ... SH` (Git Bash)." : '.'),
    `Start scripts with \`$ErrorActionPreference='Stop'; Set-Location -LiteralPath '${psPath}'\`` + (hasBash ? ` or \`cd '${shPath}'\`.` : '.'),
    'A failing native program does not stop a PowerShell script: check `$LASTEXITCODE` after the ones that matter.',
    'The heredoc is the script, so a command that reads stdin needs `$null | cmd`'
      + (hasBash ? ' in PowerShell or `cmd < /dev/null` in Git Bash. In Git Bash write `//c` for `/c`.' : '.'),
    ...(allowVpsBash ? ['Copy files between this VPS and Windows with `scp` to host `device` and full Windows paths, '
      + 'e.g. `scp "device:C:/dir/file" /tmp/file` or the reverse. Process large files on Windows instead of moving them.'] : []),
    'Processes started from the shell are killed when the command ends. To keep one running, call '
      + "`Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='conhost.exe --headless <program> <args>'}`; "
      + 'without `conhost.exe --headless` a window pops up on the user\'s screen.',
    allowVpsBash
      ? 'Native Bash and Read work on this Linux VPS, which holds no project files: use them for copied files, '
        + 'saved tool output and cleanup, and remove what you put there.'
      : 'Work only on Windows: the Linux VPS holds no project files, Bash is only for `ssh device-*`, and files are not copied here. '
        + 'Native Read only opens this session\'s saved tool output and task logs.',
  ];
}

export function buildSessionContext({
  project, snapshot = {}, preferredFileMcp, disabledWorkspaceTools = [], workspaceTools,
  terminal = { shells: ['pwsh'] }, allowVpsBash = false,
}) {
  const disabled = new Set(Array.isArray(disabledWorkspaceTools) ? disabledWorkspaceTools : []);
  const enabled = workspaceTools ?? ['read', 'grep', 'glob', 'edit', 'write'].filter(name => !disabled.has(name));
  const fileTools = enabled.length ? `mcp__windows-workspace__${enabled.join('/')}` : '';
  return {
    bridgePrompt: [
      `Project workspace (Windows): ${project.cwd}; relative paths resolve there.`,
      ...(fileTools ? [`For any Windows file, including temp files, images and PDFs, use ${fileTools}; they act on Windows directly.`] : []),
      ...terminalPromptLines(project.cwd, terminal, allowVpsBash),
    ].join('\n'),
    appendSystemPrompt: joinPromptSections(catalogSections(snapshot)),
    standaloneRules: joinPromptSections(ruleSections(globalRules(snapshot.rules ?? []))),
  };
}
