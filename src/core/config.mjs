import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeSshRoutes, parsePortForward } from './ssh.mjs';

const entryDirectory = path.dirname(fileURLToPath(import.meta.url));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function resolveRemoteRelayPath(config) {
  return config.remoteRelay ?? `${(config.remoteRoot ?? '~/.claude-vps/v2').replace(/\/+$/, '')}/current/relay.mjs`;
}

function normalizeStringArray(raw, field) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string' || !item.trim() || /[\0\r\n]/.test(item))) {
    throw new Error(`Invalid bridge config field: ${field}`);
  }
  return [...new Set(raw.map(item => item.trim()))];
}

export async function loadBridgeConfig({
  env = process.env, homeDir = env.USERPROFILE || homedir(), configPath = env.CLAUDE_VPS_CONFIG,
} = {}) {
  const root = path.join(homeDir, '.claude-vps', 'v2');
  const candidates = configPath ? [path.resolve(configPath)] : [
    path.join(root, 'config.json'), path.join(homeDir, '.claude-vps', 'config.json'),
    path.resolve(entryDirectory, '../../bridge-config.local.json'),
  ];
  for (const file of candidates) {
    let raw;
    try { raw = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
    catch (error) {
      if (!configPath && error.code === 'ENOENT') continue;
      throw new Error(`Cannot read bridge config: ${file}`, { cause: error });
    }
    if (!record(raw)) throw new Error('Bridge config must be a JSON object');
    const sshRoutes = normalizeSshRoutes(raw.sshRoutes, raw.sshHost);
    const targets = sshRoutes?.length ? sshRoutes.map(route => typeof route === 'string' ? route : route.host) : [raw.sshHost];
    if (targets.some(target => typeof target !== 'string' || !/^[\w.:%@][\w.:%@-]*$/.test(target))) {
      throw new Error('Bridge config requires valid SSH hosts or aliases');
    }
    const config = {
      ...raw, configPath: file, sshRoutes, homeDir,
      stateDir: path.resolve(path.dirname(file), raw.stateDir ?? path.join(root, 'state')),
      remoteRoot: raw.remoteRoot ?? '~/.claude-vps/v2',
      remoteNode: raw.remoteNode ?? raw.remoteNodeExecutable ?? 'node',
      remoteClaude: raw.remoteClaude ?? raw.remoteClaudeExecutable ?? 'claude',
      remoteWorkspaceRoot: raw.remoteWorkspaceRoot ?? raw.workspaceRoot,
      sshPath: raw.sshPath ?? raw.sshExecutable,
      fastctxPath: raw.fastctxPath,
      opensshDir: raw.opensshDir,
      pwshExecutable: raw.pwshExecutable,
      enableTerminal: raw.enableTerminal,
      allowVpsBash: raw.allowVpsBash === true,
      allowUnsafeChatTerminal: raw.allowUnsafeChatTerminal === true,
      allowedWorkspaceTools: normalizeStringArray(raw.allowedWorkspaceTools, 'allowedWorkspaceTools'),
      disabledWorkspaceTools: normalizeStringArray(raw.disabledWorkspaceTools, 'disabledWorkspaceTools'),
      forwards: normalizeStringArray(raw.forwards, 'forwards'),
    };
    if (config.forwards) {
      for (const spec of config.forwards) parsePortForward(spec);
    }
    if (config.preferredFileMcp !== undefined && (typeof config.preferredFileMcp !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(config.preferredFileMcp))) {
      throw new Error('Invalid bridge config field: preferredFileMcp');
    }
    if (config.enableTerminal !== undefined && typeof config.enableTerminal !== 'boolean') {
      throw new Error('Invalid bridge config field: enableTerminal');
    }
    for (const key of ['remoteRoot', 'remoteNode', 'remoteClaude', 'remoteWorkspaceRoot', 'remoteRelay', 'fastctxPath', 'opensshDir', 'pwshExecutable']) {
      if (config[key] !== undefined && (typeof config[key] !== 'string' || !config[key] || /[\0\r\n]/.test(config[key]))) {
        throw new Error(`Invalid bridge config field: ${key}`);
      }
    }
    return config;
  }
  throw new Error('Bridge config not found. Run manage configure or set CLAUDE_VPS_CONFIG.');
}
