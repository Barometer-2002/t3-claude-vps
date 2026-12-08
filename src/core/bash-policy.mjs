// Native Bash policy evaluator. Parses `ssh device-pwsh|device-bash <<'TAG' ... TAG` invocations and checks the
// inner statements per target shell (pwsh or bash) against local Bash(...) rules (deny -> ask -> allow).
// With allowVpsBash, other commands are left to Claude's own permission review; the strict command shape is
// then required only when local Bash(...) rules have to be enforced.

import path from 'node:path';

const MAX_SCRIPT_BYTES = 256 * 1024;
const MAX_NESTING_DEPTH = 16;

const HEREDOC_HEADER_RE = /^ssh(?:\s+--)?\s+(device-(?:pwsh|bash))\s+<<(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|\\([A-Za-z_][A-Za-z0-9_]*))[ \t]*$/;
const UNQUOTED_HEREDOC_RE = /^ssh(?:\s+--)?\s+(device(?:-[a-z]+)?)\s+<<-?\s*([^\s'"]+)/;
const DEVICE_SSH_START_RE = /^ssh\s+[\s\S]*\bdevice(?:-(?:pwsh|bash))?\b/;
const SAFE_SCP_FLAGS = new Set(['-r', '-p', '-q', '-C', '-3', '-s', '--']);
const SAFE_SFTP_FLAGS = new Set(['-r', '-p', '-q', '-C', '--']);
const SHELL_META_RE = /[;|&`<>()\r\n]|\$\(/;

const PWSH_DYNAMIC_RE = /(?:^|[\s;|&])(?:invoke-expression|iex|invoke-command|icm|set-alias|sal|new-alias)(?:\s|$)|\[scriptblock\]::create\b|(?:^|[\s;|&])(?:pwsh|powershell)(?:\.exe)?(?:\s*$|\s+[^;\r\n]*-(?:e|ec|enc|encodedcommand|c|command|f|file)\b)|(?:^|[\s;|&])cmd(?:\.exe)?\s+\/[ck]\b|(?:^|[\s;|&])&\s*['"$({]|^\.\s+/i;
const BASH_DYNAMIC_RE = /(?:^|[\s;|&])(?:eval|source)(?:\s|$)|^\.\s+|(?:^|[\s;|&])(?:ba|z|da|k|a)?sh(?:\s*$|\s+[^;\r\n]*-[a-zA-Z]*[cs]\b|\s*<<)|(?:^|[\s;|&])env\s+-[a-zA-Z]*S\b/;

const PWSH_LITERAL_CD_RE = /^(?:set-location|sl|cd|chdir)(?:\s+-literalpath|\s+-path)?\s+(?:'[^'\r\n]*'|"[^"$`\r\n]*"|[^\s"'`$&|;]+)\s*$/i;
const BASH_LITERAL_CD_RE = /^cd(?:\s+--)?\s+(?:'[^'\r\n]*'|"[^"$`\\\r\n]*"|[^\s"'`$&|;\\]+)\s*$/;

function wildcards(pattern, caseInsensitive = false) {
  return new RegExp('^' + pattern.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replaceAll('\\*', '.*') + '$', caseInsensitive ? 'si' : 's');
}

export function matchesBashPattern(pattern, command, { caseInsensitive = false } = {}) {
  const value = String(command ?? '').trim();
  const rule = String(pattern ?? '').trim();
  if (!rule) return false;
  if (rule.endsWith(':*')) {
    const prefix = rule.slice(0, -2).trimEnd();
    const lhs = caseInsensitive ? value.toLowerCase() : value;
    const rhs = caseInsensitive ? prefix.toLowerCase() : prefix;
    return lhs === rhs || lhs.startsWith(rhs + ' ') || lhs.startsWith(rhs + '\t');
  }
  return wildcards(rule, caseInsensitive).test(value);
}

// The default alias table of PowerShell 7 (`Get-Alias`), plus `md`/`mkdir` and the Windows PowerShell `sc`,
// `curl` and `wget` aliases. Only used to widen deny/ask matching.
const PWSH_ALIASES = new Map((
  '?=Where-Object %=ForEach-Object ac=Add-Content cat=Get-Content cd=Set-Location chdir=Set-Location clc=Clear-Content '
  + 'clear=Clear-Host clhy=Clear-History cli=Clear-Item clp=Clear-ItemProperty cls=Clear-Host clv=Clear-Variable '
  + 'cnsn=Connect-PSSession compare=Compare-Object copy=Copy-Item cp=Copy-Item cpi=Copy-Item cpp=Copy-ItemProperty '
  + 'cvpa=Convert-Path dbp=Disable-PSBreakpoint del=Remove-Item diff=Compare-Object dir=Get-ChildItem '
  + 'dnsn=Disconnect-PSSession ebp=Enable-PSBreakpoint echo=Write-Output epal=Export-Alias epcsv=Export-Csv '
  + 'erase=Remove-Item etsn=Enter-PSSession exsn=Exit-PSSession fc=Format-Custom fhx=Format-Hex fl=Format-List '
  + 'foreach=ForEach-Object ft=Format-Table fw=Format-Wide gal=Get-Alias gbp=Get-PSBreakpoint gc=Get-Content '
  + 'gci=Get-ChildItem gcm=Get-Command gcs=Get-PSCallStack gdr=Get-PSDrive gerr=Get-Error ghy=Get-History gi=Get-Item '
  + 'gjb=Get-Job gl=Get-Location gm=Get-Member gmo=Get-Module gp=Get-ItemProperty gps=Get-Process '
  + 'gpv=Get-ItemPropertyValue group=Group-Object gsn=Get-PSSession gsv=Get-Service gu=Get-Unique gv=Get-Variable '
  + 'h=Get-History history=Get-History icm=Invoke-Command iex=Invoke-Expression ihy=Invoke-History ii=Invoke-Item '
  + 'ipal=Import-Alias ipcsv=Import-Csv ipmo=Import-Module irm=Invoke-RestMethod iwr=Invoke-WebRequest '
  + 'kill=Stop-Process ls=Get-ChildItem md=New-Item mkdir=New-Item measure=Measure-Object mi=Move-Item '
  + 'mount=New-PSDrive move=Move-Item mp=Move-ItemProperty mv=Move-Item nal=New-Alias ndr=New-PSDrive ni=New-Item '
  + 'nmo=New-Module nsn=New-PSSession nv=New-Variable ogv=Out-GridView oh=Out-Host popd=Pop-Location ps=Get-Process '
  + 'pushd=Push-Location pwd=Get-Location r=Invoke-History rbp=Remove-PSBreakpoint rcjb=Receive-Job '
  + 'rcsn=Receive-PSSession rd=Remove-Item rdr=Remove-PSDrive ren=Rename-Item ri=Remove-Item rjb=Remove-Job '
  + 'rm=Remove-Item rmdir=Remove-Item rmo=Remove-Module rni=Rename-Item rnp=Rename-ItemProperty rp=Remove-ItemProperty '
  + 'rsn=Remove-PSSession rv=Remove-Variable rvpa=Resolve-Path sajb=Start-Job sal=Set-Alias saps=Start-Process '
  + 'sasv=Start-Service sbp=Set-PSBreakpoint sc=Set-Content select=Select-Object set=Set-Variable shcm=Show-Command '
  + 'si=Set-Item sl=Set-Location sleep=Start-Sleep sls=Select-String sort=Sort-Object sp=Set-ItemProperty spjb=Stop-Job '
  + 'spps=Stop-Process spsv=Stop-Service start=Start-Process sv=Set-Variable tee=Tee-Object type=Get-Content '
  + 'where=Where-Object wjb=Wait-Job write=Write-Output curl=Invoke-WebRequest wget=Invoke-WebRequest'
).split(' ').map(entry => entry.split('=')));

// Removes leading `VAR=value` words (quotes and escapes respected) so the real command word is exposed.
// A statement made only of assignments is returned unchanged.
function stripLeadingAssignments(text) {
  let rest = text;
  for (;;) {
    const head = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(rest);
    if (!head) return rest;
    let quote = null;
    let i = head[0].length;
    for (; i < rest.length; i++) {
      const ch = rest[i];
      if (quote) {
        if (ch === '\\' && quote === '"') i++;
        else if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"') quote = ch;
      else if (ch === '\\') i++;
      else if (/\s/.test(ch)) break;
    }
    if (quote || i >= rest.length) return rest;
    rest = rest.slice(i).trimStart();
  }
}

function candidateFormsForCheck(statement, shell) {
  const raw = String(statement ?? '').trim();
  const forms = [raw];
  if (shell === 'bash') {
    let stripped = raw;
    for (let i = 0; i < 8; i++) {
      const next = stripLeadingAssignments(stripped)
        .replace(/^(?:command(?:\s+-p)?|builtin|exec|nohup|time)\s+/, '')
        // Compound-command keywords and negation split off by `;` leave the real command after them.
        .replace(/^(?:then|do|else|elif|if|while|until|!)\s+/, '')
        .replace(/^\\(?=[A-Za-z0-9_./-])/, '')
        .trimStart();
      if (next === stripped) break;
      stripped = next;
      if (stripped) forms.push(stripped);
    }
  } else {
    const noCall = raw.replace(/^&\s+/, '').trimStart();
    if (noCall !== raw && noCall) forms.push(noCall);
    // `Microsoft.PowerShell.Management\Remove-Item` is the same cmdlet as `Remove-Item`.
    const unqualified = noCall.replace(/^[A-Za-z][A-Za-z0-9.]*\\(?=[A-Za-z]+-[A-Za-z]+(?:\s|$))/, '');
    if (unqualified !== noCall) forms.push(unqualified);
    const word = /^[^\s]+/.exec(unqualified)?.[0];
    const canonical = word && PWSH_ALIASES.get(word.toLowerCase());
    if (canonical) forms.push(canonical + unqualified.slice(word.length));
  }
  return forms;
}

// A command word built with quotes, escapes or variables cannot be matched against deny rules by text.
function hasObfuscatedCommandWord(statement, shell) {
  const word = /^[^\s]+/.exec(candidateFormsForCheck(statement, shell).at(-1))?.[0] ?? '';
  if (shell === 'pwsh') {
    // Variable, type and string-literal expressions are not command words; a call such as `& $cmd` or
    // `& 'name'` is already flagged by PWSH_DYNAMIC_RE.
    const name = word.split(/[(=;]/, 1)[0];
    return Boolean(name) && !/^[$['"]/.test(name) && /['"`]/.test(name);
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) return false; // plain assignment, not a command word
  return /['"\\$`]/.test(word);
}

