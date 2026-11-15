"""Check disposable CI snapshot isolation and cleanup using real subprocesses."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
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
    def test_resource_cleanup_failure_prevents_success(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);source=root/'source';self.source(source)
            result=module.run_snapshot(source,root/'evidence',[dict(name='success',argv=[sys.executable,'-c','pass'])],cleanup=lambda *_:dict(containerRemoved=False))
            self.assertFalse(result['success']);self.assertTrue(result['cleanup']['cloneRemoved'])
    @unittest.skipUnless(os.name=='posix' and os.geteuid()!=0,'Needs POSIX permissions enforced for a non-root user')
    def test_clone_removal_failure_is_recorded_not_reported_as_success(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);source=root/'source';self.source(source);clone=None
            before=set(Path(tempfile.gettempdir()).glob('memoed-local-ci-*'))
            lock="import os;from pathlib import Path;p=Path('locked');p.mkdir();(p/'file').write_text('x');os.chmod(p,0o500)"
            try:
                result=module.run_snapshot(source,root/'evidence',[dict(name='lock',argv=[sys.executable,'-c',lock])])
                manifest=json.loads((root/'evidence'/'manifest.json').read_text())
                clone=Path(manifest['temporaryClone'])
                self.assertEqual(manifest,result)
                self.assertFalse(manifest['success'])
                self.assertFalse(manifest['cleanup']['cloneRemoved'])
                self.assertIn('cloneRemovalError',manifest['cleanup'])
                self.assertEqual(manifest['cleanup']['retainedTemporaryPath'],str(clone.parent))
                self.assertTrue(clone.parent.exists())
                self.assertEqual(manifest['steps'][0]['exitCode'],0)
            finally:
                # Remove only the temporary directories this test created.
                import shutil
                for left in set(Path(tempfile.gettempdir()).glob('memoed-local-ci-*'))-before:
                    locked=left/'source'/'locked'
                    if locked.exists():os.chmod(locked,0o700)
                    shutil.rmtree(left)
    @unittest.skipUnless(os.name=='posix','Process-group ownership is POSIX-specific')
    def test_exited_parent_does_not_leave_term_ignoring_child(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);source=root/'source';self.source(source);ready=root/'child.pid'
            child="import os,signal,time;from pathlib import Path;signal.signal(signal.SIGTERM,signal.SIG_IGN);Path("+repr(str(ready))+").write_text(str(os.getpid()));time.sleep(60)"
            parent="import subprocess,sys,time;from pathlib import Path;subprocess.Popen([sys.executable,'-c',"+repr(child)+"]);p=Path("+repr(str(ready))+");\nwhile not p.exists():time.sleep(.01)"
            pid=None
            try:
                result=module.run_snapshot(source,root/'evidence',[dict(name='orphan',argv=[sys.executable,'-c',parent],timeout=5)])
                pid=int(ready.read_text());self.assertTrue(result['success'])
                for _ in range(100):
                    status=subprocess.run(['ps','-o','stat=','-p',str(pid)],text=True,stdout=subprocess.PIPE).stdout.strip()
                    if not status or status.startswith('Z'):break
                    time.sleep(.01)
                self.assertTrue(not status or status.startswith('Z'),'Owned child is still running: '+status)
            finally:
                if pid:
                    try:os.kill(pid,9)
                    except ProcessLookupError:pass
if __name__=='__main__':unittest.main()
