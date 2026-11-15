/** Framework-independent runtime shared by JS and the typed TS facade. */
export function createMemoedCore({process_bytes}) {
 const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
 return request=>{
  const input=encoder.encode(JSON.stringify(request));
  if(input.byteLength>4*1024*1024) throw new RangeError('input_too_large');
  return JSON.parse(decoder.decode(process_bytes(input)));
 };
}