function tokenizeSimpleShellLine(line) {
  const tokens = [];
  let current = '';
  let inToken = false;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < line.length) current += line[++i];
      else if (ch === '`' || (ch === '$' && (line[i + 1] === '(' || line[i + 1] === '{'))) return null;
      else current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) { tokens.push(current); current = ''; inToken = false; }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; inToken = true; continue; }
    if (ch === '\\' && i + 1 < line.length) { current += line[++i]; inToken = true; continue; }
    if (SHELL_META_RE.test(ch) || (ch === '$' && (line[i + 1] === '(' || line[i + 1] === '{'))) return null;
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens;
}

export function parseDeviceSshCommand(command, { allowedShells = ['pwsh', 'bash'] } = {}) {
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
    return { kind: 'invalid', always: true, reason: 'Bash command must be a nonempty string without NUL bytes.' };
  }
  // The VPS shell keeps `\r` inside words (`<<'PS'\r` makes the delimiter `PS\r`) while a normalizing parser
  // would see a line break, so the policy and the shell would disagree about what runs locally.
  if (command.includes('\r')) {
    return { kind: 'invalid', always: true, reason: 'Bash command must use LF line endings; carriage returns are not allowed.' };
  }
  const normalized = command;
  const trimmedStart = normalized.replace(/^[ \t\n]+/, '');
  const nl = trimmedStart.indexOf('\n');
  const firstLine = nl === -1 ? trimmedStart.trimEnd() : trimmedStart.slice(0, nl);
  const allowedAliases = new Set(allowedShells.map(shell => `device-${shell}`));

  const header = HEREDOC_HEADER_RE.exec(firstLine);
  if (header) {
    const alias = header[1];
    if (!allowedAliases.has(alias)) {
      return { kind: 'invalid', reason: `SSH alias ${alias} is not available in this session (available: ${[...allowedAliases].join(', ') || 'none'}).` };
    }
    const stripTabs = header[2] === '-';
    const delimiter = header[3] ?? header[4] ?? header[5];
    if (nl === -1) {
      return { kind: 'invalid', reason: `Missing closing heredoc delimiter "${delimiter}".` };
    }
    const restLines = trimmedStart.slice(nl + 1).split('\n');
    let endIndex = -1;
    for (let i = 0; i < restLines.length; i++) {
      const candidate = stripTabs ? restLines[i].replace(/^\t+/, '') : restLines[i];
      if (candidate === delimiter) {
        endIndex = i;
        break;
      }
    }
    if (endIndex === -1) {
      return { kind: 'invalid', reason: `Missing closing heredoc delimiter "${delimiter}".` };
    }
    const trailing = restLines.slice(endIndex + 1).join('\n').trim();
    if (trailing.length > 0) {
      return { kind: 'invalid', reason: 'Extra commands or text after the closing heredoc delimiter are not allowed.' };
    }
    const bodyLines = restLines.slice(0, endIndex).map(line => (stripTabs ? line.replace(/^\t+/, '') : line));
    const script = bodyLines.join('\n');
    if (!script.trim()) {
      return { kind: 'invalid', reason: 'Empty heredoc script is not allowed.' };
    }
    return {
      kind: 'heredoc',
      alias,
      shell: alias === 'device-bash' ? 'bash' : 'pwsh',
      delimiter,
      script,
    };
  }

  // Single-line scp/sftp transfers targeting the session `device` alias without flag overrides.
  if (nl === -1 && /^(?:scp|sftp)\s+/.test(firstLine)) {
    const tokens = tokenizeSimpleShellLine(firstLine.trim());
    if (!tokens || tokens.length < 2) {
      return { kind: 'invalid', reason: 'Only simple single-command scp/sftp calls without shell chaining are allowed.' };
    }
    const tool = tokens[0];
    const safeFlags = tool === 'scp' ? SAFE_SCP_FLAGS : SAFE_SFTP_FLAGS;
    const operands = [];
    let afterDoubleDash = false;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!afterDoubleDash && tok === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && tok.startsWith('-')) {
        if (!safeFlags.has(tok)) {
          return { kind: 'invalid', reason: `Unsupported ${tool} flag "${tok}"; session SSH config and options cannot be overridden.` };
        }
        continue;
      }
      operands.push(tok);
    }
    // Every remote-looking operand must target the session alias; a third host would bypass its pinned SSH config.
    const remoteOperand = arg => /^[^/\\:]+:/.test(arg) && !/^[A-Za-z]:[\\/]/.test(arg);
    if (tool === 'scp' && operands.length >= 2 && operands.some(arg => arg.startsWith('device:'))
        && operands.every(arg => !remoteOperand(arg) || arg.startsWith('device:'))) {
      return { kind: 'transfer', tool: 'scp', alias: 'device', command: firstLine.trim() };
    }
    if (tool === 'sftp' && operands.length === 1 && (operands[0] === 'device' || operands[0].startsWith('device:'))) {
      return { kind: 'transfer', tool: 'sftp', alias: 'device', command: firstLine.trim() };
    }
  }

  if (UNQUOTED_HEREDOC_RE.test(firstLine)) {
    return {
      kind: 'invalid',
      always: true,
      reason: "Heredoc delimiter must be quoted so the VPS shell does not expand variables (use ssh device-pwsh <<'PS' ... PS).",
    };
  }
  if (DEVICE_SSH_START_RE.test(firstLine)) {
    return {
      kind: 'invalid',
      reason: "Device ssh commands must use exact single-command quoted heredoc syntax without ssh flags or trailing chaining (e.g. ssh device-pwsh <<'PS'\\n...\\nPS).",
    };
  }
  return {
    kind: 'vps',
    command: normalized.trim(),
    reason: "Commands must run on Windows via ssh device-pwsh <<'PS' ... PS"
      + (allowedAliases.has('device-bash') ? " or ssh device-bash <<'SH' ... SH" : '')
      + '. Work on Windows; commands on the VPS are disabled.',
  };
}

