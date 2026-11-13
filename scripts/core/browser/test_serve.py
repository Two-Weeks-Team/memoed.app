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
    def test_only_static_allowlist_and_bounded_json_result_are_exposed(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory=Path(temporary)
            (directory/'index.html').write_text('<h1>synthetic</h1>')
            (directory/'.env.local').write_text('synthetic-secret-must-stay-private')
            server=ThreadingHTTPServer(('127.0.0.1',0),server_module.handler_for(directory))
            thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
            try:
                connection=http.client.HTTPConnection(*server.server_address,timeout=2)
                connection.request('GET','/');response=connection.getresponse()
                self.assertEqual(response.status,200)
                self.assertIn("connect-src 'self'",response.getheader('Content-Security-Policy'))
                self.assertEqual(response.read(),b'<h1>synthetic</h1>')
                connection.request('GET','/.env.local');response=connection.getresponse()
                self.assertEqual(response.status,404);response.read()
                connection.request('POST','/result',body='not-json');response=connection.getresponse()
                self.assertEqual(response.status,400);response.read()
                self.assertFalse((directory/'result.json').exists())
                connection.request('POST','/result',body=json.dumps({'status':'PASS','checks':[]}),headers={'Content-Type':'application/json'})
                response=connection.getresponse();self.assertEqual(response.status,200);response.read()
                self.assertEqual(json.loads((directory/'result.json').read_text())['status'],'PASS')
                connection.request('POST','/result',body=b'',headers={'Content-Length':str(1024*1024+1)})
                response=connection.getresponse();self.assertEqual(response.status,413);response.read()
                connection.close()
            finally:
                server.shutdown();server.server_close();thread.join(timeout=2)

if __name__=='__main__':unittest.main()
