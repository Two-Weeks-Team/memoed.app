"""Exercise the actual publication scanner, including a hash-valid poisoned copy."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
HERE=Path(__file__).resolve().parent
class PublicArtifactTests(unittest.TestCase):
    def test_actual_artifact_accepts_only_detector_constants_not_private_payload(self):
        for asset,payload,expected in [
            (None,None,0),
            ('memoed_wasm_bg.wasm',b'/Users/synthetic-private/source.rs',1),
            ('memoed_wasm_bg.wasm',b'/home/synthetic-private/source.rs',1),
            ('index.html',b'C:\\Users\\synthetic-private\\source.rs',1),
            ('index.html',b'"udid":"synthetic-private-device"',1),
            ('memoed_wasm_bg.wasm',b'AIza'+b'x'*30,1),
            ('index.html',b' .env.local ',1),
        ]:
            with self.subTest(asset=asset,payload=payload),tempfile.TemporaryDirectory() as temp:
                root=Path(temp);shutil.copy(HERE/'verify.py',root/'verify.py');shutil.copytree(HERE/'dist',root/'dist')
                if asset:
                    p=root/'dist'/asset;p.write_bytes(p.read_bytes()+payload)
                    manifest=json.loads((root/'dist/manifest.json').read_text());manifest['assets'][asset]=hashlib.sha256(p.read_bytes()).hexdigest()
                    (root/'dist/manifest.json').write_text(json.dumps(manifest))
                r=subprocess.run([sys.executable,str(root/'verify.py')],capture_output=True,text=True)
                self.assertEqual(r.returncode,expected,r.stdout+r.stderr)
                if expected:self.assertRegex(r.stdout+r.stderr,r'Private source marker|Credential-shaped content|Private device identity')
if __name__=='__main__':unittest.main()
