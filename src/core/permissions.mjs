import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evaluateNativeBash } from './bash-policy.mjs';
import { resolveLocalPath } from './fastctx.mjs';
import { isReservedWorkspaceServerName, isShadowedExternalTool, WORKSPACE_SERVER_NAME } from './mcp.mjs';

const WORKSPACE_ALIAS = WORKSPACE_SERVER_NAME;
const nativeToWorkspace = { Read: 'read', Edit: 'edit', Write: 'write', Glob: 'glob', Grep: 'grep' };
// A native file rule such as `Read(./secrets/**)` also governs the other tools that read (or write) the same files.
const fileRuleTools = {
  Read: ['read', 'grep', 'glob'], Edit: ['edit', 'write'], Write: ['write'], Glob: ['glob'], Grep: ['grep'],
};
const legacyWorkspaceAlias = { list: 'glob', search: 'grep', media: 'read' };
const acpBypass = new Set([
  'read', 'edit', 'write', 'bash', 'grep', 'glob', 'list', 'search', 'delete',
  'read_text_file', 'write_text_file', 'terminal', 'create_terminal',
]);
const csv = value => new Set(String(value ?? '').split(',').map(item => item.trim()).filter(Boolean));
const wildcards = pattern => new RegExp('^' + pattern.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replaceAll('\\*', '.*') + '$', 's');

function globSource(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; out += '(?:.*/)?'; } else out += '.*';
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[\\^$.+()[\]{}|]/g, '\\$&');
  }
  return out;
}

// Turns the specifier of a native file rule into an absolute, forward-slash glob. Returns undefined for
// syntax that cannot be evaluated reliably (character classes, braces, negation).
function resolveRuleGlob(specifier, { cwd, homeDir }) {
  let spec = String(specifier).trim().replaceAll('\\', '/');
  if (!spec || /[[\]{}]/.test(spec) || spec.startsWith('!')) return undefined;
  let anyDepth = false;
  if (spec.startsWith('//')) {
    const drive = /^\/\/([A-Za-z])(?:\/(.*))?$/.exec(spec);
    spec = drive ? `${drive[1]}:/${drive[2] ?? ''}` : spec.slice(1);
  } else if (spec === '~' || spec.startsWith('~/')) {
    spec = `${homeDir.replaceAll('\\', '/')}${spec.slice(1)}`;
  } else if (/^[A-Za-z]:\//.test(spec)) {
    // Already an absolute Windows path.
  } else if (spec.startsWith('/')) {
    spec = `${cwd}${spec}`;
  } else {
    // A bare name such as `.env` matches at any depth below the project, `./.env` only at its root.
    anyDepth = !spec.includes('/');
    spec = `${cwd}/${spec.replace(/^\.\//, '')}`;
  }
  return { glob: spec.replace(/\/+$/, ''), anyDepth };
}

function compileFileRule(tool, specifier, context) {
  const resolved = resolveRuleGlob(specifier, context);
  if (!resolved) return undefined;
  const { glob, anyDepth } = resolved;
  const segments = glob.split('/');
  const wildcardAt = segments.findIndex(segment => /[*?]/.test(segment));
  // `prefix` is the literal leading part of the rule, `rest` is the pattern (or bare name) below it.
  const cut = anyDepth ? segments.length - 1 : wildcardAt === -1 ? segments.length : wildcardAt;
  const prefix = segments.slice(0, cut).join('/');
  const rest = segments.slice(cut).join('/');
  const matcher = base => {
    const below = rest ? `/${anyDepth ? '(?:.*/)?' : ''}${globSource(rest)}` : '';
    const regex = new RegExp(`^${globSource(base)}${below}(?:/.*)?$`, context.caseInsensitive ? 'si' : 's');
    const folded = context.caseInsensitive ? base.toLowerCase() : base;
    return {
      test: target => regex.test(target),
      // A search may return protected files when it starts above the rule's literal part, or at or below it
      // while the rest of the rule is a pattern or a bare name that can match at any depth.
      covers: searchRoot => folded.startsWith(searchRoot.endsWith('/') ? searchRoot : `${searchRoot}/`)
        || (Boolean(rest) && (searchRoot === folded || searchRoot.startsWith(`${folded}/`))),
    };
  };
  return { tools: new Set(fileRuleTools[tool]), describe: `${tool}(${specifier})`, prefix, matcher };
}