export function extractShellStatements(rawScript, shell = 'pwsh', depth = 0) {
  if (typeof rawScript !== 'string') return { statements: [], unparseable: true, dynamic: false, reason: 'Script is not a string.' };
  const script = rawScript.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  if (Buffer.byteLength(script, 'utf8') > MAX_SCRIPT_BYTES) {
    return { statements: [], unparseable: true, dynamic: false, reason: 'Script exceeds 256 KiB policy inspection limit.' };
  }
  if (depth > MAX_NESTING_DEPTH) {
    return { statements: [], unparseable: true, dynamic: false, reason: 'Script nesting exceeds policy inspection depth.' };
  }

  const isPwsh = shell === 'pwsh';
  const statements = [];
  const nestedBodies = [];
  let dynamic = false;
  let current = '';
  let quote = null; // "'" | '"' | "@'" | '@"'
  const stack = []; // { open, close, start, captureNested }
  const len = script.length;

  const flush = () => {
    const stmt = current.trim();
    current = '';
    if (stmt) statements.push(stmt);
  };

  for (let i = 0; i < len; i++) {
    const ch = script[i];
    const next = script[i + 1];

    // PowerShell here-strings: @'\n...\n'@ and @"\n...\n"@
    if (quote === "@'" || quote === '@"') {
      const endSeq = quote === "@'" ? "'@" : '"@';
      current += ch;
      if (ch === '\n' && script.slice(i + 1, i + 3) === endSeq && (i + 3 >= len || /[\r\n;|\s)\]}]/.test(script[i + 3]))) {
        current += endSeq;
        i += 2;
        quote = null;
      } else if (quote === '@"' && ch === '$' && next === '(') {
        dynamic = true;
      }
      continue;
    }

    if (quote === "'") {
      current += ch;
      if (isPwsh && ch === "'" && next === "'") {
        current += next;
        i++;
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }

    if (quote === '"') {
      current += ch;
      if (isPwsh) {
        if (ch === '`' && i + 1 < len) { current += script[++i]; continue; }
        if (ch === '"' && next === '"') { current += next; i++; continue; }
        if (ch === '$' && next === '(') { dynamic = true; continue; }
        if (ch === '"') quote = null;
      } else {
        if (ch === '\\' && i + 1 < len) { current += script[++i]; continue; }
        if (ch === '`' || (ch === '$' && next === '(')) { dynamic = true; continue; }
        if (ch === '"') quote = null;
      }
      continue;
    }

    // PowerShell block comments <# ... #>
    if (isPwsh && ch === '<' && next === '#') {
      const end = script.indexOf('#>', i + 2);
      if (end === -1) return { statements, unparseable: true, dynamic, reason: 'Unclosed PowerShell block comment.' };
      i = end + 1;
      continue;
    }

    // Line comments when at start of token/statement.
    if (ch === '#' && (i === 0 || /[\s;|&({]/.test(script[i - 1]))) {
      while (i < len && script[i] !== '\n') i++;
      if (stack.length === 0) flush();
      continue;
    }

    // Line continuations.
    if (isPwsh && ch === '`' && next === '\n') { i++; continue; }
    if (!isPwsh && ch === '\\' && next === '\n') { i++; continue; }

    // Escapes outside quotes.
    if (isPwsh && ch === '`' && i + 1 < len) { current += ch + script[++i]; continue; }
    if (!isPwsh && ch === '\\' && i + 1 < len) { current += ch + script[++i]; continue; }

    // Bash backtick command substitution.
    if (!isPwsh && ch === '`') {
      dynamic = true;
      let j = i + 1;
      let closed = false;
      while (j < len) {
        if (script[j] === '\\') { j += 2; continue; }
        if (script[j] === '`') { closed = true; break; }
        j++;
      }
      if (!closed) return { statements, unparseable: true, dynamic, reason: 'Unclosed backtick substitution.' };
      nestedBodies.push(script.slice(i + 1, j));
      current += script.slice(i, j + 1);
      i = j;
      continue;
    }

    // PowerShell here-string start.
    if (isPwsh && ch === '@' && (next === "'" || next === '"') && script[i + 2] === '\n') {
      quote = ch + next;
      current += script.slice(i, i + 3);
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    // Command substitution $( ... ) or PowerShell @( ... ) / $( ... ).
    if ((ch === '$' || (isPwsh && ch === '@')) && next === '(') {
      if (ch === '$') dynamic = true;
      if (stack.length >= MAX_NESTING_DEPTH) {
        return { statements, unparseable: true, dynamic, reason: 'Script nesting exceeds policy inspection depth.' };
      }
      stack.push({ open: '(', close: ')', start: i + 2, captureNested: true });
      current += ch + next;
      i++;
      continue;
    }

    if (ch === '(' || ch === '{') {
      if (stack.length >= MAX_NESTING_DEPTH) {
        return { statements, unparseable: true, dynamic, reason: 'Script nesting exceeds policy inspection depth.' };
      }
      stack.push({ open: ch, close: ch === '(' ? ')' : '}', start: i + 1, captureNested: true });
      current += ch;
      continue;
    }

    if (ch === ')' || ch === '}') {
      const top = stack.pop();
      if (!top || top.close !== ch) {
        return { statements, unparseable: true, dynamic, reason: `Unmatched closing "${ch}".` };
      }
      if (top.captureNested) nestedBodies.push(script.slice(top.start, i));
      current += ch;
      continue;
    }

    // Bash nested heredoc inside script cannot be safely split line-by-line by simple scanner;
    // detect quoted/unquoted nested heredoc and inspect body too.
    if (stack.length === 0) {
      if (ch === '\n' || ch === ';') { flush(); continue; }
      if (ch === '&' && next === '&') { flush(); i++; continue; }
      if (ch === '|' && next === '|') { flush(); i++; continue; }
      if (ch === '|') { flush(); continue; }
      // Bash `&` always ends a command. In PowerShell 7 a trailing `&` starts a background job and the
      // text after it is a separate statement, while a leading `&` is the call operator and stays in place.
      // Redirections such as `2>&1` are never split.
      if (ch === '&' && script[i - 1] !== '>' && script[i - 1] !== '<' && next !== '>' && (!isPwsh || current.trim() !== '')) {
        flush();
        continue;
      }
    }

    current += ch;
  }

  if (quote !== null) {
    return { statements, unparseable: true, dynamic, reason: `Unclosed quote (${quote}).` };
  }
  if (stack.length > 0) {
    return { statements, unparseable: true, dynamic, reason: `Unclosed "${stack.at(-1).open}".` };
  }
  flush();

  const allStatements = [...statements];
  for (const body of nestedBodies) {
    if (!body.trim()) continue;
    const inner = extractShellStatements(body, shell, depth + 1);
    if (inner.unparseable) return { statements: allStatements, unparseable: true, dynamic: true, reason: inner.reason };
    if (inner.dynamic) dynamic = true;
    for (const stmt of inner.statements) allStatements.push(stmt);
  }

  const dynRe = isPwsh ? PWSH_DYNAMIC_RE : BASH_DYNAMIC_RE;
  for (const stmt of allStatements) {
    if (dynRe.test(stmt)) {
      dynamic = true;
      break;
    }
  }

  return { statements: allStatements, topLevel: statements, unparseable: false, dynamic };
}

function parseBashRuleBuckets(projectRules = {}) {
  const buckets = { deny: [], ask: [], allow: [] };
  for (const kind of ['deny', 'ask', 'allow']) {
    for (const raw of Array.isArray(projectRules[kind]) ? projectRules[kind] : []) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      const match = /^Bash(?:\(([\s\S]+)\))?$/.exec(trimmed);
      if (match) {
        buckets[kind].push(match[1]); // undefined means unscoped `Bash`
        continue;
      }
      // Migrate legacy unscoped windows-workspace run rules.
      if (/^mcp__windows[-_]workspace__run$/.test(trimmed)) {
        buckets[kind].push(undefined);
      }
    }
  }
  return buckets;
}

function isNeutralLiteralCd(statement, shell) {
  return shell === 'bash' ? BASH_LITERAL_CD_RE.test(statement) : PWSH_LITERAL_CD_RE.test(statement);
}

const USE_WINDOWS_FILES = 'Look at files with mcp__windows-workspace__read/grep/glob and process them on Windows.';

// Without allowVpsBash, native Read only recovers what this session itself saved on the VPS.
export function createNativeReadHook({ allowVpsBash = false } = {}) {
  return async function beforeRead(input) {
    if (allowVpsBash || input?.tool_name !== 'Read') return {};
    if (isSessionOutput(input.tool_input?.file_path, input)) return {};
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Native Read only opens this session's saved tool output and task logs. ${USE_WINDOWS_FILES}`,
      },
    };
  };
}

