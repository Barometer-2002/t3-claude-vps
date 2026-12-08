// Adapted from CC Desk Tunnel (https://github.com/sun168567/cc-desk-tunnel, commit 479f0ee).
// Copyright 2026 The CC Desk Tunnel authors. Licensed under the Apache License, Version 2.0.
// See NOTICE in the repository root.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

function installed() {
  const query = key =>
    new Promise(resolve =>
      execFile(
        'reg.exe',
        ['query', key, '/v', 'InstallPath'],
        { windowsHide: true, timeout: 5000 },
        (error, stdout) =>
          resolve(error ? undefined : /InstallPath\s+REG_\w+\s+(.+)/.exec(stdout)?.[1]?.trim()),
      ),
    );
  return Promise.all(
    ['HKLM', 'HKCU'].map(root => query(`${root}\\SOFTWARE\\GitForWindows`)),
  ).then(roots => roots.filter(Boolean));
}

// Locate Git Bash (bin\bash.exe of Git for Windows), never System32\bash.exe or WindowsApps (WSL).
export async function findGitBash({
  env = process.env,
  roots = installed,
  exists = existsSync,
} = {}) {
  const { join } = win32;
  const candidates = [];
  if (env.CLAUDE_CODE_GIT_BASH_PATH) candidates.push(env.CLAUDE_CODE_GIT_BASH_PATH);
  for (const root of await roots()) candidates.push(join(root, 'bin', 'bash.exe'));
  for (const directory of String(env.PATH ?? env.Path ?? '').split(';')) {
    if (directory && exists(join(directory, 'git.exe'))) {
      candidates.push(
        join(directory, '..', 'bin', 'bash.exe'),
        join(directory, '..', '..', 'bin', 'bash.exe'),
      );
    }
  }
  for (const base of [env.ProgramFiles, env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')]) {
    if (base) candidates.push(join(base, 'Git', 'bin', 'bash.exe'));
  }
  const scoop = env.SCOOP ?? (env.USERPROFILE && join(env.USERPROFILE, 'scoop'));
  if (scoop) candidates.push(join(scoop, 'apps', 'git', 'current', 'bin', 'bash.exe'));
  return candidates.find(candidate => {
    if (!candidate || !exists(candidate)) return false;
    const lower = candidate.replaceAll('/', '\\').toLowerCase();
    return !lower.includes('\\system32\\') && !lower.includes('\\windowsapps\\');
  });
}
