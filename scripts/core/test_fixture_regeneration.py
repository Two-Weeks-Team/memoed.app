import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class FixtureRegenerationTests(unittest.TestCase):
    def test_regeneration_retains_every_checked_in_contract(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            script = root / 'scripts/core/make_fixtures.py'
            script.parent.mkdir(parents=True)
            shutil.copyfile(ROOT / 'scripts/core/make_fixtures.py', script)
            target = root / 'fixtures/core/vectors.json'
            target.parent.mkdir(parents=True)
            shutil.copyfile(ROOT / 'fixtures/core/vectors.json', target)
            before = target.read_bytes()
            check = subprocess.run([sys.executable, str(script), '--check'], capture_output=True)
            self.assertEqual(check.returncode, 0, check.stderr.decode())
            self.assertEqual(target.read_bytes(), before, 'read-only check must not replace the corpus')
            result = subprocess.run([sys.executable, str(script)], capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr.decode())
            self.assertEqual(json.loads(target.read_bytes()), json.loads(before))
            vectors = json.loads(target.read_bytes())
            self.assertEqual(len(vectors), 52)
            self.assertTrue({
                'content-manifest-independent-sha256', 'content-manifest-rejects-body-hash-mismatch',
                'content-store-authentic-revision', 'content-delete-removes-body',
                'core-selected-utf8-original-excerpt', 'time-dst-day',
                'source-independent-lineage-and-search',
            }.issubset({item['id'] for item in vectors}))


if __name__ == '__main__':
    unittest.main()
