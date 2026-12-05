import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const maxBytes = 2 * 1024 * 1024;
const privateDirectory = /(?:^|\/)(?:node_modules|transactions|runtime-context|state|run|\.claude|\.codex|\.ssh)(?:\/|$)/i;
const privateName = /^(?:config\.json|bridge-config\.json|remote-config\.json|.*\.local\.json|\.env.*)$|\.(?:pem|key|pfx|sqlite|db|log|exe|zip)$/i;
const patterns = [
  ['private-key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g],
  ['api-key', /\bsk-[A-Za-z0-9_-]{16,}\b/g],
  ['github-token', /\b(?:gh[pousr]_\w{20,}|github_pat_\w{20,})\b/g],
  ['bearer-token', /\bBearer[ \t]+(?![\w.-]*(?:placeholder|redacted|example))[A-Za-z0-9._~+\/-]{20,}={0,2}/gi],
  ['literal-secret', /\b(?:api_key|access_token|refresh_token|client_secret)["']?\s*[:=]\s*["'][A-Za-z0-9_./+=-]{24,}["']/gi],
  ['personal-windows-path', /\b[A-Z]:[\\/]+Users[\\/]+(?!YOUR_USER\b|example\b|developer\b|Public\b)[^\\/\r\n"'<>`]+/gi],
];

function publicIPv4(address) {
  const octets = address.split('.').map(Number);
  if (octets.some(octet => octet > 255)) return false;
  const [a, b, c] = octets;
  return address !== '0.0.0.0' && address !== '127.0.0.1' && a !== 10
    && !(a === 192 && (b === 168 || b === 0 && c === 2))
    && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 198 && b === 51 && c === 100) && !(a === 203 && b === 0 && c === 113);
}

function privateEmail(email) {
  const [local, domain] = email.toLowerCase().split('@');
  return !['example.com', 'example.net', 'example.org', 'users.noreply.github.com'].includes(domain)
    && !/\.(?:example|test|invalid|localhost)$/.test(domain)
    && !/^(?:noreply|no-reply)$/.test(local);
}

export function inspectPublicFile(name, data) {
  const issues = [];
  if (privateDirectory.test(name) || privateName.test(path.posix.basename(name))) issues.push('private-or-generated-path');
  if (data.length > maxBytes) issues.push('unexpected-large-source-file');
  let source;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { return [...issues, 'non-text-file-needs-review']; }
  function scan(label, pattern, include = () => true) {
    for (const { 0: value, index } of source.matchAll(pattern)) {
      if (include(value)) issues.push(`${label}:line-${source.slice(0, index).split('\n').length}`);
    }
  }
  for (const [label, pattern] of patterns) scan(label, pattern);
  scan('private-email', /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, privateEmail);
  scan('public-ipv4', /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/g, publicIPv4);
  return [...new Set(issues)];
}

export async function checkPublic({ directory = root, staged = false, report = console.log } = {}) {
  const git = (...args) => execFileSync('git', args, { cwd: directory, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  const index = new Map();
  for (const line of git('ls-files', '--stage', '-z').toString('utf8').split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const [mode, oid, stage] = line.slice(0, tab).split(' ');
    index.set(line.slice(tab + 1), { mode, oid, stage });
  }
  const names = new Set(index.keys());
  if (!staged) {
    for (const name of git('ls-files', '--others', '--exclude-standard', '-z').toString('utf8').split('\0')) {
      if (name) names.add(name);
    }
  }
  let failed = false;
  for (const name of [...names].sort()) {
    let issues;
    if (staged) {
      const { mode, oid, stage } = index.get(name);
      if (stage !== '0' || !/^100[67]/.test(mode)) issues = ['index-entry-needs-review'];
      else issues = inspectPublicFile(name, git('cat-file', 'blob', oid));
    } else {
      const file = path.join(directory, name);
      const info = await fs.lstat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info) continue;
      issues = info.isFile() ? inspectPublicFile(name, await fs.readFile(file)) : ['non-regular-file-needs-review'];
    }
    if (issues.length) {
      report(`${JSON.stringify(name)} ${issues.join(', ')}`);
      failed = true;
    }
  }
  report(`${failed ? 'FAIL' : 'PASS'} Public source checks (${staged ? 'staged index' : 'working tree'}, ${names.size} files)`);
  return failed ? 1 : 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { staged: { type: 'boolean' } } });
  process.exitCode = await checkPublic({ staged: values.staged });
}
