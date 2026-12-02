#!/usr/bin/env python3
"""Native Claude PreToolUse hook: route project operations to Windows, not VPS."""
import json, re, shlex, sys, subprocess, os, hashlib
from pathlib import Path
from bridge_paths import ROOT, WORKSPACE_ROOT, WORKSPACE_COMMAND
import bridge_socket
WORKSPACE_NAMES=('windows-workspace','/usr/local/bin/windows-workspace',WORKSPACE_COMMAND)
AGENT_NAMES=('windows-agent','/usr/local/bin/windows-agent',str(ROOT/'windows-agent'))
WORKSPACE_PATTERN='(?:'+'|'.join(re.escape(x) for x in WORKSPACE_NAMES)+')'

def structured(command):
    match=re.fullmatch(r"\s*"+WORKSPACE_PATTERN+r"\s+'(\{.*\})'\s*",command or '',re.S)
    if match:
        value=json.loads(match.group(1))
        if not isinstance(value,dict):raise ValueError('Expected an operation object')
        return value
    normalized=re.sub(r'^\s*"\$CODEXHOST_CLI_PATH"','windows-agent',command or '')
    argv=shlex.split(normalized)
    if argv and argv[0] in WORKSPACE_NAMES:
        return bridge_socket.parse_cli_argv(argv[1:])
    if argv and argv[0] in AGENT_NAMES:
        if argv[1:] and argv[1] in ('start','read','wait','cancel','list','resolve','native-read'):
            raise ValueError('Use action agent with official harness/delegate/thread argv, or explicit nativeAction; legacy shortcut syntax is not permission-mappable')
        return {'action':'agent','argv':argv[1:]}
    raise ValueError('Unsupported command')

def preflight(operation,mode):
    request={'action':'preflight','request':operation}
    if isinstance(mode,str):request['permissionMode']=mode
    endpoint=os.environ.get('WINDOWS_TOOL_SOCKET')
    if endpoint:
        bridge_socket.validate_request(request,internal=True)
        bridge_socket.bind_request(request,internal=True)
        return bridge_socket.socket_request(endpoint,request,internal=True,timeout=150)
    result=subprocess.run([WORKSPACE_COMMAND,'--internal','-'],input=json.dumps(request),capture_output=True,text=True,timeout=150)
    if result.returncode:raise ValueError(result.stderr[-2000:])
    return json.loads(result.stdout)

def permitted(command):
    if not isinstance(command, str):
        return False
    # Parse the whole JSON envelope as data, then canonicalize it in updatedInput
    # before Bash sees it. Apostrophes inside PowerShell never become Bash syntax.
    match = re.fullmatch(r"\s*"+WORKSPACE_PATTERN+r"\s+'(\{.*\})'\s*", command, re.S)
    if match:
        try:
            return isinstance(json.loads(match.group(1)), dict)
        except (ValueError, TypeError):
            return False
    # The existing official CLI bridge remains usable with literal argv only.
    normalized = re.sub(r'^\s*"\$CODEXHOST_CLI_PATH"', 'windows-agent', command)
    if re.search(r'[$`\n\r;&|<>()]', normalized):
        return False
    try:
        argv = shlex.split(normalized)
        return bool(argv and argv[0] in AGENT_NAMES+WORKSPACE_NAMES)
    except ValueError:
        return False

WORKSPACE_MCP_RE = re.compile(r'^mcp__windows[-_]workspace__(read|list|search|batch|edit|write)$')
WORKSPACE_MCP_FORBIDDEN_KEYS = {'action', 'cwd', 'projectId', 'sessionId', 'parentThread', 'bridgeRequestId', 'turnId'}

def allowed_dynamic_mcp(tool_name):
    if not isinstance(tool_name, str) or not tool_name.startswith('mcp__'):
        return False
    def contains(servers):
        return any(isinstance(item, str) and item and
                   any(tool_name.startswith(f'mcp__{name}__') for name in (item, re.sub(r'[^A-Za-z0-9_-]', '_', item)))
                   for item in servers)
    exported = os.environ.get('WINDOWS_LOCAL_MCP_SERVERS')
    if exported is not None:
        return contains(json.loads(exported))
    allow_file = os.environ.get('WINDOWS_ALLOWED_MCP_FILE', '')
    if not allow_file:
        return False
    try:
        target = Path(allow_file).resolve()
        run_root = (ROOT / 'run').resolve()
        if not target.is_relative_to(run_root) or not target.is_file():
            return False
        data = json.loads(target.read_text(encoding='utf-8'))
        servers = data.get('servers', []) if isinstance(data, dict) else []
        return contains(servers)
    except Exception:
        return False
    return False

