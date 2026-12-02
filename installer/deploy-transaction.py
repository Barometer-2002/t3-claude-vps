"""Prepare both ends first; compensate code changes on failure, retaining state."""
from pathlib import Path
import os,json,subprocess,datetime,hashlib,argparse,time
from bridge_config import load_config,node_executable,remote_python,custom_codexhost_roots,INSTALLED,INSTALLER,PLUGIN,REMOTE,SOURCE
from dependency import load_policy,supported
def sha(data):return hashlib.sha256(data).hexdigest()
def _retry_io(fn):
    for attempt in range(8):
        try:return fn()
        except PermissionError:
            if attempt==7:raise
            time.sleep(0.1)
def replace(dest,data):
    dest.parent.mkdir(parents=True,exist_ok=True);tmp=dest.with_name(dest.name+'.transaction.tmp')
    _retry_io(lambda:tmp.write_bytes(data));_retry_io(lambda:os.replace(tmp,dest))
def remote(request,config=None):
    config=config or load_config()
    code=(INSTALLER/'deploy-remote.py').read_text()+'\nROOT=pathlib.Path('+repr(config['remoteRoot'])+')\nprint(json.dumps(main(json.loads('+repr(json.dumps(request))+'))))\n'
    return json.loads(remote_python(config,code))
def restore_local(stage,journal,check_only=False):
    # Old transaction journals may contain Host bundles. They are never restored.
    if any(Path(row['path']).name=='host-runtime.mjs' for row in journal['files']):raise RuntimeError('旧事务包含宿主文件，拒绝回滚；请重装或升级 CodexHost 清除旧补丁')
    for row in journal['files']:
        p=Path(row['path']);current=sha(p.read_bytes()) if p.exists() else None
        if current not in (row['beforeHash'],row['sha256']):raise RuntimeError('Rollback conflict: '+str(p))
        if row['beforeHash'] is not None and sha((stage/(row['key']+'.old')).read_bytes())!=row['beforeHash']:raise RuntimeError('Rollback backup fingerprint mismatch: '+str(p))
    if check_only:return
    for row in journal['files']:
        p=Path(row['path'])
        if row['beforeHash'] is None:
            if p.exists():p.unlink()
        else:replace(p,(stage/(row['key']+'.old')).read_bytes())
