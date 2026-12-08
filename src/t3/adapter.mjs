import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { summarizeNativeBashCommand } from '../core/bash-policy.mjs';
import {
  externalToolsListResult, isReservedWorkspaceServerName, isShadowedExternalTool,
  rememberMcpToolAnnotations, sdkMcpServer, WORKSPACE_SERVER_NAME,
} from '../core/mcp.mjs';
import { ErrorCode, MAX_FRAME_BYTES } from '../shared/wire.mjs';

const usagePrefix = 'cvps-usage-';
const usageWindows = new Set(['five_hour', 'seven_day']);
const workspacePrefix = 'mcp__windows-workspace__';
const fastctxReadOnlyRe = /^mcp__(?:[a-zA-Z0-9_-]+__)?fastctx__(read|grep|glob)$/i;
const toolNames = new Map(Object.entries({
  read: 'Read', grep: 'Grep', glob: 'Glob', edit: 'Edit', write: 'Write',
  list: 'Glob', search: 'Grep',
  run: 'Bash', job: 'Bash', jobs: 'Bash', job_control: 'Bash',
}));
const builtInCommands = new Set(['help', 'clear', 'compact', 'model', 'cost', 'status', 'resume', 'exit', 'quit']);
const persistent = new Set(['projectSettings', 'localSettings']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const taskNotification = frame => frame.origin?.kind === 'task-notification';

function presentInput(kind, input = {}) {
  const { path, offset, limit, startLine, endLine } = input;
  switch (kind) {
    case 'read': {
      if (Array.isArray(input.files) && input.files.length) {
        const first = input.files[0]?.path ?? '';
        const label = input.files.length === 1 ? first : `${first} (+${input.files.length - 1} more)`;
        return defined({ file_path: label });
      }
      return defined({
        file_path: input.file_path ?? path,
        offset: startLine ?? (Number.isInteger(offset) && offset >= 1 ? offset : undefined),
        limit: limit ?? (endLine === undefined ? undefined : endLine - (startLine ?? 1) + 1),
      });
    }
    case 'edit': {
      if (Array.isArray(input.edits) && input.edits.length) {
        return defined({
          file_path: path,
          old_string: input.edits.map(item => item?.oldText ?? '').join('\n...\n'),
          new_string: input.edits.map(item => item?.newText ?? '').join('\n...\n'),
          replace_all: false,
        });
      }
      return defined({ file_path: path, old_string: input.oldText, new_string: input.newText, replace_all: Boolean(input.replaceAll) });
    }
    case 'write': return defined({ file_path: path, content: input.content });
    case 'glob':
    case 'list': return defined({ pattern: input.pattern ?? '*', path });
    case 'grep':
    case 'search': return defined({
      pattern: input.pattern, path, glob: input.glob, type: input.type,
      output_mode: input.output_mode ?? (input.filesOnly ? 'files_with_matches' : input.count ? 'count' : 'content'),
      '-i': (input.case_insensitive || input.ignoreCase) || undefined,
      '-C': input.context, '-B': input.before_context, '-A': input.after_context,
      multiline: input.multiline || undefined, head_limit: input.head_limit ?? limit, offset,
    });
    case 'run': return defined({
      command: input.script ?? (input.executable === undefined ? undefined
        : [input.executable, ...(input.args ?? [])].map(arg => /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ')),
    });
    case 'job': return { command: `job ${input.operation ?? 'status'} ${input.jobId ?? ''}`.trimEnd() };
    case 'jobs': return { command: 'jobs' };
    case 'job_control': return { command: `job ${input.operation ?? 'cancel'} ${input.jobId ?? ''}`.trimEnd() };
    default: return input;
  }
}

function workspaceKind(name) {
  if (typeof name !== 'string' || !name.startsWith(workspacePrefix)) return;
  const kind = name.slice(workspacePrefix.length);
  if (toolNames.has(kind)) return kind;
}

function fastctxKind(name) {
  if (typeof name !== 'string') return;
  return fastctxReadOnlyRe.exec(name)?.[1]?.toLowerCase();
}

function presentFastctxCall(kind, input = {}) {
  if (kind === 'read') {
    if (typeof input.file_path !== 'string' || !input.file_path.trim()) return null;
    return {
      name: 'Read',
      input: defined({
        file_path: input.file_path,
        offset: Number.isInteger(input.offset) && input.offset >= 1 ? input.offset : undefined,
        limit: Number.isInteger(input.limit) && input.limit > 0 ? input.limit : undefined,
      }),
    };
  }
  if (kind === 'grep') {
    if (typeof input.pattern !== 'string' || !input.pattern) return null;
    return {
      name: 'Grep',
      input: defined({
        pattern: input.pattern, path: input.path, glob: input.glob,
        output_mode: input.output_mode ?? 'content',
        '-i': input.case_insensitive || undefined,
        '-C': input.context, '-B': input.before_context, '-A': input.after_context,
        multiline: input.multiline || undefined,
      }),
    };
  }
  if (kind === 'glob') {
    if (typeof input.pattern !== 'string' || !input.pattern.trim()) return null;
    return {
      name: 'Glob',
      input: defined({ pattern: input.pattern, path: input.path }),
    };
  }
  return null;
}

function extractResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(block => (typeof block === 'string' ? block : (block?.type === 'text' ? block.text : ''))).filter(Boolean).join('\n');
  }
  return '';
}

function hasMixedContentBlocks(content) {
  return Array.isArray(content) && content.some(block => block && typeof block === 'object' && block.type !== 'text');
}

function presentFastctxResult(tool, block) {
  if (block.is_error) return {};
  const preserveBlocks = hasMixedContentBlocks(block.content);
  const text = extractResultText(block.content);
  const lines = text.trimEnd() ? text.trimEnd().split(/\r?\n/) : [];
  if (tool.fastctx === 'read') {
    const filePath = tool.input.file_path ?? tool.input.files?.[0]?.path ?? '';
    const startLine = Number.isInteger(tool.input.offset) ? tool.input.offset : 1;
    return {
      ...(preserveBlocks ? {} : { text }),
      result: preserveBlocks
        ? { type: 'media', file: { filePath, numLines: lines.length, startLine, totalLines: startLine - 1 + lines.length } }
        : { type: 'text', file: { filePath, content: text, numLines: lines.length, startLine, totalLines: startLine - 1 + lines.length } },
    };
  }
  if (tool.fastctx === 'grep') {
    const mode = tool.input.output_mode ?? 'content';
    const filenames = [...new Set(lines.filter(l => l.trim() && !l.startsWith('(Complete') && !l.startsWith('(Partial') && l !== '--')
      .map(l => mode === 'files_with_matches' ? l.trim() : (!/^\d+[:-]/.test(l) ? /^([A-Za-z]:[\\/].+|[^:\s]+?)(?::\d+|$)/.exec(l)?.[1] : null))
      .filter(Boolean))];
    return { text: text || 'No matches found.', result: { mode, filenames, numFiles: filenames.length, content: text, numLines: lines.length } };
  }
  if (tool.fastctx === 'glob') {
    const filenames = lines.filter(l => l.trim() && !l.startsWith('(Complete') && !l.startsWith('(Partial'));
    const truncated = lines.some(l => l.startsWith('(Partial'));
    return { text: text || '(no matching files)', result: { filenames, numFiles: filenames.length, durationMs: 0, truncated } };
  }
  return {};
}

function sessionPermissions(updates) {
  if (!Array.isArray(updates)) return updates;
  return updates.map(update => update?.type !== 'setMode' && persistent.has(update?.destination)
    ? { ...update, destination: 'session' } : update);
}

// Decode the workspace's unified diff into the native Edit/Write hunk schema.
function structuredPatch(diff = '') {
  const hunks = [];
  let hunk;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@ ')) {
      const [, oldRange, newRange] = line.split(' ');
      const [oldStart, oldLines = 1] = oldRange.slice(1).split(',').map(Number);
      const [newStart, newLines = 1] = newRange.slice(1).split(',').map(Number);
      hunk = { oldStart, oldLines, newStart, newLines, lines: [] };
      hunks.push(hunk);
    } else if (hunk && line && ' +-\\'.includes(line[0])) {
      hunk.lines.push(line);
    }
  }
  return hunks;
}

