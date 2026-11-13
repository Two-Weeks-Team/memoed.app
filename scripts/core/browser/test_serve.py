"""Exercise the loopback collector without starting or changing a browser."""
import http.client
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer

spec=importlib.util.spec_from_file_location('proof_server',Path(__file__).with_name('serve.py'))
server_module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(server_module)

class CollectorTests(unittest.TestCase):
    def setUp(self):
        self.temporary=tempfile.TemporaryDirectory()
        self.directory=Path(self.temporary.name)
        (self.directory/'index.html').write_text('<h1>synthetic</h1>')
        (self.directory/'.env.local').write_text('synthetic-secret-must-stay-private')
        self.server=ThreadingHTTPServer(('127.0.0.1',0),server_module.handler_for(self.directory))
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()
        self.host=f'127.0.0.1:{self.server.server_port}'
        self.origin='http://'+self.host
        self.trusted=[('Host',self.host),('Origin',self.origin),('Content-Type','application/json')]

    def tearDown(self):
        self.server.shutdown();self.server.server_close();self.thread.join(timeout=2)
        self.temporary.cleanup()

    def request(self,method,path,body=b'',headers=None):
        if isinstance(body,str):body=body.encode()
        headers=self.trusted if headers is None else headers
        connection=http.client.HTTPConnection(*self.server.server_address,timeout=2)
        try:
            connection.putrequest(method,path,skip_host=True)
            for name,value in headers:connection.putheader(name,value)
            if not any(name.lower()=='content-length' for name,_ in headers):
                connection.putheader('Content-Length',str(len(body)))
            connection.endheaders(body)
            response=connection.getresponse()
            return response.status,response.read(),dict(response.getheaders())
        finally:connection.close()

    def test_only_static_allowlist_and_bounded_same_origin_json_are_exposed(self):
        status,body,headers=self.request('GET','/',headers=[('Host',self.host)])
        self.assertEqual((status,body),(200,b'<h1>synthetic</h1>'))
        self.assertIn("connect-src 'self'",headers['Content-Security-Policy'])
        self.assertEqual(self.request('GET','/.env.local')[0],404)
        self.assertEqual(self.request('POST','/outside','{}')[0],404)
        self.assertEqual(self.request('POST','/result','not-json')[0],400)
        self.assertFalse((self.directory/'result.json').exists())
        self.assertEqual(self.request('POST','/result',json.dumps({'status':'PASS','checks':[]}))[0],200)
        self.assertEqual(json.loads((self.directory/'result.json').read_text())['status'],'PASS')
        saved=(self.directory/'result.json').read_bytes()
        self.assertEqual(self.request('POST','/result',headers=self.trusted+[('Content-Length',str(1024*1024+1))])[0],413)
        self.assertEqual((self.directory/'result.json').read_bytes(),saved)

    def test_missing_cross_origin_or_wrong_host_cannot_overwrite_result(self):
        self.assertEqual(self.request('POST','/result','{"marker":"original"}')[0],200)
        saved=(self.directory/'result.json').read_bytes()
        wrong_port=self.server.server_port+1
        cases={
            'missing origin':[('Host',self.host)],
            'foreign origin':[('Host',self.host),('Origin','https://example.invalid')],
            'null origin':[('Host',self.host),('Origin','null')],
            'wrong origin port':[('Host',self.host),('Origin',f'http://127.0.0.1:{wrong_port}')],
            'wrong origin scheme':[('Host',self.host),('Origin','https://'+self.host)],
            'missing host':[('Origin',self.origin)],
            'foreign host':[('Host','example.invalid'),('Origin',self.origin)],
            'wrong host port':[('Host',f'127.0.0.1:{wrong_port}'),('Origin',self.origin)],
            'duplicate origin':self.trusted+[('Origin',self.origin)],
            'duplicate host':self.trusted+[('Host',self.host)],
        }
        for label,headers in cases.items():
            with self.subTest(label=label):
                self.assertEqual(self.request('POST','/result','{"marker":"injected"}',headers)[0],403)
                self.assertEqual((self.directory/'result.json').read_bytes(),saved)

    def test_navigation_needs_exact_host_but_not_an_origin_header(self):
        self.assertEqual(self.request('GET','/',headers=[('Host',self.host)])[0],200)
        for headers in [[],[('Host','example.invalid')],[('Host',self.host),('Host',self.host)]]:
            self.assertEqual(self.request('GET','/',headers=headers)[0],403)

if __name__=='__main__':unittest.main()
