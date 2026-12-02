import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {acquireWriter,releaseWriter,writerStatus} from './task-coordination.mjs';
import {optionValue} from './agent-binding.mjs';
import {replaceFile} from './atomic-file.mjs';
const terminal=new Set(['completed','failed','interrupted','cancelled']);
const ref=value=>typeof value==='string'?value.replace(/^codex:\/\/threads\//,''):null;
function threadOf(value){return ref(value?.thread??value?.threadId);}
async function saveDelegation(file,record,{exclusive=false}={}){
 const temp=file+'.'+randomUUID()+'.tmp';
 try{
  await fs.writeFile(temp,JSON.stringify(record),{flag:'wx'});
  if(exclusive)await fs.link(temp,file);
  else await replaceFile(temp,file);
 }finally{await fs.rm(temp,{force:true});}
}
async function reservationTransition(root,projectId,operation){
 const directory=path.join(root,'delegations',projectId);await fs.mkdir(directory,{recursive:true});
 const file=path.join(directory,'.transition'),deadline=Date.now()+5000;let handle;
 for(;;){
  try{handle=await fs.open(file,'wx');break;}
  catch(error){if(error.code!=='EEXIST')throw error;if(Date.now()>=deadline)throw Object.assign(new Error('Delegation metadata transition is unresolved; inspect the original reservation'),{code:'PROJECT_RESERVATION_BUSY'});await new Promise(resolve=>setTimeout(resolve,10));}
 }
 // This serializes metadata only. It never acquires or replaces the project writer,
 // and no CLI call or long thread wait runs inside this critical section.
 try{return await operation();}finally{await handle.close();await fs.unlink(file);}
}
async function unresolvedControls(root,projectId,requestId){
 const directory=path.join(root,'delegations',projectId),names=await fs.readdir(directory);
 for(const name of names.filter(name=>name.endsWith('.json'))){
  const record=JSON.parse(await fs.readFile(path.join(directory,name),'utf8'));
  if(record.ownerRequestId===requestId&&['submitting','unknown'].includes(record.status))return true;
 }
 return false;
}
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
async function resolveReservationLockId(root,primaryLockId,targetThread,worktreeRoot){
 const primaryOwner=await writerStatus(root,primaryLockId).catch(()=>({locked:false}));
 if(primaryOwner.kind==='agent'){
  if(!targetThread)return primaryLockId;
  const saved=await fs.readFile(path.join(root,'delegations',primaryLockId,primaryOwner.requestId+'.json'),'utf8').then(JSON.parse).catch(()=>null);
  if(saved?.thread===targetThread)return primaryLockId;
 }
 if(!targetThread)return primaryLockId;
 const names=await fs.readdir(path.join(root,'writers')).catch(e=>e.code==='ENOENT'?[]:Promise.reject(e));
 for(const otherId of names){
  if(otherId===primaryLockId||!/^[a-f0-9]{64}$/.test(otherId))continue;
  const owner=await writerStatus(root,otherId).catch(()=>({locked:false}));
  if(owner.kind!=='agent'||!/^[a-zA-Z0-9_-]{1,100}$/.test(owner.requestId??''))continue;
  const saved=await fs.readFile(path.join(root,'delegations',otherId,owner.requestId+'.json'),'utf8').then(JSON.parse).catch(()=>null);
  if(saved?.thread!==targetThread)continue;
  const cwd=delegationCwd(saved);
  if(!worktreeRoot||!cwd||pathsOverlap(worktreeRoot,cwd))return otherId;
 }
 return primaryLockId;
}
async function childDrained(root,lockId,thread,{projectId=null,worktreeRoot=null}={}){
 const scope=createHash('sha256').update(lockId+'\n'+thread).digest('hex');
 if((await writerStatus(root,scope)).locked)return false;
 const jobsRoot=path.join(root,'jobs'),projectDirs=await fs.readdir(jobsRoot).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
 for(const projId of projectDirs){
  const jobs=path.join(jobsRoot,projId),names=await fs.readdir(jobs).catch(e=>{if(['ENOENT','ENOTDIR'].includes(e.code))return [];throw e;});
  const jobNames=names.filter(name=>!name.startsWith('.'));
  let inScope=projId===lockId||(projectId&&projId===projectId);
  if(!inScope){
   const scopeMeta=await fs.readFile(path.join(root,'job-scopes',`${projId}.json`),'utf8').then(JSON.parse).catch(()=>null);
   if(scopeMeta&&typeof scopeMeta==='object'){
    inScope=scopeMeta.writerId===lockId||(worktreeRoot&&pathsOverlap(worktreeRoot,scopeMeta.worktreeRoot??scopeMeta.cwd));
    if(!inScope)continue;
   }
  }
  const specs=[];let unreadable=false;
  for(const name of jobNames){
   const dir=path.join(jobs,name);
   let spec;
   try{spec=JSON.parse(await fs.readFile(path.join(dir,'request.json'),'utf8'));}
   catch{unreadable=true;continue;}
   if(!spec||typeof spec!=='object'||Array.isArray(spec)){unreadable=true;continue;}
   specs.push({dir,spec});
   if(!inScope){
    const jobLockId=spec.project?.writerId??spec.project?.projectId??projId;
    if(jobLockId===lockId||(worktreeRoot&&pathsOverlap(worktreeRoot,spec.project?.worktree?.worktreeRoot??spec.project?.cwd))){
     inScope=true;
    }
   }
  }
  if(!inScope)continue;
  if(unreadable)return false;
  for(const {dir,spec} of specs){
   const jobLockId=spec.project?.writerId??spec.project?.projectId??projId;
   if(jobLockId!==lockId&&!(worktreeRoot&&pathsOverlap(worktreeRoot,spec.project?.worktree?.worktreeRoot??spec.project?.cwd)))continue;
   if(ref(spec.parentThread)!==thread)continue;
   const state=await fs.readFile(path.join(dir,'status.json'),'utf8').then(JSON.parse,()=>null);
   if(!['succeeded','failed','cancelled'].includes(state?.status))return false;
  }
 }
 return true;
}
export async function writerScope(root,lockId,hostThread){
 const owner=await writerStatus(root,lockId);
 if(owner.kind!=='agent'||!hostThread)return lockId;
 const file=path.join(root,'delegations',lockId,owner.requestId+'.json');
 const saved=await fs.readFile(file,'utf8').then(JSON.parse,e=>{if(e.code==='ENOENT')return null;throw e;});
 // The bound Host child may write beneath its own reservation; other sessions cannot.
 return saved?.thread&&saved.thread===ref(hostThread)?createHash('sha256').update(lockId+'\n'+saved.thread).digest('hex'):lockId;
}
export async function coordinatedAgent(root,info,argv,execute,{requestId:bridgeRequestId}={}){
 const worktreeRoot=info.worktree?.worktreeRoot??info.cwd;
 const baseLockId=info.writerId??info.projectId;
 const starts=argv[0]==='delegate'&&argv[1]==='start',sends=argv[0]==='thread'&&argv[1]==='send';
 const mutation=(starts||sends)&&!argv.includes('--help')&&!argv.includes('-h');
 const targetThread=(argv[0]==='thread'&&['read','wait','send'].includes(argv[1]))?ref(argv[2]):null;
 const lockId=targetThread?await resolveReservationLockId(root,baseLockId,targetThread,worktreeRoot):baseLockId;
 const interruptIndex=argv.indexOf('--interrupt');
 const interrupt=argv.includes('--interrupt=true')||interruptIndex>=0&&argv[interruptIndex+1]!=='false';
 if(mutation&&sends&&optionValue(argv,'--steer')==='true'&&interrupt)throw Object.assign(new Error('--steer true and --interrupt are mutually exclusive'),{code:'INVALID_ARGUMENT'});
 if(!mutation){
  let observation;
  if(argv[0]==='thread'&&['read','wait'].includes(argv[1])){
   observation=await reservationTransition(root,lockId,async()=>{
    const owner=await writerStatus(root,lockId);if(owner.kind!=='agent')return null;
    const record=JSON.parse(await fs.readFile(path.join(root,'delegations',lockId,owner.requestId+'.json'),'utf8'));
    return {token:owner.token,revision:record.controlRevision??0,pending:await unresolvedControls(root,lockId,owner.requestId)};
   });
  }
  const result=await execute(argv);
  // Cancellation acknowledgement is not proof of termination: read/wait only.
  if(argv[0]==='thread'&&['read','wait'].includes(argv[1])&&terminal.has(result?.status)){
   return reservationTransition(root,lockId,async()=>{
   const owner=await writerStatus(root,lockId);
   if(owner.kind==='agent'){
    const file=path.join(root,'delegations',lockId,owner.requestId+'.json');
    const saved=await fs.readFile(file,'utf8').then(JSON.parse,e=>{if(e.code==='ENOENT')return null;throw e;});
    if(saved&&saved.thread===ref(argv[2])&&threadOf(result)===saved.thread){
      if(!observation||observation.pending||observation.token!==owner.token||observation.revision!==(saved.controlRevision??0)||await unresolvedControls(root,lockId,owner.requestId))return {...result,writerRetained:true,writerReason:'A child control request overlapped this read or has an unresolved outcome. Read its current state again after resolving the original request.'};
      if(!await childDrained(root,lockId,saved.thread,{projectId:info.projectId,worktreeRoot}))return {...result,writerRetained:true,writerReason:'The agent ended but its managed local jobs or writer are not confirmed stopped. Inspect those tasks before modifying this workspace.'};
      await releaseWriter(root,lockId,owner.token);saved.status=result.status;await saveDelegation(file,saved);
    }
   }
   return result;
   });
  }
  return result;
 }
 const requestIndex=argv.indexOf('--request-id');
 const requestId=requestIndex>=0?argv[requestIndex+1]:bridgeRequestId;
 if(!/^[a-zA-Z0-9_-]{1,100}$/.test(requestId??''))throw new Error('Invalid delegation request ID');
 if(starts&&requestIndex<0)argv=[...argv,'--request-id',requestId];
 const file=path.join(root,'delegations',lockId,requestId+'.json');
 const saved=await fs.readFile(file,'utf8').then(JSON.parse,e=>{if(e.code==='ENOENT')return null;throw e;});
 if(saved){if(JSON.stringify(saved.argv)!==JSON.stringify(argv))throw new Error('Delegation request ID belongs to different work');if(saved.result)return saved.result;throw new Error('Delegation outcome unknown. Inspect the saved request and original Host task; do not resubmit');}
 let lease,reusedOwner,record,duplicate;
 if(starts)lease=await acquireWriter(root,lockId,{kind:'agent',requestId,worktreeRoot:info.worktree?.worktreeRoot??info.cwd});
 try{
  await reservationTransition(root,lockId,async()=>{
   duplicate=await fs.readFile(file,'utf8').then(JSON.parse,error=>{if(error.code==='ENOENT')return null;throw error;});if(duplicate)return;
   let ownerFile,reservation;
   if(sends){
    const owner=await writerStatus(root,lockId);ownerFile=path.join(root,'delegations',lockId,owner.requestId+'.json');
    reservation=owner.kind==='agent'?await fs.readFile(ownerFile,'utf8').then(JSON.parse):null;
    if(!owner.locked||!reservation?.thread||reservation.thread!==ref(argv[2]))throw Object.assign(new Error('Only the child holding this project reservation can receive a control send'),{code:'PROJECT_WRITE_BUSY'});
    reusedOwner=owner;
   }
   record={requestId,argv,cwd:info.cwd,thread:sends?ref(argv[2]):null,status:'submitting',...(reusedOwner?{ownerRequestId:reusedOwner.requestId}:{}),createdAt:new Date().toISOString()};
   await saveDelegation(file,record,{exclusive:true});
   if(reservation){reservation.controlRevision=(reservation.controlRevision??0)+1;await saveDelegation(ownerFile,reservation);}
  });
 }catch(error){if(lease)await lease.release();throw error;}
 if(duplicate){if(lease)await lease.release();if(JSON.stringify(duplicate.argv)!==JSON.stringify(argv))throw new Error('Delegation request ID belongs to different work');if(duplicate.result)return duplicate.result;throw new Error('Delegation outcome unknown; inspect the original request without resubmitting');}
 try{
  if(reusedOwner&&(await writerStatus(root,lockId)).token!==reusedOwner.token)throw new Error('Project reservation changed before send; no command was submitted');
  const result=await execute(argv);record.thread=threadOf(result)??record.thread;if(!record.thread)throw new Error('Host accepted delegation but returned no recognized thread identity; outcome must be inspected');record.result=result;record.status='accepted';await saveDelegation(file,record);
  // Retain ownership until a subsequent authenticated read/wait confirms terminal.
  return result;
 }catch(e){record.status='unknown';await saveDelegation(file,record);throw e;}
}
