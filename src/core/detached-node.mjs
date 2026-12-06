import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const quote = argument => `"${String(argument).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;

// As in the v1 SSH mux, start Windows workers outside the launcher's Job Object.
// Only Node and the worker entry point are launched here. Work requests use files or pipes.
export async function launchDetachedNode(args, { cwd, env = process.env } = {}) {
  if (process.platform !== 'win32') {
    const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    return;
  }
  const commandLine = [process.execPath, ...args].map(quote).join(' ');
  const argumentsLine = args.map(quote).join(' ');
  const windowsPowerShell = path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `
    $ErrorActionPreference = 'Stop'
    $launched = $false
    try {
      $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
      $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $env:CVPS_WORKER_COMMAND_LINE
        CurrentDirectory = $env:CVPS_WORKER_CWD
        ProcessStartupInformation = $startup
      }
      $launched = $result -and $result.ReturnValue -eq 0
    } catch {}
    if (!$launched) {
      $startup = New-Object System.Diagnostics.ProcessStartInfo
      $startup.FileName = $env:CVPS_WORKER_NODE
      $startup.Arguments = $env:CVPS_WORKER_ARGUMENTS
      $startup.WorkingDirectory = $env:CVPS_WORKER_CWD
      $startup.UseShellExecute = $true
      $startup.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
      [void][System.Diagnostics.Process]::Start($startup)
    }
  `;
  await exec(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    cwd, windowsHide: true, timeout: 10000, env: {
      ...env, CVPS_WORKER_NODE: process.execPath, CVPS_WORKER_CWD: cwd ?? process.cwd(),
      CVPS_WORKER_COMMAND_LINE: commandLine, CVPS_WORKER_ARGUMENTS: argumentsLine,
    },
  });
}