function isSessionOutput(file, { session_id: session, transcript_path: transcript }) {
  if (typeof file !== 'string' || path.posix.normalize(file) !== file) return false;
  if (typeof transcript === 'string' && transcript.endsWith('.jsonl')
      && file.startsWith(`${transcript.slice(0, -'.jsonl'.length)}/tool-results/`)) return true;
  const task = /^\/tmp\/claude-\d+\/[^/]+\/([^/]+)\/tasks\/[\w.-]+\.output$/.exec(file);
  return Boolean(task) && task[1] === session;
}

export function evaluateNativeBash(command, {
  projectRules = {},
  allowedShells = ['pwsh', 'bash'],
  allowVpsBash = false,
  terminalEnabled = true,
} = {}) {
  const bashRules = parseBashRuleBuckets(projectRules);
  if (bashRules.deny.some(rule => rule === undefined)) {
    return { kind: 'deny', reason: 'A local Bash permission rule denies all Bash commands.' };
  }

  const hasScopedDeny = bashRules.deny.some(rule => rule !== undefined);
  const hasScopedAsk = bashRules.ask.some(rule => rule !== undefined);
  const parsed = parseDeviceSshCommand(command, { allowedShells: terminalEnabled ? allowedShells : [] });

  if (parsed.kind === 'invalid') {
    if (!allowVpsBash || parsed.always || hasScopedDeny) return { kind: 'deny', reason: parsed.reason };
    return bashRules.ask.length ? { kind: 'ask', reason: parsed.reason } : undefined;
  }

  if (parsed.kind === 'vps') {
    if (!allowVpsBash) {
      return { kind: 'deny', reason: parsed.reason };
    }
    return evaluateShellBody(parsed.command, 'bash', bashRules, { hasScopedDeny, hasScopedAsk });
  }

  if (parsed.kind === 'transfer') {
    if (!allowVpsBash) {
      return { kind: 'deny', reason: `File transfer to the VPS is disabled. ${USE_WINDOWS_FILES}` };
    }
    if (!terminalEnabled) {
      return { kind: 'deny', reason: 'Windows SSH terminal is disabled for this session.' };
    }
    const matches = kind => bashRules[kind].some(pattern => pattern === undefined || matchesBashPattern(pattern, parsed.command));
    if (matches('deny')) return { kind: 'deny', reason: 'A local Bash permission rule denies this transfer command.' };
    if (matches('ask')) return { kind: 'ask', reason: 'A local Bash permission rule requires approval for this transfer command.' };
    if (bashRules.allow.some(pattern => pattern !== undefined && matchesBashPattern(pattern, parsed.command))) {
      return { kind: 'allow' };
    }
    return undefined;
  }

  // parsed.kind === 'heredoc'
  if (!terminalEnabled) {
    return { kind: 'deny', reason: 'Windows SSH terminal is disabled for this session.' };
  }
  return evaluateShellBody(parsed.script, parsed.shell, bashRules, { hasScopedDeny, hasScopedAsk });
}

