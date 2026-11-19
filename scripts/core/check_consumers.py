"""Execute shared vectors through CLI and a loaded native shared library (including DLL)."""
import ctypes, json, os, subprocess, sys
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
ROOT=Path(__file__).resolve().parents[2]
MAX=4*1024*1024
class Result(ctypes.Structure): _fields_=[('status',ctypes.c_uint32),('len',ctypes.c_size_t)]
platform=sys.platform
filename='memoed_native.dll' if platform=='win32' else 'libmemoed_native.dylib' if platform=='darwin' else 'libmemoed_native.so'
# rustc 1.100 artifact directory can be nested; Cargo supplies stable top-level library/binary paths.
lib=ctypes.CDLL(str(ROOT/'target/debug'/filename))
lib.memoed_process_v1.argtypes=[ctypes.c_void_p,ctypes.c_size_t,ctypes.c_void_p,ctypes.c_size_t]
lib.memoed_process_v1.restype=Result
call=lib.memoed_process_v1
exe=ROOT/'target/debug'/('memoed-cli.exe' if platform=='win32' else 'memoed-cli')
def native(b):
 inp=ctypes.create_string_buffer(b)
 size=call(inp,len(b),None,0); assert size.status==3 and 0<size.len<=MAX,(size.status,size.len)
 out=ctypes.create_string_buffer(size.len)
 short=call(inp,len(b),out,size.len-1);assert short.status==3 and out.raw==bytes(size.len)
 result=call(inp,len(b),out,len(out));assert result.status==0
 assert inp.raw[:-1]==b,'input mutated'
 return json.loads(out.raw[:result.len])
def cli(b):return json.loads(subprocess.run([str(exe)],input=b,stdout=subprocess.PIPE,check=True).stdout)
cases=json.loads((ROOT/'fixtures/core/vectors.json').read_text())
for c in cases:
 b=json.dumps(c['input'],ensure_ascii=False,separators=(',',':')).encode()
 for name,consumer in [('CLI',cli),('native',native)]:assert consumer(b)==c['expected'],(name,c['id'],consumer(b))
for consumer in [native,cli]:
 assert consumer(b'\xff')['error']['code']=='invalid_utf8'
 assert consumer(b'{')['error']['code']=='invalid_json'
 assert consumer(b'')['error']['code']=='invalid_json'
assert cli(b' '*(MAX+1))['error']['code']=='input_too_large'
assert call(None,MAX+1,None,0).status==2
assert call(None,1,None,0).status==1
inp=ctypes.create_string_buffer(b'{}')
assert call(inp,2,None,1).status==1
assert call(inp,2,inp,2).status==5
assert call(inp,2,None,MAX+1).status==2
assert call(None,0,None,0).status==3
with ThreadPoolExecutor(max_workers=8) as pool:
 results=list(pool.map(native,[b'{}']*64))
assert all(r['error']['code']=='invalid_json' for r in results)
print(f'{len(cases)} shared vectors: CLI + native {platform}; invalid UTF8/null/length/overlap/short buffer + 64 concurrent calls PASS')

raw_call = lib.memoed_process_original_v1
raw_call.argtypes = [ctypes.c_void_p, ctypes.c_size_t] * 3
raw_call.restype = Result
vector = next(case for case in cases if case['id'] == 'audio_signal')
metadata = json.dumps({**vector['input'], 'wav': []}).encode()
original = bytes(vector['input']['wav'])
metadata_buffer = ctypes.create_string_buffer(metadata)
original_buffer = ctypes.create_string_buffer(original)
arguments = (metadata_buffer, len(metadata), original_buffer, len(original))
required = raw_call(*arguments, None, 0)
assert required.status == 3 and 0 < required.len <= MAX
output = ctypes.create_string_buffer(required.len)
assert raw_call(*arguments, output, required.len - 1).status == 3
assert output.raw == bytes(required.len)
assert raw_call(metadata_buffer, len(metadata), None, MAX + 1, output, required.len).status == 2
assert raw_call(metadata_buffer, len(metadata), None, 1, output, required.len).status == 1
assert output.raw == bytes(required.len)
assert raw_call(*arguments, metadata_buffer, len(metadata)).status == 5
assert raw_call(*arguments, original_buffer, len(original)).status == 5
written = raw_call(*arguments, output, required.len)
assert written.status == 0 and json.loads(output.raw[:written.len]) == vector['expected']
assert metadata_buffer.raw[:-1] == metadata and original_buffer.raw[:-1] == original
print(f'Native {platform} original buffer: valid WAV, null/length/overlap/short buffer and unchanged inputs PASS')
