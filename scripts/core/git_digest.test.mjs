import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {trackedDiffDigest} from './git_digest.mjs';

test('provenance hashes the complete tracked diff beyond the old 1 MiB buffer',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memoed-git-digest-'));
 try{
  const git=(...args)=>execFileSync('git',args,{cwd:root,maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']});
  git('init','--quiet');await writeFile(join(root,'fixture.txt'),'baseline\n');git('add','fixture.txt');
  git('-c','user.name=Synthetic test','-c','user.email=synthetic@example.invalid','commit','--quiet','-m','fixture');
  await writeFile(join(root,'fixture.txt'),Array.from({length:50000},(_,n)=>`synthetic row ${n}: payload changed for full provenance\n`).join(''));
  const diff=git('diff','--binary','HEAD');assert(diff.length>1024*1024);
  assert.equal(await trackedDiffDigest(root),createHash('sha256').update(diff).digest('hex'));
 }finally{await rm(root,{recursive:true,force:true});}
});

test('a failed git invocation is not an empty successful provenance hash',async()=>{
 const root=await mkdtemp(join(tmpdir(),'memoed-git-missing-'));
 try{await assert.rejects(trackedDiffDigest(root),/git diff exited/);}
 finally{await rm(root,{recursive:true,force:true});}
});
