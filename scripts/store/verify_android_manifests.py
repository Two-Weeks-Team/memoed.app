"""Verify actual AGP merged proof policies and the separate Store backup rules.

Build configuration evidence only: this does not execute OS backup/restore.
"""
import argparse
import hashlib
import json
from pathlib import Path
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
ANDROID = '{http://schemas.android.com/apk/res/android}'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--variant', action='append', choices=['debug', 'release'])
    args = parser.parse_args()
    hashes = {}
    for variant in args.variant or ['debug', 'release']:
        name = 'adapters/android/proof/app/build/intermediates/merged_manifest/' + variant + '/process' + variant.capitalize() + 'MainManifest/AndroidManifest.xml'
        path = ROOT / name
        app = ET.parse(path).getroot().find('application')
        assert app is not None
        for key, expected in [('allowBackup', 'false'), ('fullBackupContent', 'false'), ('dataExtractionRules', '@xml/data_extraction_rules')]:
            assert app.get(ANDROID + key) == expected, (variant, key, app.get(ANDROID + key))
        hashes[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    rules = ET.parse(ROOT / 'adapters/android/proof/app/src/main/res/xml/data_extraction_rules.xml').getroot()
    for name in ['cloud-backup', 'device-transfer']:
        section = rules.find(name)
        assert section is not None
        assert {'root', 'sharedpref', 'database', 'file'}.issubset({node.get('domain') for node in section.findall('exclude')})
    paths = {'MemoedStore/' + suffix for suffix in ['coordinator.lock', 'main.sqlite-wal', 'main.sqlite-shm', 'main.sqlite-journal']}
    store = ROOT / 'adapters/android/store/src/main/res/xml'
    for file in ['memoed_store_backup_rules.xml', 'memoed_store_data_extraction_rules.xml']:
        doc = ET.parse(store / file).getroot()
        sections = [doc] if doc.tag == 'full-backup-content' else [doc.find('cloud-backup'), doc.find('device-transfer')]
        for section in sections:
            assert section is not None
            excluded = {(node.get('domain'), node.get('path')) for node in section.findall('exclude')}
            assert {('file', p) for p in paths}.issubset(excluded)
            assert not any(domain == 'file' and path in {'.', 'MemoedStore', 'MemoedStore/', 'MemoedStore/Media', 'MemoedStore/Media/'} for domain, path in excluded)
    print(json.dumps(dict(proofVariants=args.variant or ['debug', 'release'], proofBackup='disabled', storeCanonicalBackup='permitted; cache and nonce in noBackupFilesDir, sidecars excluded', mergedManifestSha256=hashes, scope='AGP merged manifest and XML only; OS backup/restore NOT_RUN')))


if __name__ == '__main__':
    main()
