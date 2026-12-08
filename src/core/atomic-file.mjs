// Windows refuses to rename over a file another handle has open, even a
// reader (EPERM/EACCES/EBUSY). Status readers and antivirus scanners hold such
// handles briefly, so retry within a bound instead of failing a finished job.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
const BUSY=new Set(['EPERM','EACCES','EBUSY']);
export async function replaceFile(temp,target,{timeoutMs=5000}={}){
  const deadline=Date.now()+timeoutMs;
  for(let delay=10;;delay=Math.min(delay*2,200)){
    try{await fs.rename(temp,target);return;}
    catch(error){
      if(!BUSY.has(error.code)||Date.now()>=deadline){await fs.rm(temp,{force:true}).catch(()=>{});throw error;}
      await new Promise(resolve=>setTimeout(resolve,delay));
    }
  }
}

function ownerExited(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

export async function withOwnerLock(lock, operation, { timeoutMs = 0 } = {}) {
  await fs.mkdir(path.dirname(lock), { recursive: true });
  const token = randomUUID();
  const claim = lock + '.claim-' + token;
  const ownerFile = path.join(lock, 'owner.json');
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  await fs.mkdir(claim);
  try {
    await fs.writeFile(path.join(claim, 'owner.json'), JSON.stringify({ pid: process.pid, token }));
    for (;;) {
      try {
        // A populated directory can be published atomically without replacing another owner's lock.
        await fs.rename(claim, lock);
        acquired = true;
        break;
      } catch (error) {
        if (!BUSY.has(error.code) && !['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
        const owner = await fs.readFile(ownerFile, 'utf8').then(JSON.parse).catch(() => null);
        if (ownerExited(owner?.pid) && /^[a-f0-9-]{36}$/.test(owner?.token)) {
          // Retain the token-specific directory so a competing reclaimer cannot move a later lock over it.
          const retired = lock + '.recovered-' + owner.token;
          const moved = await fs.rename(lock, retired).then(() => true, () => false);
          if (moved) continue;
        }
        if (Date.now() >= deadline) throw new Error('Another operation holds the lock. Retry after it finishes.');
        await wait(40);
      }
    }
    return await operation();
  } finally {
    const directory = acquired ? lock : claim;
    await fs.unlink(path.join(directory, 'owner.json')).catch(() => {});
    await fs.rmdir(directory).catch(() => {});
  }
}
