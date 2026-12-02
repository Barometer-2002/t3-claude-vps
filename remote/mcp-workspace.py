#!/usr/bin/env python3
"""Built-in structured Windows workspace MCP server over the existing authenticated Unix socket."""
import concurrent.futures, json, os, sys, threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
import bridge_socket

ALLOWED_TOOLS = ('read', 'list', 'search', 'batch', 'edit', 'write')
FORBIDDEN_ARG_KEYS = {'action', 'cwd', 'projectId', 'sessionId', 'parentThread', 'bridgeRequestId', 'turnId'}

TOOLS = [
    {
        'name': 'read',
        'description': 'Read a UTF-8 text file inside the bound Windows project. Returns content, totalLines, and sha256 (needed as expectedHash for edit/write). Supports 0-based offset/limit or 1-based startLine/endLine.',
        'inputSchema': {
            'type': 'object',
            'additionalProperties': False,
            'required': ['path'],
            'properties': {
                'path': {'type': 'string', 'description': 'Project-relative or absolute path inside the bound Windows project.'},
                'offset': {'type': 'integer', 'minimum': 0, 'description': '0-based starting line index.'},
                'limit': {'type': 'integer', 'minimum': 1, 'description': 'Maximum number of lines to return.'},
                'startLine': {'type': 'integer', 'minimum': 1, 'description': '1-based starting line number (cannot combine with offset).'},
                'endLine': {'type': 'integer', 'minimum': 1, 'description': '1-based inclusive ending line number (cannot combine with offset/limit).'},
            },
        },
        'annotations': {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True, 'openWorldHint': False},
    },
    {
        'name': 'list',
        'description': 'List files and subdirectories in a directory inside the bound Windows project.',
        'inputSchema': {
            'type': 'object',
            'additionalProperties': False,
            'properties': {
                'path': {'type': 'string', 'description': 'Directory path relative to project root (defaults to ".").'},
            },
        },
        'annotations': {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True, 'openWorldHint': False},
    },
    {
        'name': 'search',
        'description': 'Literal text search across the bound Windows project. Returns matches and searchId/nextOffset for pagination.',
        'inputSchema': {
            'type': 'object',
            'additionalProperties': False,
            'properties': {
                'path': {'type': 'string', 'description': 'Subdirectory or file to search (defaults to ".").'},
                'pattern': {'type': 'string', 'description': 'Literal search string (required for new search).'},
                'searchId': {'type': 'string', 'description': 'Saved searchId from a previous search call to paginate results.'},
                'offset': {'type': 'integer', 'minimum': 0},
                'limit': {'type': 'integer', 'minimum': 1},
                'segmentId': {'type': 'string'},
                'encoding': {'type': 'string', 'enum': ['utf-8', 'base64']},
            },
        },
        'annotations': {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True, 'openWorldHint': False},
    },
    {
        'name': 'batch',
        'description': 'Execute up to 20 independent read/list/search/info operations in a single Windows round-trip.',
        'inputSchema': {
            'type': 'object',
            'additionalProperties': False,
            'required': ['requests'],
            'properties': {
                'requests': {
                    'type': 'array',
                    'minItems': 1,
                    'maxItems': 20,
                    'items': {
                        'type': 'object',
                        'required': ['action'],
                        'properties': {
                            'action': {'type': 'string', 'enum': ['info', 'read', 'list', 'search']},
                        },
                    },
                },
            },
        },
        'annotations': {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True, 'openWorldHint': False},
    },
    {
        'name': 'edit',
        'description': 'Replace one unique exact text match in a file inside the bound Windows project. Requires expectedHash (sha256 from read).',
        'inputSchema': {
            'type': 'object',
            'additionalProperties': False,
            'required': ['path', 'oldText', 'newText', 'expectedHash'],
            'properties': {
                'path': {'type': 'string'},
                'oldText': {'type': 'string', 'description': 'Exact unique text block to replace.'},
                'newText': {'type': 'string', 'description': 'Replacement text.'},
                'expectedHash': {'type': 'string', 'description': 'SHA-256 hash returned by read.'},
                'requestId': {'type': 'string'},
            },
        },
        'annotations': {'readOnlyHint': False, 'destructiveHint': True, 'idempotentHint': False, 'openWorldHint': False},
    },
    {
        'name': 'write',
        'description': 'Create or overwrite a text file inside the bound Windows project. Requires expectedHash (current sha256 from read, or "absent" for a new file).',
        'inputSchema': {
            'type': 'object',
            'additionalProperties': False,
            'required': ['path', 'content', 'expectedHash'],
            'properties': {
                'path': {'type': 'string'},
                'content': {'type': 'string'},
                'expectedHash': {'type': 'string', 'description': 'Current file SHA-256 or "absent" for new files.'},
                'requestId': {'type': 'string'},
            },
        },
        'annotations': {'readOnlyHint': False, 'destructiveHint': True, 'idempotentHint': False, 'openWorldHint': False},
    },
]

