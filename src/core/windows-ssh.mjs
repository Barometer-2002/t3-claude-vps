// Adapted from CC Desk Tunnel (https://github.com/sun168567/cc-desk-tunnel, commit 479f0ee).
// Copyright 2026 The CC Desk Tunnel authors. Licensed under the Apache License, Version 2.0.
// See NOTICE in the repository root.

import { execFile, spawn } from 'node:child_process';
import { existsSync as fsExistsSync } from 'node:fs';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ErrorCode } from '../shared/wire.mjs';
import { findGitBash } from './git-bash.mjs';

const RUNTIME_PREFIX = 'claude-vps-ssh-';
const KEY_FILES = {
  hostPrivate: 'host',
  hostPublic: 'host.pub',
  loginPrivate: 'identity',
  loginPublic: 'identity.pub',
};

const failure = (code, message) => Object.assign(new Error(message), { code });
const lastLine = text => String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) ?? '';
const lastLines = text => String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-8).join('\n  ');

export function resolveOpenSshDirectory({
  opensshDir,
  env = process.env,
  existsSync = fsExistsSync,
} = {}) {
  const explicit = opensshDir || env.CLAUDE_VPS_OPENSSH_DIR;
  if (explicit) {
    const dir = path.resolve(explicit);
    if (!existsSync(path.join(dir, 'sshd.exe')) || !existsSync(path.join(dir, 'ssh-keygen.exe'))) {
      throw failure(ErrorCode.NOT_FOUND, `Configured OpenSSH directory is missing sshd.exe or ssh-keygen.exe: ${dir}`);
    }
    return dir;
  }
  const candidates = [];
  if (env.ProgramFiles) candidates.push(path.join(env.ProgramFiles, 'OpenSSH'));
  if (env.SystemRoot) candidates.push(path.join(env.SystemRoot, 'System32', 'OpenSSH'));
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (dir) candidates.push(dir);
  }
  let fallback = null;
  for (const dir of [...new Set(candidates)]) {
    if (!existsSync(path.join(dir, 'sshd.exe')) || !existsSync(path.join(dir, 'ssh-keygen.exe'))) continue;
    if (existsSync(path.join(dir, 'sftp-server.exe'))) return dir;
    fallback ??= dir;
  }
  if (fallback) return fallback;
  throw failure(
    ErrorCode.NOT_FOUND,
    'Win32-OpenSSH sshd.exe was not found. Install OpenSSH Server or configure opensshDir.',
  );
}

export function resolvePwshExecutable({
  pwshExecutable,
  env = process.env,
  existsSync = fsExistsSync,
} = {}) {
  const explicit = pwshExecutable || env.CLAUDE_VPS_PWSH;
  if (explicit) {
    if (path.isAbsolute(explicit) && !existsSync(explicit)) {
      throw failure(ErrorCode.NOT_FOUND, `Configured PowerShell 7 binary not found: ${explicit}`);
    }
    return explicit;
  }
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'pwsh.exe');
    if (existsSync(candidate)) return candidate;
  }
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (!base) continue;
    const candidate = path.join(base, 'PowerShell', '7', 'pwsh.exe');
    if (existsSync(candidate)) return candidate;
  }
  throw failure(
    ErrorCode.NOT_FOUND,
    'PowerShell 7 (pwsh.exe) is required for the local loopback sshd host. Install PowerShell 7 or configure pwshExecutable.',
  );
}

function execute(file, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, encoding: 'utf8', timeout }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.code === 'ENOENT') {
        reject(failure(ErrorCode.NOT_FOUND, `Required executable not found: ${file}`));
        return;
      }
      if (error.killed) {
        reject(failure(ErrorCode.TIMEOUT, `Preparing local sshd timed out after ${Math.round(timeout / 1000)}s.`));
        return;
      }
      const said = lastLine(stderr);
      reject(failure(ErrorCode.UNAVAILABLE, said ? `Preparing local sshd failed: ${said}` : 'Preparing local sshd failed.'));
    });
  });
}