function presentation(tool, event, block) {
  const { kind, input } = tool;
  const filePath = event.path ?? input.file_path ?? input.path;
  const preserveBlocks = hasMixedContentBlocks(block?.content);
  switch (kind) {
    case 'read': {
      const content = event.content ?? '';
      const startLine = event.startLine ?? 1;
      const numLines = event.numLines ?? (content ? content.split('\n').length : 0);
      const totalLines = event.totalLines ?? (startLine - 1 + numLines);
      if (preserveBlocks || event.mediaCount > 0) {
        return {
          result: { type: 'media', file: { filePath, numLines, startLine, totalLines } },
        };
      }
      if (event.endLine !== undefined) {
        const lines = event.startLine ? content.split('\n') : [];
        return {
          text: lines.map((line, i) => `${event.startLine + i}\t${line}`).join('\n'),
          result: { type: 'text', file: { filePath, content, numLines: event.startLine ? event.endLine - event.startLine + 1 : 0, startLine: event.startLine, totalLines: event.totalLines } },
        };
      }
      return {
        text: content,
        result: { type: 'text', file: { filePath, content, numLines, startLine, totalLines } },
      };
    }
    case 'edit':
    case 'write': {
      const patch = event.structuredPatch ?? structuredPatch(event.unifiedDiff);
      const create = event.changeKind === 'add';
      const text = create ? `File created successfully at: ${filePath}` : patch.length
        ? `The file ${filePath} has been updated successfully.` : `The file ${filePath} was unchanged.`;
      const fields = kind === 'edit'
        ? {
          oldString: Array.isArray(input.edits) ? input.edits.map(item => item?.oldText ?? '').join('\n...\n') : input.oldText,
          newString: Array.isArray(input.edits) ? input.edits.map(item => item?.newText ?? '').join('\n...\n') : input.newText,
          replaceAll: Boolean(input.replaceAll),
          userModified: false,
        }
        : { type: create ? 'create' : 'update', content: input.content };
      return { text, result: { ...fields, filePath, structuredPatch: patch } };
    }
    case 'glob':
    case 'list': {
      if (Array.isArray(event.filenames)) {
        const text = event.filenames.join('\n') || '(no matching files)';
        return {
          text,
          result: { filenames: event.filenames, numFiles: event.filenames.length, durationMs: 0, truncated: Boolean(event.truncated) },
        };
      }
      const filenames = (event.entries ?? []).map(entry => entry.path);
      return {
        text: (event.entries ?? []).map(entry => entry.name + (entry.type === 'directory' ? '/' : '')).join('\n') || '(empty directory)',
        result: { filenames, numFiles: filenames.length, durationMs: 0, truncated: event.nextOffset != null },
      };
    }
    case 'grep':
    case 'search': {
      if (Array.isArray(event.filenames) && typeof event.content === 'string') {
        const mode = event.outputMode ?? input.output_mode ?? 'files_with_matches';
        const content = event.content || 'No matches found.';
        return {
          text: content,
          result: { mode, filenames: event.filenames, numFiles: event.filenames.length, content, numLines: event.numLines ?? 0 },
        };
      }
      const mode = event.outputMode ?? (input.filesOnly ? 'files_with_matches' : input.count ? 'count' : 'content');
      const matches = event.matches ?? [];
      const filenames = [...new Set(matches.map(match => match.path))];
      const content = mode === 'files_with_matches'
        ? (filenames.join('\n') || 'No matches found.')
        : mode === 'count'
          ? (matches.map(match => `${match.path}:${match.count ?? match.content}`).join('\n') || 'No matches found.')
          : (matches.map(match => `${match.path}:${match.line}: ${match.content}`).join('\n') || 'No matches found.');
      return { text: content, result: { mode, filenames, numFiles: filenames.length, content, numLines: matches.length } };
    }
    case 'run':
    case 'job':
    case 'job_control': {
      const stdout = event.stdout ?? (event.stream === 'stdout' ? event.output : '');
      const stderr = event.stderr ?? (event.stream === 'stderr' ? event.output : '');
      const text = [stdout, stderr && `[stderr]\n${stderr}`, event.truncated && '[output truncated]',
        event.status && `[${event.status}${event.exitCode != null ? `, exitCode=${event.exitCode}` : ''}]`]
        .filter(Boolean).join('\n\n');
      return { text, result: { stdout, stderr, interrupted: event.status === 'killed', isImage: false } };
    }
    default: return {};
  }
}

