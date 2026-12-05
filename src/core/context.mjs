// The single place that decides what the model is told when a session starts.
// project.mjs discovers files; this module turns them into prompt text.
import { execFile } from 'node:child_process';
import { type as osType, release as osRelease } from 'node:os';

const maxStatusLines = 20;

function gitStatus(cwd) {
  return new Promise(resolve => {
    execFile('git', ['--no-optional-locks', 'status', '--short', '--branch'],
      { cwd, timeout: 3000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve('');
        const lines = stdout.trimEnd().split('\n');
        const hidden = lines.length - maxStatusLines - 1;
        resolve([...lines.slice(0, maxStatusLines + 1), ...(hidden > 0 ? [`... ${hidden} more changed paths`] : [])].join('\n'));
      });
  });
}

async function environment(project, localServers) {
  const git = project.worktreeRoot ? await gitStatus(project.cwd) : '';
  return [
    '# Where you are working',
    "The project is on the user's Windows machine. You run on a separate Linux relay host, so your built-in environment block shows that host's directory, platform and shell. This is expected and needs no confirmation: for all project work, the facts below apply.",
    `- Project directory: ${project.cwd}${project.worktreeRoot ? '' : ' (not a Git repository)'}`,
    `- Platform: Windows (${osType()} ${osRelease()}), machine ${project.machine}`,
    '- Shell: PowerShell, not bash. Use PowerShell syntax; $null instead of /dev/null.',
    '',
    '# Tools',
    'All project files and commands go through the windows-workspace MCP tools: read, edit, write, list (glob), search (grep), run (shell), job and job_control (background commands).',
    '- Relative paths resolve against the project directory.',
    '- Each run call is a fresh PowerShell with -NoProfile that inherits the environment of the app that started this session. cd, variables and activated environments do not carry over: pass workingDirectory, and activate environments inside the same call.',
    '- For a long command, set a small waitMs and follow it with job.',
    '- The native Read tool only sees the Linux host. For a Windows image or PDF, call media first, then Read the path it returns.',
    '- Link files for the user by their Windows path.',
    ...(localServers.length ? [`- These MCP servers also run on the Windows machine and see its files and applications: ${localServers.join(', ')}.`] : []),
    ...(git ? ['', '# Git status at session start', git] : []),
  ].join('\n');
}

function ruleSections(rules) {
  return rules.map(rule => `# ${rule.path}${rule.attributes.paths ? ` (paths: ${[].concat(rule.attributes.paths).join(', ')})` : ''}\n${rule.body}`);
}

function catalogSections({ skills = [], commands = [], agents = [] }) {
  return [
    ['Skills', 'When a task matches a skill, read its file with windows-workspace read and follow it. Paths it mentions are relative to its folder.', skills],
    ['Commands', 'Prompt templates the user can invoke as /name.', commands],
    ['Agents', 'Role descriptions; read the file before taking on or delegating that role.', agents],
  ].filter(([, , entries]) => entries.length).map(([label, usage, entries]) => [
    `# ${label} on the Windows machine`, usage,
    ...entries.map(item => `- ${item.name}${item.description ? `: ${item.description}` : ''} (${item.path})`),
  ].join('\n'));
}

export async function buildSessionContext({ project, snapshot = {}, localServers = [], hostPrompts = [] }) {
  return {
    bridgePrompt: await environment(project, localServers),
    appendSystemPrompt: [...hostPrompts, ...ruleSections(snapshot.rules ?? []), ...catalogSections(snapshot)]
      .filter(Boolean).join('\n\n'),
  };
}