// A rule written through a junction, symlink or short (8.3) name also protects the resolved location.
async function ruleMatchers(rule) {
  const bases = [rule.prefix];
  // A bare drive such as `c:` must not be resolved: it names the current directory on that drive.
  if (rule.prefix.includes('/')) {
    const real = await realTarget(rule.prefix).then(value => value.replaceAll('\\', '/'), () => undefined);
    if (real && real !== rule.prefix) bases.push(real);
  }
  return bases.map(rule.matcher);
}

async function realTarget(file) {
  try { return await fs.realpath(file); }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    const parent = path.dirname(file);
    return parent === file ? file : path.join(await realTarget(parent), path.basename(file));
  }
}

function requestedPaths(tool, args) {
  const input = args && typeof args === 'object' ? args : {};
  const paths = [];
  const add = value => { if (typeof value === 'string') paths.push(value); };
  if (tool === 'read') {
    add(input.file_path ?? input.path);
    if (Array.isArray(input.files)) for (const item of input.files) add(item?.path);
    return paths;
  }
  if (tool === 'edit' || tool === 'write') {
    add(input.path);
    return paths;
  }
  add(typeof input.path === 'string' && input.path.trim() ? input.path : '.');
  return paths;
}

// Explicit local deny/ask policy for MCP dispatch and native Bash PreToolUse checks.
// Always evaluates explicit deny rules before any ask or allow rules.
export function createLocalPermissions({
  projectRules = {},
  env = process.env,
  allowedShells = ['pwsh', 'bash'],
  allowVpsBash = false,
  terminalEnabled = true,
  cwd,
  homeDir = os.homedir(),
} = {}) {
  const allowed = csv(env.T3_MCP_ALLOW_TOOLS);
  const denied = csv(env.T3_MCP_DENY_TOOLS);
  const categories = ['deny', 'ask', 'allow'];
  const rawRules = Object.fromEntries(categories.map(kind => [kind,
    (projectRules[kind] ?? []).filter(rule => typeof rule === 'string').map(rule => rule.trim()),
  ]));
  const rules = { deny: [], ask: [], allow: [] };
  const fileRules = { deny: [], ask: [] };
  const root = typeof cwd === 'string' && cwd ? cwd.replaceAll('\\', '/').replace(/\/+$/, '') : undefined;
  const caseInsensitive = root !== undefined && /^[A-Za-z]:/.test(root);
  const fold = value => (caseInsensitive ? value.toLowerCase() : value);
  for (const kind of categories) {
    for (const rule of rawRules[kind]) {
      rules[kind].push(rule);
      const legacy = /^mcp__windows[-_]workspace__(list|search|media)(?:\(([\s\S]*)\))?$/.exec(rule);
      if (legacy) {
        const mapped = `mcp__${WORKSPACE_ALIAS}__${legacyWorkspaceAlias[legacy[1]]}`;
        if (legacy[2] === undefined) rules[kind].push(mapped);
        else if (kind !== 'allow') rules.ask.push(mapped);
        continue;
      }
      const native = /^([A-Za-z]+)(?:\(([\s\S]*)\))?$/.exec(rule);
      if (!native || !Object.hasOwn(nativeToWorkspace, native[1])) continue;
      const mapped = `mcp__${WORKSPACE_ALIAS}__${nativeToWorkspace[native[1]]}`;
      if (native[2] === undefined) rules[kind].push(mapped);
      else if (kind !== 'allow') {
        // A path-scoped rule is evaluated against the call's paths. Without a project root, or for a
        // pattern that cannot be evaluated reliably, the whole tool needs approval instead.
        const compiled = root !== undefined
          ? compileFileRule(native[1], native[2], { cwd: root, homeDir, caseInsensitive })
          : undefined;
        if (compiled) fileRules[kind].push(compiled);
        else rules.ask.push(mapped);
      }
    }
  }
  const deny = reason => ({ kind: 'deny', reason });

  // Returns { deny, ask } reasons for the workspace file tools when a path-scoped rule applies.
  async function matchFileRules(tool, args) {
    const active = kind => fileRules[kind].filter(rule => rule.tools.has(tool));
    if (!active('deny').length && !active('ask').length) return {};
    const searching = tool === 'grep' || tool === 'glob';
    const result = {};
    for (const raw of requestedPaths(tool, args)) {
      let candidates;
      try {
        const lexical = resolveLocalPath(root, raw).replaceAll('\\', '/');
        const real = (await realTarget(lexical)).replaceAll('\\', '/');
        candidates = [...new Set([lexical, real])].map(fold);
      } catch {
        result.ask ??= 'A local file permission rule applies and this path could not be checked.';
        continue;
      }
      for (const kind of ['deny', 'ask']) {
        for (const rule of active(kind)) {
          const matchers = await ruleMatchers(rule);
          const matches = target => matchers.some(matcher => matcher.test(target)
            // A search rooted at a protected directory is inside it, even though `dir/**` names its content.
            || (searching && matcher.test(`${target}/`)));
          if (candidates.some(matches)) {
            result[kind] ??= `A local permission rule ${kind === 'deny' ? 'denies' : 'requires approval for'} ${rule.describe}.`;
          } else if (searching && candidates.some(target => matchers.some(matcher => matcher.covers(target)))) {
            result.ask ??= `This search can reach paths covered by the local permission rule ${rule.describe}.`;
          }
        }
      }
    }
    return result;
  }

  const decide = async function decide(server, tool, args = {}) {
    if (typeof server !== 'string' || typeof tool !== 'string' || !tool) return deny('Missing MCP server or tool name.');
    if (server === 'native' && tool === 'Bash') {
      return evaluateNativeBash(args?.command, {
        projectRules: rawRules,
        allowedShells,
        allowVpsBash,
        terminalEnabled,
      });
    }
    const workspace = isReservedWorkspaceServerName(server);
    if (!workspace && isShadowedExternalTool(server, tool)) {
      return deny(`Duplicate external MCP tool ${server}/${tool} is disabled in favor of built-in windows-workspace tools.`);
    }
    const t3 = server === 't3-code' || server === 't3_code';
    const names = workspace ? ['windows-workspace', 'windows_workspace'] : [server];
    const toolAliases = workspace && Object.hasOwn(legacyWorkspaceAlias, tool)
      ? [tool, legacyWorkspaceAlias[tool]]
      : workspace && tool === 'glob' ? ['glob', 'list']
        : workspace && tool === 'grep' ? ['grep', 'search']
          : [tool];
    const mcpRule = kind => rules[kind].some(rule => {
      const pattern = rule.split('(', 1)[0].trim();
      return pattern === '*' || (pattern.startsWith('mcp__') && names.some(name =>
        pattern === `mcp__${name}` || toolAliases.some(alias => wildcards(pattern).test(`mcp__${name}__${alias}`))));
    });
    const fileMatch = workspace && root !== undefined ? await matchFileRules(tool, args) : {};

    // 1. Evaluate all explicit deny rules first so an `ask` rule can never shadow a `deny`.
    if (fileMatch.deny) return deny(fileMatch.deny);
    if (mcpRule('deny')) return deny(`A local permission rule denies MCP tool ${tool}.`);
    if (t3 && (denied.has(tool) || (allowed.size && !allowed.has(tool)))) {
      return deny(`Local T3 MCP policy blocks ${tool}.`);
    }
    if (server.toLowerCase() === 'acp' && acpBypass.has(tool.toLowerCase())) return deny('Use the bridged Windows workspace tools.');

    // 2. Evaluate ask rules only after all deny rules have cleared.
    if (fileMatch.ask) return { kind: 'ask', reason: fileMatch.ask };
    if (mcpRule('ask')) return { kind: 'ask', reason: `A local permission rule requires approval for MCP tool ${tool}.` };
  };

  decide.evaluateBash = command => evaluateNativeBash(command, {
    projectRules: rawRules,
    allowedShells,
    allowVpsBash,
    terminalEnabled,
  });

  return decide;
}