async function waitForHost(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('close', resolve));
  const timer = setTimeout(() => {
    execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  }, 10_000);
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function probeLoopback(port) {
  return new Promise(resolve => {
    const socket = connect(port, '127.0.0.1');
    socket.setTimeout(300);
    const done = ok => { socket.destroy(); resolve(ok); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

let swept = false;
function sweepOrphanDirs(powershell) {
  if (swept) return;
  swept = true;
  const folder = tmpdir().replaceAll("'", "''");
  const script = [
    '$livePids = @{}',
    '$liveLines = @(Get-CimInstance Win32_Process | ForEach-Object { $livePids[[string]$_.ProcessId] = $true; $_.CommandLine }) -join [char]10',
    `Get-ChildItem -LiteralPath '${folder}' -Directory -Filter '${RUNTIME_PREFIX}*' -ErrorAction SilentlyContinue |`,
    '  Where-Object {',
    '    if ($_.LastWriteTime -ge (Get-Date).AddMinutes(-10)) { return $false }',
    '    if ($liveLines.Contains($_.Name)) { return $false }',
    '    $pidFile = Join-Path $_.FullName "owner.pid"',
    '    if (Test-Path -LiteralPath $pidFile) {',
    '      $owner = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue).Trim()',
    '      if ($owner -and $livePids.ContainsKey($owner)) { return $false }',
    '    }',
    '    return $true',
    '  } |',
    '  ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }',
  ].join('\n');
  const child = execFile(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 60_000 },
    () => {},
  );
  child.unref?.();
}

export async function probeWindowsSsh({
  opensshDir,
  pwshExecutable,
  env = process.env,
  existsSync = fsExistsSync,
} = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Local loopback sshd host is only supported on Windows.' };
  }
  const result = { ok: false, opensshDir: null, hasSftpServer: false, pwshPath: null, pwshVersion: null, gitBashPath: null };
  try {
    result.opensshDir = resolveOpenSshDirectory({ opensshDir, env, existsSync });
    result.hasSftpServer = existsSync(path.join(result.opensshDir, 'sftp-server.exe'));
  } catch (error) {
    result.error = error.message;
    return result;
  }
  try {
    result.pwshPath = resolvePwshExecutable({ pwshExecutable, env, existsSync });
    const versionOut = await new Promise((resolve, reject) => {
      execFile(
        result.pwshPath,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
        { windowsHide: true, encoding: 'utf8', timeout: 5000 },
        (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
      );
    });
    result.pwshVersion = versionOut;
    const major = Number(versionOut.split('.', 1)[0]);
    if (!Number.isFinite(major) || major < 7) {
      result.error = `PowerShell 7+ is required (found ${versionOut || 'unknown'}).`;
      return result;
    }
  } catch (error) {
    result.error = error.message;
    return result;
  }
  result.gitBashPath = (await findGitBash({ env, exists: existsSync })) ?? null;
  result.ok = true;
  return result;
}

export async function startWindowsSsh({
  opensshDir,
  pwshExecutable,
  gitBash,
  scriptDirectory,
  env = process.env,
  keys,
  readyMs = 15_000,
  signal,
  onFailure = () => {},
  skipSweep = false,
} = {}) {
  if (process.platform !== 'win32') {
    throw failure(ErrorCode.UNAVAILABLE, 'Local loopback sshd host requires Windows.');
  }
  const resolvedOpenSsh = resolveOpenSshDirectory({ opensshDir, env });
  const powershell = resolvePwshExecutable({ pwshExecutable, env });
  const directory = await mkdtemp(path.join(tmpdir(), RUNTIME_PREFIX));
  if (!skipSweep) sweepOrphanDirs(powershell);
  const bash = gitBash === undefined ? await findGitBash({ env }) : gitBash;
  const scriptPath = name => scriptDirectory
    ? path.join(scriptDirectory, name)
    : fileURLToPath(new URL(name, import.meta.url));

  const children = [];
  let closed = false;
  let closePromise;

  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      if (children.length) await writeFile(path.join(directory, 'stop'), '').catch(() => {});
      await Promise.all(children.map(waitForHost));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    })();
    return closePromise;
  }

  const check = () => {
    if (signal?.aborted || closed) throw failure(ErrorCode.CANCELLED, 'Local sshd startup cancelled.');
  };

  try {
    check();
    await access(path.join(resolvedOpenSsh, 'sshd.exe'));
    await writeFile(path.join(directory, 'owner.pid'), `${process.pid}\n`, 'utf8');
    const port = await availablePort();
    if (keys) {
      await Promise.all(
        Object.entries(KEY_FILES).map(([key, file]) => writeFile(path.join(directory, file), keys[key])),
      );
    }
    const rawMeta = await execute(
      powershell,
      [
        '-NoLogo', '-NoProfile', '-NonInteractive',
        '-File', scriptPath('prepare-ssh.ps1'),
        '-Runtime', directory,
        '-OpenSshDirectory', resolvedOpenSsh,
        '-Port', String(port),
      ],
      Math.max(30_000, readyMs),
    );
    const metadata = JSON.parse(rawMeta);
    if (metadata.unsupportedShell) {
      throw failure(
        ErrorCode.UNAVAILABLE,
        `Unsupported HKLM:\\SOFTWARE\\OpenSSH\\DefaultShell: ${metadata.unsupportedShell}`,
      );
    }
    const usedKeys = Object.fromEntries(
      await Promise.all(
        Object.entries(KEY_FILES).map(async ([key, file]) => [key, await readFile(path.join(directory, file), 'utf8')]),
      ),
    );
    check();

    const childEnv = { ...env };
    if (bash) childEnv.CLAUDE_VPS_BASH = bash;
    else delete childEnv.CLAUDE_VPS_BASH;

    const child = spawn(
      powershell,
      [
        '-NoLogo', '-NoProfile', '-NonInteractive',
        '-File', scriptPath('component-host.ps1'),
        '-Runtime', directory,
        '-OpenSshDirectory', resolvedOpenSsh,
        '-OwnerProcessId', String(process.pid),
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv },
    );
    let hostOutput = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => {
        hostOutput = (hostOutput + chunk.toString('utf8')).slice(-8192);
      });
    }
    children.push(child);
    let hostExited = false;
    child.once('error', error => {
      hostExited = true;
      if (!closed) onFailure(failure(ErrorCode.UNAVAILABLE, `Local sshd host error: ${error.message}`));
    });
    child.once('close', code => {
      hostExited = true;
      if (!closed) {
        const detail = lastLines(hostOutput);
        onFailure(failure(ErrorCode.UNAVAILABLE, detail
          ? `Local sshd host exited (${code ?? 'signal'}): ${detail}`
          : `Local sshd host exited unexpectedly (${code ?? 'signal'}).`));
      }
    });

    let ready = false;
    const deadline = Date.now() + readyMs;
    while (Date.now() < deadline) {
      check();
      if (hostExited) {
        const detail = lastLines(hostOutput);
        throw failure(ErrorCode.UNAVAILABLE, detail ? `Local sshd failed to start: ${detail}` : 'Local sshd exited before listening.');
      }
      if (await probeLoopback(port)) {
        ready = true;
        break;
      }
      await delay(100);
    }
    if (!ready) {
      throw failure(ErrorCode.TIMEOUT, `Local sshd did not start listening within ${Math.round(readyMs / 1000)}s.`);
    }

    return {
      port,
      directory,
      opensshDir: resolvedOpenSsh,
      pwshPath: powershell,
      gitBashPath: bash ?? null,
      username: metadata.username,
      privateKey: metadata.privateKey,
      hostPublicKey: metadata.hostPublicKey,
      shells: bash ? ['pwsh', 'bash'] : ['pwsh'],
      keys: usedKeys,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
