"""Check disposable CI snapshot isolation and cleanup using real subprocesses."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('local_ci',Path(__file__).with_name('local_ci.py'))
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
class CleanupTests(unittest.TestCase):
    def source(self,path):
        path.mkdir();subprocess.run(['git','init','-q',str(path)],check=True)
        (path/'source.txt').write_text('base')
        subprocess.run(['git','-C',str(path),'add','source.txt'],check=True)
        subprocess.run(['git','-C',str(path),'-c','user.name=Synthetic CI','-c','user.email=ci@example.invalid','commit','-qm','base'],check=True)
        (path/'source.txt').write_text('candidate');subprocess.run(['git','-C',str(path),'add','source.txt'],check=True)
        (path/'.env.local').write_text('synthetic-not-in-snapshot')
    def test_success_and_failure_both_remove_clone_but_keep_logs(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);source=root/'source';self.source(source)
            for exit_code in [0,7]:
                commands=[dict(name='isolation',argv=[sys.executable,'-c',"from pathlib import Path;assert Path('source.txt').read_text()=='candidate';assert not Path('.env.local').exists();print('executed')"]),dict(name='exit',argv=[sys.executable,'-c',f'raise SystemExit({exit_code})'])]
                result=module.run_snapshot(source,root/('evidence-'+str(exit_code)),commands)
                self.assertEqual(result['success'],exit_code==0)
                self.assertTrue(result['cleanup']['cloneRemoved'])
                self.assertFalse(Path(result['temporaryClone']).exists())
                self.assertIn('executed',(root/('evidence-'+str(exit_code))/'01-isolation.log').read_text())
                self.assertEqual((source/'source.txt').read_text(),'candidate')
    def test_timeout_terminates_owned_process_group_and_removes_clone(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);source=root/'source';self.source(source)
            command=dict(name='timeout',timeout=.2,argv=[sys.executable,'-c','import time; print("started",flush=True); time.sleep(60)'])
            result=module.run_snapshot(source,root/'evidence',[command])
            self.assertFalse(result['success']);self.assertTrue(result['steps'][0]['timedOut'])
            self.assertTrue(result['cleanup']['cloneRemoved'])
            with self.assertRaises(ProcessLookupError):os.kill(result['steps'][0]['pid'],0)
if __name__=='__main__':unittest.main()
