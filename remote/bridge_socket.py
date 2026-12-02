"""Shared authenticated Unix-socket client, binding, and compaction for remote bridge tools."""
import importlib.util, json, os, socket
from pathlib import Path
from bridge_paths import ROOT

MAX_RESPONSE_BYTES = 48 * 1024 * 1024
NOISE = {'runnerPid', 'runnerToken', 'childPid', 'logRetention', 'logs', 'bridge', 'projectId', 'changeId'}

_request_module = None


def _get_request_module():
    global _request_module
    if _request_module is None:
        spec = importlib.util.spec_from_file_location('workspace_request', str(ROOT / 'workspace-request.py'))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _request_module = mod
    return _request_module


def validate_request(request, internal=False, permission=False):
    return _get_request_module().validate(request, internal=internal, permission=permission)


def parse_cli_argv(argv):
    return _get_request_module().parse(argv)


def compact(value):
    if isinstance(value, list):
        return [compact(item) for item in value]
    if not isinstance(value, dict):
        return value
    out = {key: compact(item) for key, item in value.items() if key not in NOISE}
    change = out.get('change')
    if isinstance(change, dict) and isinstance(change.get('unifiedDiff'), str):
        lines = change.pop('unifiedDiff').split('\n')
        change['added'] = sum(1 for line in lines if line.startswith('+') and not line.startswith('+++'))
        change['removed'] = sum(1 for line in lines if line.startswith('-') and not line.startswith('---'))
    return out


def bind_request(request, internal=False):
    cwd = os.environ.get('WINDOWS_PROJECT_CWD')
    project_id = os.environ.get('WINDOWS_PROJECT_ID')
    if not cwd:
        mapping = json.loads((Path.cwd() / '.windows-project.json').read_text(encoding='utf8'))
        cwd, project_id = mapping['localCwd'], mapping.get('projectId')
    if not project_id and not internal:
        raise ValueError('Workspace identity is missing; reopen the project through the bridge')
    for name, value in (('cwd', cwd), ('projectId', project_id), ('sessionId', os.environ.get('WINDOWS_BRIDGE_SESSION'))):
        if name in request and request[name] != value:
            raise ValueError('The request cannot override the bound ' + name)
        if value:
            request[name] = value
    return request


def socket_request(endpoint, request, internal=False, timeout=115, return_error_envelope=False):
    # Collect each chunk once; never replay an uncertain RPC.
    payload = {
        'sessionId': os.environ.get('WINDOWS_BRIDGE_SESSION'),
        'token': os.environ.get('WINDOWS_TOOL_TOKEN'),
        'request': request,
        'internal': internal,
    }
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(timeout)
        conn.connect(endpoint)
        conn.sendall((json.dumps(payload, ensure_ascii=False) + '\n').encode('utf8'))
        chunks = []
        size = 0
        while True:
            chunk = conn.recv(65536)
            if not chunk:
                raise RuntimeError('Tool channel closed; outcome unknown, no fallback or replay was submitted')
            size += len(chunk)
            if size > MAX_RESPONSE_BYTES:
                raise ValueError('Tool response exceeds 48 MiB')
            chunks.append(chunk)
            if b'\n' in chunk:
                break
    reply = json.loads(b''.join(chunks).split(b'\n', 1)[0])
    if not reply.get('ok'):
        if return_error_envelope:
            return {'ok': False, 'error': reply.get('error') or {'code': 'WORKSPACE_REQUEST_FAILED', 'message': 'Workspace request failed'}}
        raise RuntimeError(json.dumps(reply.get('error')))
    return reply['value']
