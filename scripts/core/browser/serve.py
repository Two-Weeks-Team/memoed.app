"""Stage public WASM proof assets and serve only those files on IPv4 loopback."""
import argparse
import hashlib
import importlib.util
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.parse import urlsplit

ROOT=Path(__file__).resolve().parents[3]
CAPTURED_HEAD='3c3be8758eb060a953e041fa28186a97b8404f06'
CSP="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"
STATIC={'index.html':'text/html; charset=utf-8','run.mjs':'text/javascript','memoed.mjs':'text/javascript','memoed_wasm.js':'text/javascript','memoed_wasm_bg.wasm':'application/wasm','vectors.json':'application/json'}

def stage(directory):
    spec=importlib.util.spec_from_file_location('wasm_manifest',ROOT/'scripts/core/wasm_manifest.py')
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    identity=module.validate_build(root=ROOT)
    directory=Path(directory);directory.mkdir(parents=True,exist_ok=True)
    if any(directory.iterdir()):raise FileExistsError('Use a new empty proof directory')
    head=subprocess.check_output(['git','rev-parse','HEAD'],cwd=ROOT,text=True).strip()
    sources={'index.html':ROOT/'scripts/core/browser/index.html','run.mjs':ROOT/'scripts/core/browser/run.mjs','memoed.mjs':ROOT/'adapters/web/memoed.mjs','vectors.json':ROOT/'fixtures/core/vectors.json','memoed_wasm.js':ROOT/'target/web-pkg/memoed_wasm.js','memoed_wasm_bg.wasm':ROOT/'target/web-pkg/memoed_wasm_bg.wasm'}
    for name,source in sources.items():shutil.copyfile(source,directory/name)
    # Keep the captured harness in Git byte-for-byte, but label a new run with its actual source.
    script=(directory/'run.mjs').read_text()
    assert script.count(CAPTURED_HEAD)==1
    (directory/'run.mjs').write_text(script.replace(CAPTURED_HEAD,head))
    hashes={name:hashlib.sha256((directory/name).read_bytes()).hexdigest() for name in sources}
    manifest={'sourceHead':head,'wasmBuildHead':identity['sourceHead'],'rustTreeSha256':identity['rustTreeSha256'],'assetHashes':hashes,'contentSecurityPolicy':CSP}
    (directory/'asset-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    return manifest

def handler_for(directory):
    directory=Path(directory)
    class ProofHandler(BaseHTTPRequestHandler):
        def log_message(self,*args):pass
        def reply(self,status,body=b'',content_type='text/plain'):
            self.send_response(status)
            self.send_header('Content-Type',content_type)
            self.send_header('Content-Length',str(len(body)))
            self.send_header('Content-Security-Policy',CSP)
            self.send_header('Cache-Control','no-store')
            self.end_headers();self.wfile.write(body)
        def local_authority(self):
            return f'127.0.0.1:{self.server.server_port}'
        def valid_host(self):
            return self.headers.get_all('Host',[])==[self.local_authority()]
        def do_GET(self):
            if not self.valid_host():self.reply(403);return
            name=urlsplit(self.path).path.removeprefix('/') or 'index.html'
            if name not in STATIC or not (directory/name).is_file():self.reply(404);return
            self.reply(200,(directory/name).read_bytes(),STATIC[name])
        def do_POST(self):
            # Browser navigation may omit Origin, but a result write must be same-origin.
            if not self.valid_host() or self.headers.get_all('Origin',[])!=['http://'+self.local_authority()]:
                self.reply(403);return
            if urlsplit(self.path).path!='/result':self.reply(404);return
            try:length=int(self.headers.get('Content-Length','0'))
            except ValueError:self.reply(400);return
            if length<=0 or length>1024*1024:self.reply(413);return
            try:
                value=json.loads(self.rfile.read(length))
                if not isinstance(value,dict):raise ValueError('Expected object')
            except (ValueError,UnicodeDecodeError):self.reply(400);return
            (directory/'result.json').write_text(json.dumps(value,indent=2)+'\n')
            self.reply(200,b'collected')
    return ProofHandler

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port',type=int,default=57424)
    parser.add_argument('--prepare-only',action='store_true')
    args=parser.parse_args()
    if not 0<=args.port<=65535:parser.error('invalid port')
    (ROOT/'target').mkdir(exist_ok=True)
    directory=Path(tempfile.mkdtemp(prefix='chrome-wasm-',dir=ROOT/'target'))
    stage(directory)
    print('Proof directory:',directory,flush=True)
    if args.prepare_only:return
    with ThreadingHTTPServer(('127.0.0.1',args.port),handler_for(directory)) as server:
        print(f'Open this URL in Google Chrome: http://127.0.0.1:{server.server_address[1]}/',flush=True)
        try:server.serve_forever()
        except KeyboardInterrupt:pass

if __name__=='__main__':main()
