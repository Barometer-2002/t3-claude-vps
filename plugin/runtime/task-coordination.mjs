// Cooperative project writers. Unknown owners are never silently evicted.
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {replaceFile} from './atomic-file.mjs';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const projectIdPattern=/^[a-f0-9]{64}$/;
const uuidPattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const finalJobStatuses=new Set(['succeeded','failed','cancelled']);
function directory(root,id){if(!projectIdPattern.test(id))throw new Error('Invalid project identity');return path.join(root,'writers',id);}
function normPath(p){if(typeof p!=='string'||!p.trim())return null;const r=path.resolve(p);return process.platform==='win32'?r.toLowerCase():r;}
function pathInside(parent,child){const a=normPath(parent),b=normPath(child);if(!a||!b)return false;const rel=path.relative(a,b);return rel===''||(rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel));}
function pathsOverlap(a,b){return pathInside(a,b)||pathInside(b,a);}
function delegationCwd(record){
  if(typeof record?.cwd==='string'&&record.cwd.trim())return record.cwd;
  const argv=Array.isArray(record?.argv)?record.argv:[];
  for(let i=0;i<argv.length;i++){
    if(argv[i]==='--cwd'&&typeof argv[i+1]==='string')return argv[i+1];
    if(typeof argv[i]==='string'&&argv[i].startsWith('--cwd='))return argv[i].slice(6);
  }
  return null;
}
async function findConflictingWorktreeWriter(root,id,{worktreeRoot,allowIds=null}={}){
  if(!worktreeRoot)return null;
  const writersDir=path.join(root,'writers');
  const names=await fs.readdir(writersDir).catch(e=>e.code==='ENOENT'?[]:Promise.reject(e));
  for(const otherId of names){
    if(otherId===id||!projectIdPattern.test(otherId))continue;
    if(allowIds?.has(otherId))continue;
    const otherOwner=await writerStatus(root,otherId).catch(()=>({locked:true,status:'owner-unknown'}));
    if(!otherOwner.locked)continue;
    if(otherOwner.kind==='job'&&await reclaimStoppedJob(root,otherId,directory(root,otherId),otherOwner).catch(()=>false))continue;
    if(typeof otherOwner.worktreeRoot==='string'&&otherOwner.worktreeRoot.trim()){
      if(pathsOverlap(worktreeRoot,otherOwner.worktreeRoot))return otherOwner;
      continue;
    }
    if(otherOwner.kind==='job'){
      const jobProjectId=otherOwner.job?.projectId??otherId;
      const spec=projectIdPattern.test(jobProjectId)&&/^[a-zA-Z0-9_-]{1,100}$/.test(otherOwner.requestId??'')
        ? await fs.readFile(path.join(root,'jobs',jobProjectId,otherOwner.requestId,'request.json'),'utf8').then(JSON.parse).catch(()=>null)
        : null;
      const jobScope=spec?.project?.worktree?.worktreeRoot??spec?.project?.cwd??null;
      if(jobScope&&!pathsOverlap(worktreeRoot,jobScope))continue;
      return otherOwner;
    }
    if(otherOwner.kind==='agent'){
      const record=/^[a-zA-Z0-9_-]{1,100}$/.test(otherOwner.requestId??'')
        ? await fs.readFile(path.join(root,'delegations',otherId,otherOwner.requestId+'.json'),'utf8').then(JSON.parse).catch(()=>null)
        : null;
      const agentScope=delegationCwd(record);
      if(agentScope&&!pathsOverlap(worktreeRoot,agentScope))continue;
      return otherOwner;
    }
    // Pre-upgrade lock without worktreeRoot metadata: wait conservatively while its owner process is alive.
    if(!otherOwner.pid||!runnerExited(otherOwner.pid))return otherOwner;
  }
  return null;
}
export async function writerStatus(root,id){
  const dir=directory(root,id);
  try{return {...JSON.parse(await fs.readFile(path.join(dir,'owner.json'),'utf8')),locked:true};}
  catch(e){if(e.code!=='ENOENT')throw e;return await fs.stat(dir).then(()=>({locked:true,status:'owner-unknown'}),e=>{if(e.code==='ENOENT')return {locked:false};throw e;});}
}
export async function releaseWriter(root,id,token){
  const dir=directory(root,id),owner=await writerStatus(root,id);
  if(!owner.locked)return;
  if(owner.token!==token)throw new Error('Writer ownership changed; lock was not released');
  await fs.unlink(path.join(dir,'owner.json'));await fs.rmdir(dir);
}
function runnerExited(pid){
  if(!Number.isSafeInteger(pid)||pid<1)return false;
  try{process.kill(pid,0);return false;}catch(error){return error.code==='ESRCH';}
}
async function reclaimStoppedJob(root,id,dir,owner){
  // Only the job runner releases a job lease. A dead PID alone cannot prove
  // that a child or descendant stopped writing to the project.
  if(owner.kind!=='job'||!uuidPattern.test(owner.token??'')||!runnerExited(owner.pid))return false;
  const projectId=owner.job?.projectId??id;
  if(!projectIdPattern.test(projectId)||!/^[a-zA-Z0-9_-]{1,100}$/.test(owner.requestId??''))return false;
  const jobDirectory=path.join(root,'jobs',projectId,owner.requestId);
  const runnerToken=owner.job?.runnerToken;
  let neverLaunched=false;
  if(uuidPattern.test(runnerToken??'')){
    const request=await fs.readFile(path.join(jobDirectory,'request.json'),'utf8').then(JSON.parse).catch(()=>null);
    neverLaunched=request?.requestId===owner.requestId&&request?.project?.projectId===projectId&&
      await fs.stat(path.join(jobDirectory,'command-launch-'+runnerToken)).then(()=>false,error=>error.code==='ENOENT');
  }
  if(!neverLaunched){
    const status=await fs.readFile(path.join(jobDirectory,'status.json'),'utf8').then(JSON.parse).catch(()=>null);
    if(status?.runnerPid!==owner.pid||status.requestId!==owner.requestId||
      (runnerToken&&status.runnerToken!==runnerToken)||!finalJobStatuses.has(status.status)||
      !status.completedAt||status.cancellationWarning)return false;
  }
  // Keep the token-specific destination containing owner.json. A competing
  // reclaimer of this same lease cannot rename a successor over it.
  const retired=path.join(path.dirname(dir),`${id}.recovered-${owner.token}`);
  try{await fs.rename(dir,retired);return true;}
  catch(error){if(['ENOENT','EEXIST','ENOTEMPTY','EACCES','EPERM','EBUSY'].includes(error.code))return false;throw error;}
}
// Explicit operator recovery. A dead direct child does not establish that its
// descendants have exited, so launched commands also require a confirmation.
export async function reclaimJob(root,projectId,requestId,{confirmedNoDescendants=false,heartbeatAgeMs=10000}={}){
  if(!projectIdPattern.test(projectId)||!/^[a-zA-Z0-9_-]{1,100}$/.test(requestId??''))throw Object.assign(new Error('Invalid job identity'),{code:'INVALID_ID'});
  const refuse=message=>{throw Object.assign(new Error(message),{code:'RECLAIM_UNCONFIRMED'});};
  const jobDir=path.join(root,'jobs',projectId,requestId),file=path.join(jobDir,'status.json');
  const status=await fs.readFile(file,'utf8').then(JSON.parse);
  const names=await fs.readdir(path.join(root,'writers')).catch(e=>e.code==='ENOENT'?[]:Promise.reject(e));
  const matches=[];
  for(const id of names.filter(name=>projectIdPattern.test(name))){
    const owner=await writerStatus(root,id);
    if(owner.kind==='job'&&owner.requestId===requestId&&owner.job?.projectId===projectId)matches.push({id,owner});
  }
  if(matches.length!==1)refuse('Expected exactly one matching job writer. Inspect the writer and job records before retrying.');
  const {id,owner}=matches[0],token=status.runnerToken;
  if(!uuidPattern.test(token??'')||!uuidPattern.test(owner.token??'')||owner.job?.runnerToken!==token||owner.pid!==status.runnerPid||status.requestId!==requestId)refuse('Job and writer identities do not match; no recovery was attempted.');
  const request=await fs.readFile(path.join(jobDir,'request.json'),'utf8').then(JSON.parse).catch(()=>null);
  if(request?.requestId!==requestId||request?.project?.projectId!==projectId)refuse('Saved request does not match this project and job.');
  if(!runnerExited(status.runnerPid))refuse('Runner is alive or its exit cannot be confirmed. Inspect the runner process before retrying.');
  const heartbeat=await fs.stat(path.join(jobDir,'heartbeat-'+token)).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));
  if(!heartbeat||Date.now()-heartbeat.mtimeMs<=heartbeatAgeMs)refuse('Runner heartbeat is missing or not stale. Inspect the task before retrying.');
  const launched=await fs.stat(path.join(jobDir,'command-launch-'+token)).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;});
  if(launched){
    if(!Number.isSafeInteger(status.childPid)||status.childPid<1)refuse('The launched command has no recorded child PID. Inspect the process tree manually; the lock remains held.');
    if(!runnerExited(status.childPid))refuse('Child process is alive or its exit cannot be confirmed. Inspect and stop the correct process tree before retrying.');
    if(!confirmedNoDescendants)refuse('Confirm that no descendants of the command are still running, then retry reclaim with confirmedNoDescendants=true. A dead child alone is not proof.');
  }
  if(!['running','queued',...finalJobStatuses].includes(status.status))refuse('Job status cannot be safely reclaimed. Inspect the job record.');
  if(finalJobStatuses.has(status.status)&&status.cancellationWarning)refuse('Process-tree termination was not confirmed. Inspect the job before reclaiming.');
  if(!finalJobStatuses.has(status.status)){
    const final={...status,status:launched?'failed':'cancelled',completedAt:new Date().toISOString(),error:launched?'Runner exited before recording a result; execution outcome is unknown. Writer reclaimed after explicit process-tree confirmation.':'Runner exited before launching the command; writer reclaimed.',recovery:{via:'explicit-reclaim',lastHeartbeat:new Date(heartbeat.mtimeMs).toISOString(),runnerPid:status.runnerPid,childPid:status.childPid??null,descendantsConfirmed:launched&&confirmedNoDescendants}};
    const temp=file+'.'+randomUUID()+'.tmp';
    try{await fs.writeFile(temp,JSON.stringify(final,null,2));await replaceFile(temp,file);}finally{await fs.unlink(temp).catch(()=>{});}
  }
  if(!await reclaimStoppedJob(root,id,directory(root,id),owner)){
    const retired=await fs.readFile(path.join(root,'writers',id+'.recovered-'+owner.token,'owner.json'),'utf8').then(JSON.parse).catch(()=>null);
    if(retired?.token!==owner.token)refuse('Job was marked terminal but its writer could not be retired. Retry reclaim after inspecting the writer.');
  }
  return {requestId, status:finalJobStatuses.has(status.status)?status.status:(launched?'failed':'cancelled'), retiredWriter:id+'.recovered-'+owner.token};
}
export async function acquireWriter(root,id,{kind='operation',requestId,job,worktreeRoot,allowIds=null,waitMs=10000,isCancelled=()=>false,onWait=()=>{}}={}){
  const dir=directory(root,id),deadline=Date.now()+waitMs;await fs.mkdir(path.dirname(dir),{recursive:true});
  for(;;){
    if(await isCancelled())throw Object.assign(new Error('Cancelled while waiting for the project writer'),{code:'CANCELLED'});
    let created=false;
    try{await fs.mkdir(dir);created=true;}catch(e){if(e.code!=='EEXIST')throw e;}
    if(created){
      let conflict=null;
      try{
        conflict=worktreeRoot?await findConflictingWorktreeWriter(root,id,{worktreeRoot,allowIds}):null;
      }catch(err){
        await fs.rmdir(dir).catch(()=>{});
        throw err;
      }
      if(!conflict)break;
      await fs.rmdir(dir).catch(()=>{});
      await onWait(conflict);
      if(Date.now()>=deadline){
        const scopeHint=conflict?.worktreeRoot?` (${conflict.worktreeRoot})`:(worktreeRoot?` (${worktreeRoot})`:'');
        throw Object.assign(new Error(`Another managed task owns this worktree${scopeHint}. Query its original task or use an isolated Git worktree; no write ran.`),{code:'PROJECT_WRITE_BUSY',owner:conflict});
      }
      await sleep(Math.min(100,Math.max(1,deadline-Date.now())));
      continue;
    }
    const owner=await writerStatus(root,id);
    if(await reclaimStoppedJob(root,id,dir,owner))continue;
    await onWait(owner);
    if(Date.now()>=deadline){
      const scopeHint=owner?.worktreeRoot?` (${owner.worktreeRoot})`:'';
      throw Object.assign(new Error(`Another managed task owns this worktree${scopeHint}. Query its original task or use an isolated Git worktree; no write ran.`),{code:'PROJECT_WRITE_BUSY',owner});
    }
    await sleep(Math.min(100,Math.max(1,deadline-Date.now())));
  }
  const owner={token:randomUUID(),pid:process.pid,kind,requestId,...(worktreeRoot?{worktreeRoot}:{}),...(job?{job}:{}),createdAt:new Date().toISOString()};
  try{await fs.writeFile(path.join(dir,'owner.json'),JSON.stringify(owner),{flag:'wx'});}catch(e){await fs.rmdir(dir).catch(()=>{});throw e;}
  return {...owner,release:()=>releaseWriter(root,id,owner.token)};
}
export async function withWriter(root,id,options,fn){const lease=await acquireWriter(root,id,options);try{return await fn();}finally{await lease.release();}}
export async function withWriters(root,ids,options,fn){
 const leases=[],heldIds=new Set(options?.allowIds??[]),rootsById=options?.worktreeRootsById??null;
 try{
  for(const id of [...new Set(ids)].sort()){
   const resolvedRoot=rootsById?.[id]??options?.worktreeRoot;
   leases.push(await acquireWriter(root,id,{...options,worktreeRoot:resolvedRoot,allowIds:new Set(heldIds)}));
   heldIds.add(id);
  }
  return await fn();
 }
 finally{const results=await Promise.allSettled(leases.reverse().map(lease=>lease.release()));const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason);if(errors.length)throw new AggregateError(errors,'One or more project writer releases could not be confirmed');}
}
