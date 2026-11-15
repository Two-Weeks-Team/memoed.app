// One long-lived actual WASM consumer, UTF8 bytes preserved across the JSONL transport.
const readline=require('node:readline');
const path=require('node:path');
const {process_bytes}=require(path.resolve(process.argv[2]));
const decoder=new TextDecoder('utf-8',{fatal:true});
readline.createInterface({input:process.stdin,crlfDelay:Infinity}).on('line',line=>{
 try {
  const input=Buffer.from(JSON.parse(line).requestBase64,'base64');
  const copy=Buffer.from(input),start=process.hrtime.bigint();
  const bytes=process_bytes(input);
  const elapsedNs=Number(process.hrtime.bigint()-start);
  process.stdout.write(JSON.stringify({response:JSON.parse(decoder.decode(bytes)),elapsedNs,inputImmutable:input.equals(copy)})+'\n');
 }catch(error){process.stdout.write(JSON.stringify({error:String(error)})+'\n');}
});
