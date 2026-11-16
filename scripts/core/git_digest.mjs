/** Hash raw tracked changes without buffering an arbitrarily large dependency receipt. */
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';

export function trackedDiffDigest(cwd){
 return new Promise((resolve,reject)=>{
  const digest=createHash('sha256');
  const child=spawn('git',['diff','--binary','--no-ext-diff','--no-textconv','HEAD'],{cwd,stdio:['ignore','pipe','ignore']});
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('git diff exceeded provenance deadline'));},30000);
  child.stdout.on('data',data=>digest.update(data));
  child.on('error',error=>{clearTimeout(timer);reject(error);});
  child.on('close',code=>{
   clearTimeout(timer);
   if(code!==0)reject(new Error(`git diff exited with status ${code}`));
   else resolve(digest.digest('hex'));
  });
 });
}
