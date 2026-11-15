"""Exact Maven libraries for JVM runtime conformance, not Android device evidence."""
import hashlib
from pathlib import Path
import urllib.request
ROOT = Path(__file__).resolve().parents[2]
ARTIFACTS = (
    ('org/jetbrains/kotlinx', 'kotlinx-coroutines-core-jvm', '1.11.0', 'd1d75aa01dffbb4d1c520e67e4c4e7f5f6174718e7cb4632412503f2f0e604fa'),
    ('org/json', 'json', '20260814', '7dd2de1533e766e2b6c07d8194da85145ad313a167a4760050f5c9b6839604fe'),
)
def main():
    directory = ROOT / 'target/tools/runtime-test-libs'
    directory.mkdir(parents=True, exist_ok=True)
    for group, name, version, digest in ARTIFACTS:
        target = directory / f'{name}-{version}.jar'
        if not target.exists():
            with urllib.request.urlopen(f'https://repo.maven.apache.org/maven2/{group}/{name}/{version}/{target.name}', timeout=60) as response:
                content = response.read()
            if hashlib.sha256(content).hexdigest() != digest:
                raise RuntimeError('Maven artifact hash mismatch: ' + name)
            target.write_bytes(content)
        if hashlib.sha256(target.read_bytes()).hexdigest() != digest:
            raise RuntimeError('Cached artifact hash mismatch: ' + name)
        print(f'{name}:{version} SHA256 verified')
if __name__ == '__main__':
    main()
