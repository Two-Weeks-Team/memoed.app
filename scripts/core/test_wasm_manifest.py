import hashlib
import importlib.util
import json
from pathlib import Path
import runpy
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch
import wasm_manifest


class WasmIdentityTests(unittest.TestCase):
    def test_both_actual_stagers_reject_stale_source_before_publishing_files(self):
        actual = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ('Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'):
                (root / name).write_text('synthetic current input')
            (root / 'crates').mkdir()
            package = root / 'target/web-pkg'
            package.mkdir(parents=True)
            (package / 'build-manifest.json').write_text(json.dumps({'rustTreeSha256': '0' * 64, 'assets': {}}))
            scripts = root / 'scripts/core'
            scripts.mkdir(parents=True)
            for name in ('wasm_manifest.py', 'prepare_browser_journal.py'):
                shutil.copyfile(actual / 'scripts/core' / name, scripts / name)
            spec = importlib.util.spec_from_file_location('identity_proof_server', actual / 'scripts/core/browser/serve.py')
            server = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(server)
            browser_output = root / 'browser-output'
            with patch.object(server, 'ROOT', root), self.assertRaisesRegex(ValueError, 'WASM source differs'):
                server.stage(browser_output)
            self.assertFalse(browser_output.exists())
            journal_output = root / 'journal-output'
            with patch.object(sys, 'argv', ['prepare_browser_journal.py', '--output', str(journal_output)]), self.assertRaisesRegex(ValueError, 'WASM source differs'):
                runpy.run_path(str(scripts / 'prepare_browser_journal.py'), run_name='__main__')
            self.assertFalse(journal_output.exists())

    def test_source_and_asset_binding(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ('Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'crates/core/src/lib.rs'):
                p = root / name
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text('synthetic original ' + name)
            package = root / 'target/web-pkg'
            package.mkdir(parents=True)
            assets = {}
            for name in ('memoed_wasm.js', 'memoed_wasm_bg.wasm'):
                (package / name).write_bytes(b'synthetic asset')
                assets[name] = hashlib.sha256((package / name).read_bytes()).hexdigest()
            identity = {'rustTreeSha256': wasm_manifest.tree_hash(wasm_manifest.source_hashes(root)),
                        'assets': assets}
            (package / 'build-manifest.json').write_text(json.dumps(identity))
            self.assertEqual(wasm_manifest.validate_build(root=root), identity)
            source = root / 'crates/core/src/lib.rs'
            source.write_text('new source')
            with self.assertRaisesRegex(ValueError, 'WASM source differs'):
                wasm_manifest.validate_build(root=root)
            source.write_text('synthetic original crates/core/src/lib.rs')
            (package / 'memoed_wasm_bg.wasm').write_bytes(b'tampered')
            with self.assertRaisesRegex(ValueError, 'Generated asset hash changed'):
                wasm_manifest.validate_build(root=root)


if __name__ == '__main__':
    unittest.main()
