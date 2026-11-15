"""Guard forced-indexed private host configuration without reading its contents."""
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
SCRIPT=Path(__file__).with_name('check_public_source.py')
class PublicSourceTests(unittest.TestCase):
    def test_force_added_android_configuration_and_signing_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);subprocess.run(['git','init','-q',str(root)],check=True)
            names=['adapters/android/sdk/google-services.json','adapters/android/proof/local.properties','signing/release.JKS','signing/debug.keystore','signing/keystore.properties','docs/rust-core/handoffs/private.md','.env.local']
            for name in names:
                p=root/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text('synthetic-value-must-not-appear')
            subprocess.run(['git','-C',str(root),'add','-f','.'],check=True)
            r=subprocess.run([sys.executable,str(SCRIPT),'--repo',str(root)],capture_output=True,text=True)
            self.assertEqual(r.returncode,1,r.stderr)
            for name in names:self.assertIn(name,r.stdout)
            self.assertNotIn('synthetic-value-must-not-appear',r.stdout+r.stderr)
    def test_public_examples_and_exact_sdk_locks_are_allowed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);subprocess.run(['git','init','-q',str(root)],check=True)
            for name in ['.env.example','adapters/windows/companion/package-lock.json','docs/rust-core/evidence/proof.json']:
                p=root/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text('{}')
            subprocess.run(['git','-C',str(root),'add','.'],check=True)
            r=subprocess.run([sys.executable,str(SCRIPT),'--repo',str(root)],capture_output=True,text=True)
            self.assertEqual(r.returncode,0,r.stdout+r.stderr)
if __name__=='__main__':unittest.main()