function usageEvents(response, sessionId, reportedWindows) {
  if (!response?.rate_limits_available) return [];
  const events = [];
  for (const rateLimitType of usageWindows) {
    if (reportedWindows.has(rateLimitType)) continue;
    const window = response.rate_limits?.[rateLimitType];
    if (!Number.isFinite(window?.utilization)) continue;
    const reset = Date.parse(window.resets_at);
    events.push({
      type: 'rate_limit_event', uuid: randomUUID(), session_id: sessionId,
      rate_limit_info: {
        rateLimitType, utilization: Math.max(0, window.utilization) / 100,
        ...(Number.isFinite(reset) && { resetsAt: Math.floor(reset / 1000) }),
      },
    });
  }
  return events;
}

// The native tool name and input a local hook expects for a workspace tool call.
export function nativeToolCall(name, input) {
  const kind = workspaceKind(name);
  return kind ? { name: toolNames.get(kind), input: presentInput(kind, input) } : { name, input };
}

export function createT3Adapter({
  mcpRouter, mediaPathMap = new Map(), snapshot = {}, sendToRelay, writeToHost,
  onInterrupt = () => {}, getUsageTimeoutMs = 2000, usageIntervalMs = 10000,
  baseExternalServers = {}, baseSdkServers = {}, probeOnly = false, initialSessionId, hookBridge,
  initialPermissionMode = 'default', localPermissions = () => undefined, mergeAppendPrompt,
}) {
  const approvals = new Map();
  const explicitApprovals = new Map();
  const localApprovals = new Map();
  const pendingModes = new Map();
  const hostDiscovery = new Map();
  const hostAnnotations = new Map();
  const toolUses = new Map();
  const streams = new Map();
  const reservedCommands = new Set(builtInCommands);
  const commands = new Map([...snapshot.commands ?? [], ...snapshot.skills ?? []].map(entry => [entry.name, entry]));
  let externalServers = new Map(Object.entries(baseExternalServers));
  let sdkServerConfigs = new Map(Object.entries(baseSdkServers));
  let initialized = false;
  let queue = Promise.resolve();
  let turn;
  let usage;
  let lastUsageAt = -Infinity;
  let closed = false;
  let sessionId = initialSessionId;
  let permissionMode = initialPermissionMode;
  const effectiveMode = () => [...pendingModes.values()].includes('plan') ? 'plan' : permissionMode;
  const toolPolicy = (server, tool, args, mode) => localPermissions(server, tool, args, mode,
    mcpRouter.isOwnedServer(server) ? mcpRouter.isDiscoveredReadOnly?.(server, tool) : hostAnnotations.get(server)?.get(tool));

  function toRelay(message, line = typeof message === 'string' ? message : JSON.stringify(message)) {
    const frame = { type: 'claude_in', line };
    const response = message?.type === 'control_response' ? message.response : undefined;
    const mcpReply = response?.response?.mcp_response;
    // The wire embeds the Claude line as a JSON string, so quotes and backslashes count twice.
    if (mcpReply && line.length * 6 + 64 > MAX_FRAME_BYTES
        && Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES) {
      frame.line = JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success', request_id: response.request_id,
          response: { mcp_response: {
            jsonrpc: '2.0', id: mcpReply.id ?? null,
            error: { code: -32000, message: 'MCP response exceeds the bridge frame limit. Request a smaller result.',
              data: { code: ErrorCode.FRAME_TOO_LARGE } },
          } },
        },
      });
    }
    return sendToRelay(frame);
  }
  const toHost = message => writeToHost(typeof message === 'string' ? message : JSON.stringify(message));
  const enqueue = work => {
    const next = queue.then(work);
    queue = next.catch(() => {});
    return next;
  };

  function answerPermission(id, answer) {
    toRelay({ type: 'control_response', response: { subtype: 'success', request_id: id, response: answer } });
  }

  function cancelLocalApprovals() {
    for (const finish of localApprovals.values()) finish(false);
    explicitApprovals.clear();
  }

  function requestLocalApproval(server, tool, args, toolUseId, reason) {
    if (closed) return Promise.resolve(false);
    const id = 'cvps-approval-' + randomUUID();
    const display = nativeToolCall(`mcp__${server}__${tool}`, args);
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(false), 60000);
      function finish(allowed) {
        clearTimeout(timer);
        localApprovals.delete(id);
        if (!allowed && !closed) toHost({ type: 'control_cancel_request', request_id: id });
        resolve(allowed);
      }
      localApprovals.set(id, finish);
      toHost({ type: 'control_request', request_id: id, request: {
        subtype: 'can_use_tool', tool_name: display.name, input: display.input, decision_reason: reason,
        tool_use_id: toolUseId ?? id,
      } });
    });
  }

  function mapPath(value, reverse = false) {
    if (typeof value !== 'string') return value;
    const map = typeof mediaPathMap === 'function' ? mediaPathMap() : mediaPathMap;
    if (!reverse && map.has(value)) return map.get(value);
    const normalize = file => file.replaceAll('\\', '/');
    const requested = normalize(value);
    const relative = file => {
      const normalized = normalize(file);
      const index = normalized.lastIndexOf('/.bridge-media/');
      return index < 0 ? normalized : normalized.slice(index + 1);
    };
    for (const [remote, local] of map) {
      if (reverse && normalize(local).toLowerCase() === requested.toLowerCase()) return remote;
      if (!reverse && !requested.startsWith('/') && relative(remote) === requested.replace(/^\.\//, '')) return local;
    }
    return value;
  }

  function mapFiles(input, reverse = false) {
    if (!record(input) || typeof input.file_path !== 'string') return input;
    const mapped = mapPath(input.file_path, reverse);
    return mapped === input.file_path ? input : { ...input, file_path: mapped };
  }

  function mapReadResult(result) {
    if (!record(result)) return result;
    const mapFile = file => {
      const mapped = mapFiles(file);
      if (typeof mapped.filePath !== 'string') return mapped;
      const filePath = mapPath(mapped.filePath);
      return filePath === mapped.filePath ? mapped : { ...mapped, filePath };
    };
    const mapped = mapFile(result);
    if (!record(result.file)) return mapped;
    const file = mapFile(result.file);
    return file === result.file ? mapped : { ...mapped, file };
  }

  function displayTool(name, input, id) {
    if (name === 'Bash' && record(input) && typeof input.command === 'string') {
      const summary = summarizeNativeBashCommand(input.command);
      if (summary && !input.description) {
        return { name: 'Bash', input: { ...input, description: summary } };
      }
      return;
    }
    const kind = workspaceKind(name);
    if (!kind && name !== 'Read') {
      const fc = fastctxKind(name);
      if (!fc) return;
      const original = record(input) ? input : {};
      const presented = presentFastctxCall(fc, original);
      if (!presented) return;
      if (typeof id === 'string') toolUses.set(id, { fastctx: fc, input: original });
      return presented;
    }
    const original = record(input) ? input : {};
    const displayName = toolNames.get(kind) ?? name;
    const native = presentInput(kind, original);
    const displayInput = displayName === 'Read' ? mapFiles(native) : native;
    if (typeof id === 'string') toolUses.set(id, { kind, input: original });
    return { name: displayName, input: displayInput };
  }

  function streamOutput(frame, line) {
    const { event, parent_tool_use_id: parent = null } = frame;
    if (!event) return toHost(line);
    if (event.type === 'message_start' || event.type === 'message_stop') {
      streams.delete(parent);
      return toHost(line);
    }
    const { index } = event;
    if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
      const block = event.content_block;
      const display = displayTool(block.name, block.input, block.id);
      if (!display) return toHost(line);
      const slots = streams.get(parent) ?? new Map();
      slots.set(index, { block, json: '', bytes: 0 });
      streams.set(parent, slots);
      return toHost({ ...frame, event: { ...event, content_block: { ...block, ...display } } });
    }
    const slots = streams.get(parent);
    const slot = slots?.get(index);
    if (!slot) return toHost(line);
    if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta') {
      // Emit one complete native input delta so the host never sees partial MCP arguments.
      if (typeof event.delta.partial_json !== 'string') return;
      slot.bytes += Buffer.byteLength(event.delta.partial_json);
      if (slot.bytes <= MAX_FRAME_BYTES) slot.json += event.delta.partial_json;
      return;
    }
    if (event.type !== 'content_block_stop') return toHost(line);
    slots.delete(index);
    if (!slots.size) streams.delete(parent);
    if (slot.json) {
      let input;
      try { input = JSON.parse(slot.json); } catch { /* The final assistant block also carries the input. */ }
      if (record(input) && slot.bytes <= MAX_FRAME_BYTES) {
        const display = displayTool(slot.block.name, input, slot.block.id);
        toHost({ ...frame, event: { type: 'content_block_delta', index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(display.input) } } });
      }
    }
    return toHost(line);
  }

  function toolResults(frame, line) {
    const { content } = frame.message;
    const resultBlocks = content.filter(block => block?.type === 'tool_result');
    if (!resultBlocks.some(block => toolUses.has(block.tool_use_id))) return toHost(line);
    const { tool_use_result: originalResult, ...rest } = frame;
    let index = 0;
    let untouched = [];
    const emit = (blocks, result) => {
      const uuid = index++ && frame.uuid ? randomUUID() : rest.uuid;
      toHost({ ...rest, ...(uuid !== undefined && { uuid }), message: { ...frame.message, content: blocks },
        ...(result !== undefined && { tool_use_result: result }) });
    };
    for (const block of content) {
      const tool = block?.type === 'tool_result' && toolUses.get(block.tool_use_id);
      if (!tool) {
        untouched.push(block);
        continue;
      }
      if (untouched.length) { emit(untouched); untouched = []; }
      toolUses.delete(block.tool_use_id);
      if (tool.fastctx) {
        const { text, result } = presentFastctxResult(tool, block);
        emit([text === undefined ? block : { ...block, content: text }], result);
        continue;
      }
      if (!tool.kind) {
        const result = resultBlocks.length === 1 ? mapReadResult(originalResult) : undefined;
        const content = record(block.content) ? mapReadResult(block.content) : block.content;
        emit([{ ...block, content }], result);
        continue;
      }
      const event = mcpRouter.consumeUiEvent(block.tool_use_id);
      const { text, result } = event && !block.is_error ? presentation(tool, event, block) : {};
      emit([text === undefined ? block : { ...block, content: text }], result);
    }
    if (untouched.length) emit(untouched);
  }

  function fetchUsage() {
    if (closed || usage) return Promise.resolve();
    return new Promise(resolve => {
      const id = usagePrefix + randomUUID();
      const timer = setTimeout(() => settle(), getUsageTimeoutMs);
      function settle(response) {
        clearTimeout(timer);
        if (usage?.id === id) usage = undefined;
        resolve(response);
      }
      usage = { id, settle };
      try {
        if (toRelay({ type: 'control_request', request_id: id, request: { subtype: 'get_usage', skip_behaviors: true } }) === false) settle();
      } catch { settle(); }
    });
  }

  async function relayMcp(frame, line) {
    const { server_name, message } = frame.request;
    const owned = mcpRouter.isOwnedServer(server_name);
    if (message?.method === 'tools/call') {
      const tool = message.params?.name;
      const args = message.params?.arguments;
      const toolUseId = message.params?._meta?.['claudecode/toolUseId'];
      const reject = reason => answerPermission(frame.request_id, { mcp_response: {
        jsonrpc: '2.0', id: message.id, error: { code: -32000, message: reason },
      } });
      if (!owned && isShadowedExternalTool(server_name, tool)) {
        return reject(`Duplicate external MCP tool ${server_name}/${tool} is disabled in favor of built-in windows-workspace tools.`);
      }
      const mode = effectiveMode();
      const decision = await toolPolicy(server_name, tool, args, mode);
      if (closed) return;
      const explicit = explicitApprovals.get(toolUseId);
      explicitApprovals.delete(toolUseId);
      const approved = explicit && explicit.tool === `mcp__${server_name}__${tool}` && isDeepStrictEqual(explicit.input, args);
      if (decision?.kind === 'deny' || (decision?.kind === 'ask' && !approved
          && !await requestLocalApproval(server_name, tool, args, toolUseId, decision.reason))) {
        return reject(decision.reason);
      }
      if (closed) return;
      if (owned !== mcpRouter.isOwnedServer(server_name)) return reject('MCP server changed during the tool request. Try again.');
    } else if (!owned && message?.method === 'tools/list' && Object.hasOwn(message, 'id')) {
      hostDiscovery.set(frame.request_id, { server: server_name, id: message.id, cursor: message.params?.cursor });
    }
    if (!owned) return toHost(line);
    const ctx = { sessionId: frame.session_id ?? sessionId };
    // Discovery may be part of Claude's initialize handshake. Never await the MCP reply here.
    return Promise.resolve().then(() => mcpRouter.handleMcpMessage(server_name, message, ctx))
      .then(mcp_response => ({ subtype: 'success', response: { mcp_response } }),
        () => ({ subtype: 'error', error: 'Bridge MCP request failed' }))
      .then(response => {
        if (!closed) return toRelay({ type: 'control_response', response: { ...response, request_id: frame.request_id } });
      });
  }

  // Hooks may take seconds, so they answer outside the ordered output queue.
  // PreToolUse hooks fail closed so policy checks are never bypassed on error.
  function relayHook(message) {
    const { callback_id, input } = message.request;
    const isPreToolUse = input?.hook_event_name === 'PreToolUse';
    const failClosed = reason => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    });
    const validDecisions = new Set(['allow', 'deny', 'ask']);
    return hookBridge.run(callback_id, input).then(
      response => {
        if (isPreToolUse) {
          if (!response || typeof response !== 'object' || Array.isArray(response)) {
            return failClosed('Local PreToolUse hook returned an invalid response.');
          }
          const decision = response.hookSpecificOutput?.permissionDecision;
          if (decision !== undefined && !validDecisions.has(decision)) {
            return failClosed('Local PreToolUse hook returned an invalid permissionDecision.');
          }
        }
        return response;
      },
      error => isPreToolUse
        ? failClosed(`Local PreToolUse hook failed: ${error?.message || 'unknown error'}`)
        : ({ systemMessage: `Local hook error: ${error?.message || 'unknown error'}` }),
    ).then(response => {
      if (!closed) toRelay({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
    });
  }

  function handleRelayFrame(frame) {
    if (frame?.type === 'exit' || frame?.type === 'close') return close();
    if (frame?.type !== 'claude_out' || typeof frame.line !== 'string') return queue;
    const { line } = frame;
    let message;
    try { message = JSON.parse(line); } catch { return enqueue(() => toHost(line)); }
    if (!record(message)) return enqueue(() => toHost(line));
    hookBridge?.observe?.(message);
    const requestId = message.response?.request_id;
    if (message.type === 'control_response' && pendingModes.has(requestId)) {
      if (message.response.subtype === 'success') permissionMode = pendingModes.get(requestId);
      pendingModes.delete(requestId);
    }
    if (message.type === 'system' && message.subtype === 'init' && typeof message.permissionMode === 'string') {
      permissionMode = message.permissionMode;
    }
    // The result handler waits for this reply, so it must bypass the ordered queue.
    if (message.type === 'control_response' && typeof requestId === 'string' && requestId.startsWith(usagePrefix)) {
      if (requestId === usage?.id) usage.settle(message.response.subtype === 'success' ? message.response.response : undefined);
      return Promise.resolve();
    }
    if (message.type === 'control_request' && message.request?.subtype === 'hook_callback'
        && hookBridge?.owns(message.request.callback_id)) return relayHook(message).catch(() => close());
    const currentTurn = turn;
    const ending = message.type === 'result' && !taskNotification(message);
    if (ending && currentTurn) currentTurn.ending = true;
    return enqueue(async () => {
      sessionId = message.session_id ?? sessionId;
      if (ending) {
        if (!probeOnly && currentTurn && !currentTurn.aborted && !closed && !usage) {
          if (currentTurn.windows.size >= usageWindows.size) {
            lastUsageAt = performance.now();
          } else if (performance.now() - lastUsageAt >= usageIntervalMs) {
            lastUsageAt = performance.now();
            const response = await fetchUsage();
            if (!currentTurn.aborted && !closed) {
              for (const event of usageEvents(response, sessionId, currentTurn.windows)) toHost(event);
            }
          }
        }
        mcpRouter.clearTurn();
        cancelLocalApprovals();
        toolUses.clear();
        approvals.clear();
        streams.clear();
        if (turn === currentTurn) turn = undefined;
        return toHost(line);
      }
      if (message.type === 'rate_limit_event') {
        const window = message.rate_limit_info?.rateLimitType;
        if (usageWindows.has(window)) currentTurn?.windows.add(window);
      }
      if (message.type === 'system' && message.subtype === 'init') {
        for (const name of Array.isArray(message.slash_commands) ? message.slash_commands : []) {
          if (typeof name === 'string') reservedCommands.add(name.replace(/^\//, '').toLowerCase());
        }
      }
      if (message.type === 'control_request' && message.request?.subtype === 'mcp_message') {
        if (!closed) void relayMcp(message, line).catch(() => { close(); });
        return;
      }
      if (message.type === 'control_request' && message.request?.subtype === 'can_use_tool') {
        const request = message.request;
        if (typeof request.permissionMode === 'string') permissionMode = request.permissionMode;
        const tool = /^mcp__(.+?)__(.+)$/.exec(request.tool_name);
        const decision = tool
          ? await toolPolicy(tool[1], tool[2], request.input, effectiveMode())
          : request.tool_name === 'Bash'
            ? await toolPolicy('native', 'Bash', request.input, effectiveMode())
            : undefined;
        if (decision?.kind === 'deny') return answerPermission(message.request_id, { behavior: 'deny', message: decision.reason });
        if (decision?.kind === 'allow') return answerPermission(message.request_id, { behavior: 'allow', updatedInput: request.input });
        approvals.set(message.request_id, request);
        const display = displayTool(request.tool_name, request.input, request.tool_use_id);
        if (!display) return decision?.reason
          ? toHost({ ...message, request: { ...request, decision_reason: decision.reason } }) : toHost(line);
        return toHost({ ...message, request: {
          ...request, tool_name: display.name, input: display.input,
          ...(decision?.reason && { decision_reason: decision.reason }),
          ...(workspaceKind(request.tool_name) && Object.hasOwn(request, 'permission_suggestions')
            && { permission_suggestions: sessionPermissions(request.permission_suggestions) }),
        } });
      }
      if (message.type === 'control_cancel_request') approvals.delete(message.request_id);
      if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
        let changed = false;
        const content = message.message.content.map(block => {
          if (block?.type !== 'tool_use') return block;
          const display = displayTool(block.name, block.input, block.id);
          if (!display) return block;
          changed = true;
          return { ...block, ...display };
        });
        if (changed) return toHost({ ...message, message: { ...message.message, content } });
      }
      if (message.type === 'stream_event') return streamOutput(message, line);
      if (message.type === 'user' && Array.isArray(message.message?.content)) return toolResults(message, line);
      return toHost(line);
    });
  }

  function initializeRequest(message) {
    if (probeOnly) return message;
    const request = { ...message.request };
    if (hookBridge) request.hooks = hookBridge.register(request.hooks ?? undefined);
    if (mergeAppendPrompt && (request.appendSystemPrompt === undefined || typeof request.appendSystemPrompt === 'string')) {
      request.appendSystemPrompt = mergeAppendPrompt(request.appendSystemPrompt ?? '');
    }
    return { ...message, request };
  }

  function hostMcp(message, key) {
    const request = message.request;
    const servers = request[key] ?? {};
    if (!record(servers) || Object.keys(servers).some(isReservedWorkspaceServerName)) {
      return enqueue(() => toHost({ type: 'control_response', response: {
        subtype: 'error', request_id: message.request_id, error: 'Invalid MCP servers or reserved windows-workspace server name',
      } }));
    }
    hostDiscovery.clear();
    hostAnnotations.clear();
    const next = new Map(Object.entries(baseExternalServers));
    const sdk = new Map(Object.entries(baseSdkServers));
    for (const [name, definition] of Object.entries(servers)) {
      if (definition?.type === 'sdk') {
        if (externalServers.has(name)) next.set(name, externalServers.get(name));
        else sdk.set(name, sdkMcpServer(name, definition));
      } else next.set(name, definition);
    }
    if (next.size || externalServers.size) {
      const cleanup = mcpRouter.updateServers(probeOnly ? {} : next);
      // The router installs definitions synchronously and closes superseded clients in the background.
      void Promise.resolve(cleanup).catch(() => {});
    }
    const owned = probeOnly ? [] : [...new Set([WORKSPACE_SERVER_NAME, ...mcpRouter.listOwnedServerNames()])];
    externalServers = new Map(owned.filter(name => next.has(name)).map(name => [name, next.get(name)]));
    sdkServerConfigs = new Map(sdk);
    const stubs = Object.fromEntries([...sdk, ...owned.map(name => [name, sdkMcpServer(name, externalServers.get(name))])]);
    return toRelay({ ...message, request: { ...request, [key]: stubs } });
  }

  function approval(message, line) {
    const { response } = message;
    const discovery = hostDiscovery.get(response?.request_id);
    if (discovery) {
      hostDiscovery.delete(response.request_id);
      const reply = response.response?.mcp_response;
      if (response.subtype === 'success' && reply?.id === discovery.id && reply.result) {
        // Host-provided servers are discovered on demand like local ones; only t3-code keeps its alwaysLoad hints.
        const filteredResult = externalToolsListResult(discovery.server, reply.result, sdkServerConfigs.get(discovery.server));
        const previous = discovery.cursor === undefined ? undefined : hostAnnotations.get(discovery.server);
        hostAnnotations.set(discovery.server, rememberMcpToolAnnotations(previous, filteredResult));
        if (filteredResult !== reply.result) {
          return toRelay({
            ...message,
            response: {
              ...response,
              response: { ...response.response, mcp_response: { ...reply, result: filteredResult } },
            },
          });
        }
      }
      return toRelay(message, line);
    }
    const local = localApprovals.get(response?.request_id);
    if (local) return local(response.subtype === 'success' && response.response?.behavior === 'allow');
    const original = approvals.get(response?.request_id);
    approvals.delete(response?.request_id);
    const answer = response?.response;
    if (!original || response.subtype !== 'success' || !record(answer)) return toRelay(message, line);
    if (answer.behavior === 'allow' && typeof original.tool_use_id === 'string') {
      explicitApprovals.set(original.tool_use_id, { tool: original.tool_name, input: original.input });
    }
    if (workspaceKind(original.tool_name)) {
      return toRelay({ ...message, response: { ...response, response: {
        ...answer,
        ...((answer.behavior === 'allow' || Object.hasOwn(answer, 'updatedInput')) && { updatedInput: original.input }),
        ...(Object.hasOwn(answer, 'updatedPermissions') && { updatedPermissions: sessionPermissions(answer.updatedPermissions) }),
      } } });
    }
    if (original.tool_name === 'Read') {
      const originalPath = original.input?.file_path;
      const displayPath = mapPath(originalPath);
      const updatedInput = displayPath !== originalPath && answer.updatedInput?.file_path === displayPath
        ? { ...answer.updatedInput, file_path: originalPath } : mapFiles(answer.updatedInput, true);
      if (updatedInput !== answer.updatedInput) return toRelay({ ...message, response: { ...response, response: { ...answer, updatedInput } } });
    }
    return toRelay(line);
  }

  async function expandCommand(message, line) {
    const { content } = message.message ?? {};
    const first = Array.isArray(content) ? content[0] : undefined;
    const text = typeof content === 'string' ? content : first?.type === 'text' ? first.text : undefined;
    const match = typeof text === 'string' && /^\s*\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(text);
    const command = match && !reservedCommands.has(match[1].toLowerCase()) && commands.get(match[1]);
    if (!command || command['user-invocable'] === false) return toRelay(line);
    let body;
    try {
      body = command.body ?? (await readFile(command.path, 'utf8')).replace(/^\uFEFF/, '')
        .replace(/^---[^\S\r\n]*\r?\n(?:[\s\S]*?\n)?---[^\S\r\n]*(?:\r?\n|$)/, '');
    } catch { return toRelay(line); }
    const args = match[2] ?? '';
    const expanded = body.includes('$ARGUMENTS') ? body.replaceAll('$ARGUMENTS', () => args)
      : [body, args].filter(Boolean).join('\n\n');
    const updated = typeof content === 'string' ? expanded : [{ ...first, text: expanded }, ...content.slice(1)];
    return toRelay({ ...message, message: { ...message.message, content: updated } });
  }

  function handleHostLine(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!record(message) || closed) return;
    if (message.type === 'control_response') return approval(message, line);
    if (message.type === 'control_request') {
      if (message.request?.subtype === 'set_permission_mode' && typeof message.request.mode === 'string') {
        pendingModes.set(message.request_id, message.request.mode);
        if (message.request.mode === 'plan') cancelLocalApprovals();
      }
      if (message.request?.subtype === 'interrupt') {
        if (turn) turn.aborted = true;
        usage?.settle();
        cancelLocalApprovals();
        try {
          void Promise.resolve(onInterrupt()).catch(() => {});
        } finally { toRelay(line); }
        return;
      }
      if (message.request?.subtype === 'mcp_set_servers') return hostMcp(message, 'servers');
      if (message.request?.subtype === 'initialize') {
        initialized = true;
        const initialize = initializeRequest(message);
        if (Object.hasOwn(message.request, 'mcpServers')) return hostMcp(initialize, 'mcpServers');
        return toRelay(initialize);
      }
    }
    if (message.type === 'user' && !taskNotification(message)) {
      sessionId = message.session_id ?? sessionId;
      // `initialize` registers the Windows PreToolUse hooks; a turn without them would run unchecked.
      if (hookBridge && !probeOnly && !initialized) {
        return enqueue(() => toHost({
          type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId,
          errors: ['The client sent a message before initialize, so the Windows PreToolUse hooks are not registered.'],
        }));
      }
      if (usage || turn?.ending) {
        turn.aborted = true;
        usage?.settle();
      }
      if (!turn || turn.ending || turn.aborted) turn = { started: performance.now(), windows: new Set() };
      return expandCommand(message, line);
    }
    return toRelay(line);
  }

  function close() {
    closed = true;
    cancelLocalApprovals();
    hostDiscovery.clear();
    hostAnnotations.clear();
    if (turn) turn.aborted = true;
    usage?.settle();
    return queue;
  }

  return { handleRelayFrame, handleHostLine, close };
}
