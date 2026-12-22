import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const exec = promisify(execFile);
const required = [
  'NOTICE', 'install.cmd', 'install.ps1', 'uninstall.cmd', 'uninstall.ps1', 'docs/SETUP.md',
  'src/shared/wire.mjs', 'src/remote/relay.mjs', 'src/core/ssh.mjs', 'src/core/project.mjs', 'src/core/context.mjs', 'src/core/hooks.mjs',
  'src/core/workspace.mjs', 'src/core/fastctx.mjs', 'src/core/bash-policy.mjs', 'src/core/windows-ssh.mjs', 'src/core/git-bash.mjs',
  'src/core/prepare-ssh.ps1', 'src/core/component-host.ps1', 'src/core/mcp.mjs', 'src/t3/bridge.mjs',
  'src/t3/adapter.mjs', 'src/cli/manage.mjs', 'src/launcher/launcher.cs',
  'deps/package.json', 'deps/package-lock.json',
  'src/core/config.mjs', 'src/core/transcripts.mjs', 'src/core/socks-connect.mjs',
  'src/shared/mux-streams.mjs', 'src/remote/ssh-mux-server.mjs', 'src/remote/acp-session-mirror.mjs',
  'acp/claude-vps-acp.mjs', 'acp/session-mirror.mjs', 'acp/workspace-presenter.mjs',
];

async function modules(directory) {
  const files = [];
  for (const entry of await fs.readdir(path.join(root, directory), { withFileTypes: true })) {
    const name = `${directory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await modules(name));
    else if (entry.isFile() && name.endsWith('.mjs')) files.push(name);
  }
  return files.sort();
}

function checkDependencies(file, source) {
  const declarations = /\b(?:import\s*(?:\(\s*|(?:[\w*{},\s]+?\s+from\s*)?)|export\s*(?:\*|\{[^}]*\})\s*(?:as\s+\w+\s*)?from\s*)(['"])([^'"\r\n]+)\1/g;
  const specifiers = [...source.matchAll(declarations)].map(match => match[2]);
  if (file === 'src/remote/relay.mjs') {
    // The installed relay resolves its sibling first, with a source-tree fallback.
    for (const match of source.matchAll(/\bnew\s+URL\s*\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url/g)) {
      specifiers.push(match[1]);
    }
  }
  return specifiers.flatMap(specifier => {
    if (specifier.startsWith('node:')) return [];
    const relative = /^\.\.?\//.test(specifier);
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    const relayWire = target === 'src/shared/wire.mjs' || target === 'src/remote/wire.mjs';
    const forbiddenCore = file.startsWith('src/core/') && /^src\/(?:t3|cli|remote)(?:\/|$)/.test(target);
    if (!relative || file === 'src/shared/wire.mjs' || (file === 'src/remote/relay.mjs' && !relayWire) || forbiddenCore) {
      return [`${file} has a forbidden dependency on ${specifier}`];
    }
    return [];
  });
}

async function main() {
  const failures = [];
  const existing = new Set();
  for (const file of required) {
    if (await fs.stat(path.join(root, file)).then(info => info.isFile(), () => false)) existing.add(file);
    else failures.push(`Missing ${file}`);
  }
  for (const file of [...await modules('src'), ...await modules('scripts'), ...required.filter(file => file.startsWith('acp/'))]) {
    const fullPath = path.join(root, file);
    try { await exec(process.execPath, ['--check', fullPath], { windowsHide: true }); }
    catch (error) { failures.push(error.stderr || error.message); }
    if (file.startsWith('src/')) failures.push(...checkDependencies(file, await fs.readFile(fullPath, 'utf8')));
  }
  if (existing.has('acp/claude-vps-acp.mjs')) {
    try { await exec(process.execPath, [path.join(root, 'acp/claude-vps-acp.mjs'), '--self-test', '--pure'], { windowsHide: true }); }
    catch (error) { failures.push(`ACP wrapper check failed. ${error.stderr || error.message}`); }
  }
  if (process.platform === 'win32' && existing.has('src/launcher/launcher.cs') && existing.has('src/cli/manage.mjs')) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-vps-check-'));
    try {
      const { buildLauncher } = await import('../src/cli/manage.mjs');
      await fs.cp(path.join(root, 'src'), path.join(directory, 'src'), { recursive: true });
      await fs.copyFile(path.join(root, 'package.json'), path.join(directory, 'package.json'));
      await buildLauncher(directory, { repoRoot: root, selfTest: existing.has('src/t3/bridge.mjs') });
    } catch (error) { failures.push(`Windows launcher check failed. ${error.stderr || error.message}`); }
    finally { await fs.rm(directory, { recursive: true, force: true }); }
  }
  if (failures.length) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
  } else console.log('PASS v2 source, dependency and platform checks');
}

await main();
