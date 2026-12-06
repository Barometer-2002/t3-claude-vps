import { isReservedWorkspaceServerName, WORKSPACE_SERVER_NAME } from './mcp.mjs';

const WORKSPACE_ALIAS = WORKSPACE_SERVER_NAME;
const nativeToWorkspace = { Read: 'read', Edit: 'edit', Write: 'write', Glob: 'list', Grep: 'search', Bash: 'run' };
const acpBypass = new Set(['read', 'write', 'edit', 'multiedit', 'bash', 'notebookedit', 'read_text_file', 'write_text_file', 'terminal']);
const csv = value => new Set((value ?? '').split(',').map(term => term.trim()).filter(Boolean));
const wildcards = pattern => new RegExp('^' + pattern.split('*')
  .map(part => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('.*') + '$', 's');

function matchesCommand(pattern, command) {
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -2);
    return command === prefix || command.startsWith(prefix + ' ');
  }
  return wildcards(pattern).test(command);
}

// Enforces explicit local settings.json allow/ask/deny rules (including native Read/Edit/Write/
// Glob/Grep/Bash aliases and batch sub-item expansion), T3 MCP env allow/deny filters, and
// blocks raw ACP filesystem bypass tools. All deny rules are evaluated before any ask rules.
export function createLocalPermissions({ projectRules = {}, env = process.env } = {}) {
  const allowed = csv(env.T3_MCP_ALLOW_TOOLS);
  const denied = csv(env.T3_MCP_DENY_TOOLS);
  const categories = ['deny', 'ask', 'allow'];
  const rawRules = Object.fromEntries(categories.map(kind => [kind,
    (projectRules[kind] ?? []).filter(rule => typeof rule === 'string').map(rule => rule.trim()),
  ]));
  const rules = { deny: [], ask: [], allow: [] };
  for (const kind of categories) {
    for (const rule of rawRules[kind]) {
      rules[kind].push(rule);
      const native = /^([A-Za-z]+)(?:\(([\s\S]*)\))?$/.exec(rule);
      if (!native || !Object.hasOwn(nativeToWorkspace, native[1])) continue;
      const mapped = `mcp__${WORKSPACE_ALIAS}__${nativeToWorkspace[native[1]]}`;
      if (native[2] === undefined) rules[kind].push(mapped);
      else if (native[1] !== 'Bash' && kind !== 'allow') rules.ask.push(mapped);
    }
  }
  const bashRules = Object.fromEntries(categories.map(kind => [kind, rawRules[kind]
    .map(rule => /^Bash(?:\(([\s\S]+)\))?$/.exec(rule)).filter(Boolean).map(match => match[1])]));
  const deny = reason => ({ kind: 'deny', reason });

  return async function decide(server, tool, args = {}) {
    if (typeof server !== 'string' || typeof tool !== 'string' || !tool) return deny('Missing MCP server or tool name.');
    const workspace = isReservedWorkspaceServerName(server);
    const t3 = server === 't3-code' || server === 't3_code';
    const names = workspace ? ['windows-workspace', 'windows_workspace'] : [server];
    const mcpRule = kind => rules[kind].some(rule => {
      const pattern = rule.split('(', 1)[0].trim();
      return pattern === '*' || (pattern.startsWith('mcp__') && names.some(name =>
        pattern === `mcp__${name}` || wildcards(pattern).test(`mcp__${name}__${tool}`)));
    });

    // 1. Evaluate all explicit deny rules first so an `ask` rule can never shadow a `deny`.
    if (mcpRule('deny')) return deny(`A local permission rule denies MCP tool ${tool}.`);
    if (t3 && (denied.has(tool) || (allowed.size && !allowed.has(tool)))) {
      return deny(`Local T3 MCP policy blocks ${tool}.`);
    }
    if (server.toLowerCase() === 'acp' && acpBypass.has(tool.toLowerCase())) return deny('Use the bridged Windows workspace tools.');

    let batchAsk;
    if (workspace && tool === 'batch' && Array.isArray(args?.requests)) {
      for (const item of args.requests) {
        if (!item || typeof item !== 'object' || typeof item.tool !== 'string') continue;
        const sub = await decide(WORKSPACE_ALIAS, item.tool, item.args ?? {});
        if (sub?.kind === 'deny') return sub;
        if (sub?.kind === 'ask' && !batchAsk) batchAsk = sub;
      }
    }

    let bashMatches;
    let bashScript;
    if (workspace && tool === 'run' && args && typeof args === 'object') {
      bashScript = typeof args.script === 'string' ? args.script.trim() : undefined;
      const argv = Array.isArray(args.args) ? args.args : [];
      const command = bashScript ?? [args.executable, ...argv].filter(Boolean).join(' ');
      const clauses = bashScript ? bashScript.split(/[;|&\r\n]+/).map(part => part.trim()) : [command];
      bashMatches = kind => bashRules[kind].some(pattern => pattern === undefined
        || matchesCommand(pattern, command) || (kind !== 'allow' && clauses.some(part => matchesCommand(pattern, part))));
      if (bashMatches('deny')) return deny('A local Bash permission rule denies this command.');
    }

    // 2. Evaluate ask rules only after all deny rules have cleared.
    if (mcpRule('ask')) return { kind: 'ask', reason: `A local permission rule requires approval for MCP tool ${tool}.` };
    if (batchAsk) return batchAsk;
    if (bashMatches) {
      if (bashMatches('ask')) return { kind: 'ask', reason: 'A local Bash permission rule requires approval.' };
      // A script with operators, substitutions or multiple statements still needs the host's decision.
      if ((!bashScript || !/[;&|\r\n`$<>()[\]{}]/.test(bashScript)) && bashMatches('allow')) return { kind: 'allow' };
    }
  };
}