def main():
    try:
        request=json.load(sys.stdin)
        name=request.get('tool_name')
        if name=='Bash' and permitted(request.get('tool_input',{}).get('command')):
            raw_cmd=request['tool_input']['command']
            raw_match=re.fullmatch(r"\s*"+WORKSPACE_PATTERN+r"\s+'(\{.*\})'\s*",raw_cmd,re.S)
            if raw_match and "'" in raw_match.group(1):
                print(json.dumps({'hookSpecificOutput':{'hookEventName':'PreToolUse','permissionDecision':'deny','permissionDecisionReason':'JSON argument contains an unescaped single quote (\'). Replace single quotes inside JSON with \\u0027 and retry.'}}))
                return
            operation=structured(raw_cmd)
            if operation.get('action')=='agent' and os.environ.get('WINDOWS_AGENT_AVAILABLE')=='0':
                print(json.dumps({'hookSpecificOutput':{'hookEventName':'PreToolUse','permissionDecision':'deny','permissionDecisionReason':'windows-agent requires an active CodexHost Desktop session; in standalone T3 Code / ACP mode use native subagent or t3-code MCP tools instead.'}}))
                return
            decision=preflight(operation,request.get('permission_mode'))
            output={'hookEventName':'PreToolUse'}
            if decision['decision'] in ('deny','ask','allow'):
                output.update(permissionDecision=decision['decision'],permissionDecisionReason=decision['reason'])
            if decision.get('additionalContext'):output['additionalContext']=decision['additionalContext']
            print(json.dumps({'hookSpecificOutput':output}))
        elif name=='Read':
            root=((WORKSPACE_ROOT/'.bridge-media')/(os.environ.get('WINDOWS_MEDIA_SESSION') or os.environ.get('WINDOWS_BRIDGE_SESSION','INVALID'))).resolve()
            target=Path(request.get('tool_input',{}).get('file_path','')).resolve()
            # Claude Code saves oversized tool output under this session's own
            # tool-results directory and expects Read to page it back.
            transcript=request.get('transcript_path')
            if isinstance(transcript,str) and transcript.endswith('.jsonl') and target.is_file() and target.is_relative_to((Path(transcript).with_suffix('')/'tool-results').resolve()):
                print('{}')
                return
            inherited=False
            manifest=root/'.inherited.json'
            if not target.is_relative_to(root) and manifest.is_file():
                for item in json.loads(manifest.read_text()).get('files',[]):
                    if item.get('path')==str(target) and target.is_file():
                        inherited=hashlib.sha256(target.read_bytes()).hexdigest()==item.get('sha256')
                        break
            if (not target.is_relative_to(root) and not inherited) or not target.is_file() or target.suffix.lower() not in ('.png','.jpg','.jpeg','.webp','.gif','.pdf'):
                raise ValueError('Native Read is limited to this chat\'s staged media. Use windows-workspace read for project text.')
            print('{}')
        elif os.environ.get('WINDOWS_WORKSPACE_MCP') == '1' and isinstance(name, str) and WORKSPACE_MCP_RE.match(name):
            ws_action = WORKSPACE_MCP_RE.match(name).group(1)
            raw_input = request.get('tool_input') if isinstance(request.get('tool_input'), dict) else {}
            forbidden = sorted(k for k in raw_input.keys() if k in WORKSPACE_MCP_FORBIDDEN_KEYS)
            if forbidden:
                raise ValueError('Structured workspace MCP arguments cannot specify reserved fields: ' + ', '.join(forbidden))
            operation = {**{k: v for k, v in raw_input.items() if v is not None}, 'action': ws_action}
            bridge_socket.validate_request(operation)
            decision = preflight(operation, request.get('permission_mode'))
            output = {'hookEventName': 'PreToolUse'}
            if decision['decision'] in ('deny', 'ask', 'allow'):
                output.update(permissionDecision=decision['decision'], permissionDecisionReason=decision['reason'])
            if decision.get('additionalContext'): output['additionalContext'] = decision['additionalContext']
            print(json.dumps({'hookSpecificOutput': output}))
        elif allowed_dynamic_mcp(name) or (isinstance(name,str) and name.startswith(('mcp__tavily__','mcp__playwright__'))):
            decision=preflight({'action':'mcp-call','tool':name,'arguments':request.get('tool_input',{})},request.get('permission_mode'))
            output={'hookEventName':'PreToolUse'}
            if decision['decision'] in ('deny','ask','allow'):
                output.update(permissionDecision=decision['decision'],permissionDecisionReason=decision['reason'])
            if decision.get('additionalContext'):output['additionalContext']=decision['additionalContext']
            print(json.dumps({'hookSpecificOutput':output}))
        elif isinstance(name,str) and name.startswith('mcp__t3-code__') and os.environ.get('WINDOWS_T3_MCP')=='1':
            print('{}')
        elif name in ('AskUserQuestion', 'WebSearch', 'WebFetch', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ExitPlanMode', 'EnterPlanMode', 'ToolSearch'):
            print('{}')
        else:
            print(json.dumps({'hookSpecificOutput':{'hookEventName':'PreToolUse','permissionDecision':'deny','permissionDecisionReason':'This session operates a Windows project. Use windows-workspace with one single-quoted JSON argument, or the literal windows-agent CLI. Native VPS filesystem/shell operations are not this workspace. Use action info for project details.'}}))
    except Exception as error:
        print(json.dumps({'hookSpecificOutput':{'hookEventName':'PreToolUse','permissionDecision':'deny','permissionDecisionReason':str(error)}}))

if __name__ == '__main__':
    main()
