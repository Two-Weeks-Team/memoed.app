"""Assemble the account-free actual-browser journal test, never private logs."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
from wasm_manifest import validate_build

ROOT = Path(__file__).resolve().parents[2]
p = argparse.ArgumentParser()
p.add_argument('--output', type=Path, default=ROOT / 'target/browser-journal')
args = p.parse_args()
identity = validate_build(root=ROOT)
args.output.mkdir(parents=True, exist_ok=True)
files = {name: ROOT / 'scripts/core/browser-journal' / name for name in ('index.html', 'test.mjs')}
files['completion.mjs'] = ROOT / 'scripts/core/browser-journal/completion.mjs'
files.update({name: ROOT / 'adapters/web' / name for name in ('indexeddb-journal.mjs', 'runtime.mjs', 'memoed.mjs')})
files.update({name: ROOT / 'target/web-pkg' / name for name in ('memoed_wasm.js', 'memoed_wasm_bg.wasm')})
files['fixture.json'] = ROOT / 'fixtures/core/runtime-begin.json'
files['collection.json'] = ROOT / 'fixtures/core/collection.json'
files['source-flow.json'] = ROOT / 'fixtures/core/source-flow.json'
for name, source in files.items():
    shutil.copyfile(source, args.output / name)
manifest = {'sourceHead': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
            'wasmBuildHead': identity['sourceHead'], 'rustTreeSha256': identity['rustTreeSha256'],
            'files': {name: hashlib.sha256(source.read_bytes()).hexdigest() for name, source in files.items()},
            'providerCalls': 0, 'authority': 'synthetic; local persistence only'}
(args.output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(json.dumps(manifest))
