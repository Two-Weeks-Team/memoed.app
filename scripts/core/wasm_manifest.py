"""Bind generated WASM to the exact Rust source tree and lockfile."""
import hashlib
import json
from pathlib import Path
import subprocess
ROOT = Path(__file__).resolve().parents[2]
def source_hashes():
    files = [ROOT / name for name in ('Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml')]
    files += [p for p in (ROOT / 'crates').rglob('*') if p.is_file() and (p.suffix == '.rs' or p.name == 'Cargo.toml')]
    return {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(files)}
def tree_hash(files):
    return hashlib.sha256(json.dumps(files, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
def main():
    files = source_hashes()
    directory = ROOT / 'target/web-pkg'
    value = {'sourceHead': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
             'profile': 'release', 'compilerPathsRemapped': True,
             'rustTreeSha256': tree_hash(files), 'rustSources': files,
             'assets': {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(directory.glob('memoed_wasm*')) if p.is_file()}}
    (directory / 'build-manifest.json').write_text(json.dumps(value, indent=2) + '\n')
if __name__ == '__main__':
    main()