def main():
    parser=argparse.ArgumentParser();parser.add_argument('--rollback');parser.add_argument('--fail-after-local',action='store_true',help=argparse.SUPPRESS);args=parser.parse_args()
    if custom_codexhost_roots():raise RuntimeError('Custom plugin/data roots require explicit configuration')
    if args.rollback:
        stage=Path(args.rollback).resolve()
        if stage.parent!=SOURCE/'transactions':raise RuntimeError('Rollback must reference a transaction under this installer')
        journal=json.loads((stage/'journal.json').read_text());restore_local(stage,journal,check_only=True);remote({'action':'check-rollback','id':journal['id']},journal.get('connection'));remote({'action':'rollback','id':journal['id']},journal.get('connection'));restore_local(stage,journal)
        previous=stage/'installation-workspace.previous.json'
        reportPath=SOURCE/'installation-workspace.json'
        if previous.exists():replace(reportPath,previous.read_bytes())
        else:reportPath.unlink(missing_ok=True)
        journal['phase']='rolled-back';(stage/'journal.json').write_text(json.dumps(journal,indent=2));print(json.dumps({'rolledBack':True,'restartRequired':True}));return
    tx=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ');stage=SOURCE/'transactions'/tx;stage.mkdir(parents=True)
    config=load_config();target=INSTALLED;hostRoot=Path(config['hostRoot']) if config.get('hostRoot') else None;node=node_executable(config);adapter_required=bool(hostRoot)
    pairs=[(PLUGIN/n,target/n) for n in ('plugin.mjs','manifest.json','icon.svg','transport-streams.mjs','diagnose.mjs','maintenance.mjs')]
    # Deploy the same policy and loader side by side at both flat runtime roots.
    protocol_files=('bridge-protocol.mjs','dependency-policy.json')
    pairs.extend((INSTALLER/name,target/name) for name in protocol_files)
    pairs += [(p,target/'runtime'/p.relative_to(PLUGIN/'runtime')) for p in (PLUGIN/'runtime').rglob('*') if p.is_file() and (p.parent==PLUGIN/'runtime' and p.suffix in ('.mjs','.json','.ps1') or 'node_modules' in p.relative_to(PLUGIN/'runtime').parts)]
    data=[(dest,src.read_bytes()) for src,dest in pairs]+[(target/'bridge-config.json',json.dumps(config,indent=2).encode())]
    # The running Host records which stamp it loaded; diagnose compares the two.
    data.append((target/'install-stamp.json',json.dumps({'transaction':tx,'installedAt':datetime.datetime.now(datetime.timezone.utc).isoformat()}).encode()))
    # Retired plugin code only; deletion has the same backup/conflict/rollback checks.
    data.append((target/'runtime'/'media-config.mjs',None))
    previous_manifest=SOURCE/'installation-workspace.json'
    if previous_manifest.exists():
        desired={dest.resolve() for dest,_ in data}
        for row in json.loads(previous_manifest.read_text())['files']:
            old=Path(row['path'])
            try:relative=old.resolve().relative_to(target.resolve())
            except ValueError:continue
            if old.resolve() in desired or row.get('sha256') is None:continue
            if any(part in ('state','runtime-context') for part in relative.parts) or relative.name in ('bridge-config.json','mcp-config.private.json'):continue
            if old.exists() and sha(old.read_bytes())!=row['sha256']:raise RuntimeError('Retired local managed file changed: '+str(old))
            data.append((old,None));desired.add(old.resolve())
    if adapter_required:
        enabledPath=target.parent/'enabled.json';enabled=json.loads(enabledPath.read_text()) if enabledPath.exists() else {'version':1,'enabled':[]}
        if enabled.get('version')!=1 or not isinstance(enabled.get('enabled'),list):raise RuntimeError('Invalid plugin registry')
        if 'claude-vps' not in enabled['enabled']:enabled['enabled'].append('claude-vps')
        data.append((enabledPath,json.dumps(enabled,ensure_ascii=False,indent=2).encode()))
    rows=[]
    for i,(dest,content) in enumerate(data):
        before=dest.read_bytes() if dest.exists() else None;key=str(i)
        if content is not None:(stage/(key+'.new')).write_bytes(content)
        if before is not None:(stage/(key+'.old')).write_bytes(before)
        rows.append({'path':str(dest),'key':key,'beforeHash':sha(before) if before is not None else None,'sha256':sha(content) if content is not None else None})
        if content is not None and dest.suffix=='.mjs':
            check=stage/(key+'.mjs');check.write_bytes(content);subprocess.run([str(node),'--check',str(check)],check=True,capture_output=True)
    names=('remote-config.mjs','bridge_paths.py','bridge_socket.py','windows-agent','remote-server.mjs','claude-stream-relay.mjs','mcp-local.py','mcp-workspace.py','remote-transport.mjs','transport-proxy.py','ssh_ingress.py','relay-lock.py','transport-streams.mjs','relay-ledger.mjs','relay-channel.mjs','tool-bridge.mjs','context-delta.mjs','context-notice.mjs','prompt-cache.mjs','initialize-prompt.mjs','compact-context.py','workspace-request.py','workspace-map.mjs','fork-state.mjs','workspace-guard.py','workspace-settings.json','bridge-instructions.md','claude-windows','media-transfer.py','adapter-loader.mjs','start-transport','check-health','windows-workspace')
    names=(*names,'bridge-codexhost-instructions.md','acp-session-mirror.mjs','ssh-mux-server.mjs')
    payload={n:(REMOTE/n).read_text(encoding='utf8') for n in names}
    payload['bridge-manifest.json']=(PLUGIN/'manifest.json').read_text(encoding='utf-8')
    payload.update({name:(INSTALLER/name).read_text(encoding='utf-8') for name in protocol_files})
    payload['workspace-request-schema.json']=(PLUGIN/'runtime/workspace-request-schema.json').read_text(encoding='utf-8')
    policy=load_policy((INSTALLER/'dependency-policy.json').read_text())
    adapter_required=bool(hostRoot)
    prepare_req={'action':'prepare','id':tx,'files':payload,'remoteNodeExecutable':config.get('remoteNodeExecutable'),'adapterRequired':adapter_required,'remoteConfig':{'workspaceRoot':config['remoteWorkspaceRoot'],'claudeExecutable':config['remoteClaudeExecutable'],'legacy':config.get('legacy',{})}}
    if adapter_required:
        # The version is whatever prepare-dependency.py validated on the VPS (latest, or the kept one).
        prepared_dependency=SOURCE/'installation-dependency.json'
        if not prepared_dependency.exists():raise RuntimeError('Run installer/prepare-dependency.py first')
        version=json.loads(prepared_dependency.read_text(encoding='utf-8'))['version']
        if not supported(version,policy):raise RuntimeError('Prepared dependency is below the supported minimum')
        prepare_req.update(adapterVersion=version,pluginApiVersion=policy['pluginApiVersion'],adapterPath=config['remoteRoot']+'/dependencies/codexhost-'+version+'/node_modules/@codexhost/cli-linux-x64/app/plugins/claude-code/plugin.mjs')
    prepared=remote(prepare_req,config)
    dist_file=(hostRoot/'app/codexhost-distribution.json') if hostRoot else None
    host_version=json.loads(dist_file.read_text())['version'] if dist_file and dist_file.is_file() else None
    journal={'id':tx,'mode':'codexhost' if adapter_required else 'standalone','connection':config,'phase':'prepared','files':rows,'remote':prepared,'hostVersion':host_version};(stage/'journal.json').write_text(json.dumps(journal,indent=2))
    # Only code/enablement participate. runtime/state and runtime-context are never replaced.
    reportPath=SOURCE/'installation-workspace.json';oldReport=reportPath.read_bytes() if reportPath.exists() else None
    if oldReport:(stage/'installation-workspace.previous.json').write_bytes(oldReport)
    try:
        for row in rows:
            p=Path(row['path']);current=sha(p.read_bytes()) if p.exists() else None
            if current!=row['beforeHash']:raise RuntimeError('Concurrent local modification: '+str(p))
        journal['phase']='committing';(stage/'journal.json').write_text(json.dumps(journal,indent=2))
        remote({'action':'commit','id':tx},config)
        for row in rows:
            if row['sha256'] is None:Path(row['path']).unlink(missing_ok=True)
            elif row['beforeHash']!=row['sha256']:replace(Path(row['path']),_retry_io(lambda p=stage/(row['key']+'.new'):p.read_bytes()))
        if args.fail_after_local:raise RuntimeError('Injected transaction failure')
        report={'mode':'codexhost' if adapter_required else 'standalone','connection':config,'installedAt':tx,'localBackup':str(stage),'localPlugin':str(target),'selfContained':True,'remote':{'backup':prepared['stage'],'hashes':prepared['hashes'],'adapter':prepared.get('adapter')},'files':rows,'hostVersion':journal['hostVersion'],'transaction':str(stage)}
        replace(reportPath,json.dumps(report,ensure_ascii=False,indent=2).encode())
        routes=len(config.get('sshRoutes',[None]))
        subprocess.run([str(node),str(INSTALLER/'verify-upgrade.mjs')],check=True,timeout=100+50*(routes-1))
        activate=[str(hostRoot/'bin'/'codexhost.exe')+' stop',str(hostRoot/'bin'/'codexhost.exe')] if hostRoot else ['node .\\t3-native\\manage-native.mjs install']
        journal['phase']='verified';(stage/'journal.json').write_text(json.dumps(journal,indent=2));print(json.dumps({'success':True,'transaction':str(stage),'restartRequired':bool(hostRoot),'activate':activate},ensure_ascii=False))
    except Exception as error:
        problems=[]
        try:remote({'action':'rollback','id':tx},config)
        except Exception as e:problems.append('Remote recovery: '+str(e))
        try:restore_local(stage,journal)
        except Exception as e:problems.append('Local recovery: '+str(e))
        if oldReport:replace(reportPath,oldReport)
        else:reportPath.unlink(missing_ok=True)
        journal.update(phase='recovery-required' if problems else 'rolled-back',error=str(error),recoveryErrors=problems);(stage/'journal.json').write_text(json.dumps(journal,indent=2));raise RuntimeError(json.dumps({'error':str(error),'recoveryErrors':problems,'transaction':str(stage)}))
if __name__=='__main__':main()