_stdout_lock = threading.Lock()


def compact(value):
    return bridge_socket.compact(value)


def socket_request(request):
    endpoint = os.environ.get('WINDOWS_TOOL_SOCKET')
    if not endpoint:
        raise RuntimeError('No duplex tool channel; reopen this session through the configured desktop plugin')
    return bridge_socket.socket_request(endpoint, request, internal=False, return_error_envelope=True)


def execute_tool(tool_name, arguments):
    if tool_name not in ALLOWED_TOOLS:
        raise ValueError(f'Unknown workspace MCP tool: {tool_name}')
    if arguments is None:
        arguments = {}
    if not isinstance(arguments, dict):
        raise ValueError('Tool arguments must be an object')
    forbidden = sorted(k for k in arguments.keys() if k in FORBIDDEN_ARG_KEYS)
    if forbidden:
        err = ValueError('INVALID_ARGUMENT: Structured workspace MCP arguments cannot specify reserved fields: ' + ', '.join(forbidden))
        err.code = 'INVALID_ARGUMENT'
        raise err
    request = {**{k: v for k, v in arguments.items() if v is not None}, 'action': tool_name}
    bridge_socket.validate_request(request)
    if request.get('action') != tool_name:
        raise ValueError('Structured workspace action mismatch')
    bridge_socket.bind_request(request, internal=False)
    result = socket_request(request)
    compacted = compact(result)
    is_error = isinstance(compacted, dict) and compacted.get('ok') is False
    return {
        'content': [{'type': 'text', 'text': json.dumps(compacted, ensure_ascii=False)}],
        'isError': is_error,
    }


def handle_frame(frame):
    if not isinstance(frame, dict) or frame.get('jsonrpc') != '2.0':
        req_id = frame.get('id') if isinstance(frame, dict) else None
        if req_id is None or isinstance(req_id, bool) or not isinstance(req_id, (str, int)):
            return None
        return {
            'jsonrpc': '2.0',
            'id': req_id,
            'error': {'code': -32600, 'message': 'Invalid JSON-RPC 2.0 request frame'},
        }
    req_id = frame.get('id')
    method = frame.get('method')
    params = frame.get('params') if isinstance(frame.get('params'), dict) else {}

    if method == 'initialize':
        proto = params.get('protocolVersion') if isinstance(params.get('protocolVersion'), str) and params.get('protocolVersion') else '2025-03-26'
        return {
            'jsonrpc': '2.0',
            'id': req_id,
            'result': {
                'protocolVersion': proto,
                'capabilities': {'tools': {}},
                'serverInfo': {'name': 'windows-workspace', 'version': '1.0.0'},
            },
        }
    if method == 'notifications/initialized':
        return None
    if method == 'ping':
        return {'jsonrpc': '2.0', 'id': req_id, 'result': {}}
    if method == 'tools/list':
        return {'jsonrpc': '2.0', 'id': req_id, 'result': {'tools': TOOLS}}
    if method == 'tools/call':
        if req_id is None or isinstance(req_id, bool) or not isinstance(req_id, (str, int)):
            return None if req_id is None else {
                'jsonrpc': '2.0',
                'id': None,
                'error': {'code': -32600, 'message': 'Invalid JSON-RPC request ID for tools/call'},
            }
        try:
            res = execute_tool(params.get('name'), params.get('arguments'))
            return {'jsonrpc': '2.0', 'id': req_id, 'result': res}
        except Exception as exc:
            err_payload = {
                'ok': False,
                'error': {'code': getattr(exc, 'code', 'WORKSPACE_REQUEST_FAILED'), 'message': str(exc)},
            }
            return {
                'jsonrpc': '2.0',
                'id': req_id,
                'result': {
                    'content': [{'type': 'text', 'text': json.dumps(err_payload, ensure_ascii=False)}],
                    'isError': True,
                },
            }
    if req_id is None:
        return None
    return {
        'jsonrpc': '2.0',
        'id': req_id,
        'error': {'code': -32601, 'message': f'Method not found: {method}'},
    }


def dispatch(frame):
    reply = handle_frame(frame)
    if reply is not None and 'id' in frame and frame.get('id') is not None:
        with _stdout_lock:
            print(json.dumps(reply, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        for line in sys.stdin:
            if not line.strip():
                continue
            try:
                frame = json.loads(line)
            except Exception:
                continue
            if not isinstance(frame, dict):
                continue
            if frame.get('method') in ('initialize', 'notifications/initialized'):
                dispatch(frame)
            else:
                pool.submit(dispatch, frame)