function evaluateShellBody(script, shell, bashRules, { hasScopedDeny, hasScopedAsk }) {
  const trimmed = script.trim();
  const caseInsensitive = shell === 'pwsh';
  const matchOpts = { caseInsensitive };
  // Match raw script first so multi-line or exact deny patterns hit immediately.
  if (bashRules.deny.some(pattern => pattern !== undefined && matchesBashPattern(pattern, trimmed, matchOpts))) {
    return { kind: 'deny', reason: 'A local Bash permission rule denies this command.' };
  }

  const inspection = extractShellStatements(script, shell);
  if (inspection.unparseable) {
    const reason = `Command could not be reliably parsed for ${shell} policy checks: ${inspection.reason}`;
    if (hasScopedDeny) return { kind: 'deny', reason };
    return bashRules.ask.length ? { kind: 'ask', reason } : undefined;
  }

  const allStatements = inspection.statements;
  const matchesAnyCandidate = (kind, stmt) => {
    const forms = candidateFormsForCheck(stmt, shell);
    return bashRules[kind].some(pattern => pattern !== undefined
      && forms.some(form => matchesBashPattern(pattern, form, matchOpts)));
  };
  if (allStatements.some(stmt => matchesAnyCandidate('deny', stmt))) {
    return { kind: 'deny', reason: 'A local Bash permission rule denies this command.' };
  }

  const dynamic = inspection.dynamic || allStatements.some(stmt => hasObfuscatedCommandWord(stmt, shell));
  if (dynamic && hasScopedDeny) {
    return {
      kind: 'deny',
      reason: `Dynamic ${shell} evaluation or command substitution cannot be verified against local Bash deny rules.`,
    };
  }

  if (bashRules.ask.some(pattern => pattern === undefined || matchesBashPattern(pattern, trimmed, matchOpts))
      || allStatements.some(stmt => matchesAnyCandidate('ask', stmt))) {
    return { kind: 'ask', reason: 'A local Bash permission rule requires approval.' };
  }

  if (dynamic && hasScopedAsk) {
    return { kind: 'ask', reason: `Dynamic ${shell} command requires approval.` };
  }

  const scopedAllows = bashRules.allow.filter(pattern => pattern !== undefined);
  const hasUnscopedAllow = bashRules.allow.some(pattern => pattern === undefined);
  const top = inspection.topLevel ?? allStatements;
  const hasNested = allStatements.length !== top.length;
  if (!dynamic && !hasNested && allStatements.length > 0) {
    const substantive = top.length > 1
      ? top.filter((stmt, idx) => !(idx === 0 && isNeutralLiteralCd(stmt, shell)))
      : top;
    if (substantive.length > 0 && scopedAllows.length > 0
        && substantive.every(stmt => scopedAllows.some(pattern => matchesBashPattern(pattern, stmt, matchOpts)))) {
      return { kind: 'allow' };
    }
    if (hasUnscopedAllow && !hasScopedDeny && !hasScopedAsk) {
      return { kind: 'allow' };
    }
  }
  return undefined;
}

export function createNativeBashHook(options = {}) {
  return async function beforeBash(input) {
    if (input?.tool_name !== 'Bash') return {};
    const command = input?.tool_input?.command;
    const decision = evaluateNativeBash(command, options);
    if (!decision) return {};
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision.kind,
        ...(decision.reason && { permissionDecisionReason: decision.reason }),
      },
    };
  };
}

export function summarizeNativeBashCommand(command) {
  if (typeof command !== 'string') return undefined;
  const parsed = parseDeviceSshCommand(command, { allowedShells: ['pwsh', 'bash'] });
  if (parsed.kind !== 'heredoc') return undefined;
  const lines = parsed.script
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
  const bodyLines = lines.length > 1 && isNeutralLiteralCd(lines[0], parsed.shell) ? lines.slice(1) : lines;
  const preview = bodyLines.join(' ; ').replace(/\s+/g, ' ').trim();
  if (!preview) return undefined;
  const truncated = preview.length > 120 ? preview.slice(0, 117) + '...' : preview;
  return `[${parsed.shell}] ${truncated}`;
}
