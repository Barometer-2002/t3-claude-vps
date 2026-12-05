// Local command hooks. Claude Code on the relay decides when a hook fires (SDK hook
// callbacks); this module declares them and runs the commands on Windows. SessionStart is the
// exception: it does not arrive as a callback, so the bridge runs it before the session starts.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export const HOOK_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStop', 'PreCompact', 'Notification'];
const prefix = 'cvps-hook-';
const defaultTimeoutSeconds = 60;
const maxOutput = 512 * 1024;

async function readJson(file) {
  try { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch { return {}; }
}

export async function loadHooks({ homeDir, cwd }) {
  const user = path.join(homeDir, '.claude', 'settings.json');
  const project = ['settings.json', 'settings.local.json'].map(name => path.join(cwd, '.claude', name))
    .filter(file => file.toLowerCase() !== user.toLowerCase());
  const hooks = [], notices = [];
  for (const file of [user, ...project]) {
    const settings = await readJson(file);
    if (settings.disableAllHooks === true) return { hooks: [], notices };
    for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of group.hooks ?? []) {
          if (!HOOK_EVENTS.includes(event) || hook.type !== 'command' || typeof hook.command !== 'string') notices.push(`Unsupported ${event} hook in ${file}.`);
          else hooks.push({ ...hook, event, matcher: group.matcher ?? '' });
        }
      }
    }
  }
  return { hooks, notices };
}

async function findBash() {
  for (const candidate of [process.env.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Program Files\\Git\\bin\\bash.exe']) {
    if (candidate && await fs.access(candidate).then(() => true, () => false)) return candidate;
  }
  return 'bash';
}

async function runCommand(hook, input, { cwd, pwshExecutable }) {
  // Like Claude Code on Windows: Git Bash unless the hook asks for PowerShell.
  const powershell = hook.shell === 'powershell' || hook.shell === 'pwsh';
  const shell = powershell ? pwshExecutable || 'pwsh' : process.platform === 'win32' ? await findBash() : 'bash';
  const args = powershell ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', hook.command] : ['-c', hook.command];
  return new Promise(resolve => {
    const child = spawn(shell, args, { cwd, env: { ...process.env, CLAUDE_PROJECT_DIR: cwd }, windowsHide: true });
    const output = { stdout: '', stderr: '' };
    for (const stream of ['stdout', 'stderr']) {
      child[stream].setEncoding('utf8').on('data', text => { output[stream] = (output[stream] + text).slice(0, maxOutput); });
    }
    const timer = setTimeout(() => {
      output.stderr += 'Hook timed out';
      if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {});
      else child.kill('SIGKILL');
    }, (hook.timeout ?? defaultTimeoutSeconds) * 1000);
    const finish = code => { clearTimeout(timer); resolve({ code, ...output }); };
    child.on('error', error => { output.stderr += error.message; finish(1); });
    child.on('close', finish);
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

// Claude Code's command hook contract: exit 2 blocks, JSON stdout passes through, plain text adds context.
export function hookOutput(event, { code, stdout, stderr }) {
  const text = stdout.trim();
  if (code === 2) {
    const reason = stderr.trim() || 'Blocked by a local hook';
    return event === 'PreToolUse'
      ? { hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: reason } }
      : { decision: 'block', reason };
  }
  if (code !== 0) return { systemMessage: `Local ${event} hook failed (exit ${code}): ${stderr.trim().slice(0, 500)}` };
  if (text.startsWith('{')) {
    try { return JSON.parse(text); } catch { /* Treat as plain text. */ }
  }
  return text && (event === 'SessionStart' || event === 'UserPromptSubmit')
    ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : {};
}

export function createHookBridge({ hooks = [], cwd, pwshExecutable, toNative = (name, input) => ({ name, input }) }) {
  const byId = new Map(hooks.map((hook, index) => [prefix + index, hook]));
  return {
    // Matchers are applied here, because they name native tools (Bash, Edit) and not MCP tools.
    register(existing = {}) {
      const result = { ...existing };
      for (const [id, hook] of byId) {
        if (hook.event === 'SessionStart') continue;
        result[hook.event] = [...result[hook.event] ?? [], { hookCallbackIds: [id], timeout: (hook.timeout ?? defaultTimeoutSeconds) + 5 }];
      }
      return result;
    },
    owns: id => byId.has(id),
    async sessionStart(source, sessionId) {
      const context = [];
      for (const [id, hook] of byId) {
        if (hook.event !== 'SessionStart') continue;
        const output = await this.run(id, { hook_event_name: 'SessionStart', source, session_id: sessionId });
        context.push(output.hookSpecificOutput?.additionalContext);
      }
      return context.filter(Boolean).join('\n\n');
    },
    async run(id, input = {}) {
      const hook = byId.get(id);
      let payload = { ...input, cwd };
      if (typeof input.tool_name === 'string') {
        const native = toNative(input.tool_name, input.tool_input);
        payload = { ...payload, tool_name: native.name, tool_input: native.input };
      }
      const subject = payload.tool_name ?? payload.source ?? payload.trigger ?? '';
      if (hook.matcher && hook.matcher !== '*' && !new RegExp(`^(?:${hook.matcher})$`).test(subject)) return {};
      return hookOutput(hook.event, await runCommand(hook, payload, { cwd, pwshExecutable }));
    },
  };
}
