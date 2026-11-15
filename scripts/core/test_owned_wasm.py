import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from owned_wasm import close_process, run_and_close


class OwnedWasmTests(unittest.TestCase):
    def child(self, code):
        return subprocess.Popen([sys.executable, '-c', code], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def test_success_waits_for_exact_child_exit(self):
        child = self.child('import sys; sys.stdin.read()')
        self.assertEqual(run_and_close(lambda: 17, lambda: close_process(child)), 17)
        self.assertEqual(child.returncode, 0)

    def test_nonzero_exit_is_failure(self):
        child = self.child('import sys; sys.stdin.read(); sys.exit(7)')
        with self.assertRaisesRegex(RuntimeError, 'exited 7'):
            close_process(child)
        self.assertEqual(child.returncode, 7)

    def test_timeout_kills_owned_child_and_is_failure(self):
        child = self.child('import time; time.sleep(30)')
        with self.assertRaisesRegex(RuntimeError, 'shutdown deadline'):
            close_process(child, .2)
        self.assertIsNotNone(child.poll())

    def test_body_and_cleanup_failures_both_survive(self):
        child = self.child('import sys; sys.stdin.read(); sys.exit(7)')
        def fail():
            raise ValueError('original validation failure')
        with self.assertRaises(ExceptionGroup) as observed:
            run_and_close(fail, lambda: close_process(child))
        self.assertEqual([type(e) for e in observed.exception.exceptions], [ValueError, RuntimeError])

    def test_cleanup_failure_reaches_real_parent_exit(self):
        command = 'import subprocess,sys; from owned_wasm import close_process,run_and_close; p=subprocess.Popen([sys.executable,"-c","import sys;sys.stdin.read();sys.exit(7)"],stdin=subprocess.PIPE,stdout=subprocess.PIPE);run_and_close(lambda:None,lambda:close_process(p))'
        result = subprocess.run([sys.executable, '-c', command], cwd=__import__('pathlib').Path(__file__).parent, capture_output=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'exited 7', result.stderr)

    def test_campaign_records_cleanup_failure_in_summary(self):
        import stress_core
        child = self.child('import sys;sys.stdin.read();sys.exit(7)')
        wasm = object.__new__(stress_core.Wasm)
        wasm.process = child
        with TemporaryDirectory() as directory, patch.object(stress_core, 'Native'), patch.object(stress_core, 'Wasm', return_value=wasm), patch.object(stress_core, 'campaigns', return_value=iter(())), patch.object(stress_core, 'state_campaign', return_value=iter(())):
            result = stress_core.run_campaigns(__file__, __file__, directory, seeds=1)
            self.assertEqual(result['status'], 'FAIL')
            self.assertIn('exited 7', result['cleanupError']['message'])
            self.assertTrue((Path(directory) / 'summary.json').is_file())

    def test_campaign_preserves_body_failure_with_cleanup_failure(self):
        import stress_core
        child = self.child('import sys;sys.stdin.read();sys.exit(7)')
        wasm = object.__new__(stress_core.Wasm)
        wasm.process = child
        def fail(_):
            raise ValueError('campaign body failed')
        with TemporaryDirectory() as directory, patch.object(stress_core, 'Native'), patch.object(stress_core, 'Wasm', return_value=wasm), patch.object(stress_core, 'campaigns', side_effect=fail):
            with self.assertRaises(ExceptionGroup) as observed:
                stress_core.run_campaigns(__file__, __file__, directory, seeds=1)
            self.assertEqual([type(e) for e in observed.exception.exceptions], [ValueError, RuntimeError])
            self.assertTrue((Path(directory) / 'summary.json').is_file())


if __name__ == '__main__':
    unittest.main()
