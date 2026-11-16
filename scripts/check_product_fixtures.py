"""Validate synthetic product schema, exact-case paths, anchors and asset closure.

Offline; no media generation, SDK calls, held-out data or personal analytics.
"""
import hashlib
import json
from pathlib import Path, PurePosixPath
import sys
import wave
import tarfile

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[1]
ASSET_ROOTS = ('preview/public/media', 'preview/public/narration-a', 'preview/public/tts-quality', 'preview/public/first-value')
CASES = {'empty', 'first-note', 'first-voice', 'unprocessed', 'partial', 'failed', 'blocked', 'missing-original', 'offline', 'denied', 'revoked', 'correction', 'deleted', 'unknown-date', 'am-plan', 'pm-today', 'timezone', 'proposal-paused'}


def exact_path(root, name):
    parts = PurePosixPath(name)
    if parts.is_absolute() or '..' in parts.parts or '\\' in name or not parts.parts:
        raise ValueError('unsafe path: ' + name)
    path = root
    for part in parts.parts:
        if part not in {p.name for p in path.iterdir()}:
            raise ValueError('missing or wrong-case path: ' + name)
        path = path / part
    if not path.resolve().is_relative_to(root.resolve()):
        raise ValueError('escaped root: ' + name)
    return path


def validate(root, manifest):
    errors = []
    schema = json.loads(exact_path(root, 'fixtures/schema/product.schema.json').read_text())
    errors.extend('schema: ' + e.json_path + ': ' + e.message for e in Draft202012Validator(schema).iter_errors(manifest))
    if errors:
        return errors
    assets = manifest['assets']
    paths = [a['path'] for a in assets]
    if len(set(paths)) != len(paths):
        errors.append('duplicate asset path')
    expected = {p.relative_to(root).as_posix() for base in ASSET_ROOTS for p in (root / base).rglob('*') if p.is_file()}
    if set(paths) != expected:
        errors.append('asset closure mismatch: missing/extra ' + str(sorted(set(paths) ^ expected)))
    for asset in assets:
        try:
            data = exact_path(root, asset['path']).read_bytes()
            if len(data) != asset['bytes'] or hashlib.sha256(data).hexdigest() != asset['sha256']:
                errors.append('asset identity: ' + asset['path'])
        except (ValueError, OSError) as e:
            errors.append(str(e))
    ids = [s['id'] for s in manifest['sources']]
    if len(set(ids)) != len(ids):
        errors.append('duplicate source id')
    generation = json.loads((root / 'preview/public/first-value/generation.json').read_text())
    if (generation.get('tool', {}).get('name') != 'eSpeak NG'
            or generation['tool'].get('revision') != '4870adfa25b1a32b4361592f1be8a40337c58d6c'
            or generation['tool'].get('mbrola') is not False
            or generation['tool'].get('systemVoices') is not False
            or generation.get('rights', {}).get('license') != 'GPL-3.0-or-later'):
        errors.append('speech tool/rights declaration mismatch')
    for field, name in [('licenseSha256', 'COPYING'), ('sourceArchiveSha256', 'speech-sources.tar.gz')]:
        if hashlib.sha256((root / 'preview/public/first-value' / name).read_bytes()).hexdigest() != generation['rights'].get(field):
            errors.append('speech rights/source identity: ' + name)
    with tarfile.open(root / 'preview/public/first-value/speech-sources.tar.gz') as archive:
        members = {entry.name: entry for entry in archive.getmembers()}
        expected_members = {'espeak-ng-1.52.0-source.tar.gz', 'sonic-fbf75c3-source.tar.gz', 'build-and-generate.sh', 'ko.txt', 'en.txt', 'source-manifest.json'}
        if set(members) != expected_members or any(not entry.isfile() for entry in members.values()):
            errors.append('speech source bundle member mismatch')
        else:
            source_manifest = json.load(archive.extractfile('source-manifest.json'))
            for entry in source_manifest['files']:
                payload = archive.extractfile(entry['path']).read()
                if len(payload) != entry['bytes'] or hashlib.sha256(payload).hexdigest() != entry['sha256']:
                    errors.append('speech corresponding source hash: ' + entry['path'])
    durations = {a['language']: a['durationMs'] for a in generation['assets']}
    for speech in generation['assets']:
        language = speech['language']
        data = (root / f'preview/public/first-value/{language}.wav').read_bytes()
        if len(data) != speech['bytes'] or hashlib.sha256(data).hexdigest() != speech['sha256']:
            errors.append('speech generation identity: ' + language)
        if (root / f'preview/public/first-value/{language}.txt').read_text().strip() != speech['script']:
            errors.append('speech input script mismatch: ' + language)
    for language, duration in durations.items():
        with wave.open(str(root / f'preview/public/first-value/{language}.wav')) as wav:
            if abs(wav.getnframes() * 1000 / wav.getframerate() - duration) > 1:
                errors.append('audio duration mismatch: ' + language)
    for source in manifest['sources']:
        if 'media' in source:
            for language, url in source['media'].items():
                if not url.startswith('/') or 'preview/public' + url not in paths:
                    errors.append('source media outside asset closure: ' + url)
                anchor = source.get('anchor', {}).get(language)
                if not anchor or anchor['startMs'] >= anchor['endMs'] or anchor['endMs'] > durations.get(language, 0):
                    errors.append('invalid source anchor: ' + source['id'])
                script = next(a['script'] for a in generation['assets'] if a['language'] == language)
                if source['original'][language] != script:
                    errors.append('source/speech script mismatch: ' + source['id'])
    cases = [c['id'] for c in manifest['cases']]
    if set(cases) != CASES or len(cases) != len(CASES):
        errors.append('case denominator mismatch')
    for case in manifest['cases']:
        if case['sourceId'] and case['sourceId'] not in ids:
            errors.append('missing case source: ' + case['id'])
    trace = json.loads(exact_path(root, manifest['traceability']).read_text())
    ledger = json.loads((root / 'docs/execution/v5.5/requirements-map.json').read_text())
    # Follow the existing ledger's records rather than asserting a count alone.
    records = ledger['rows']
    expected_refs = {x['id'] for x in records if x['ownerTask'] == 'M0-04' or 'M0-04' in x.get('consumerTasks', [])}
    actual_refs = [x['id'] for x in trace['requirements']]
    if set(actual_refs) != expected_refs or len(actual_refs) != len(expected_refs):
        errors.append('requirement trace mismatch')
    by_id = {row['id']: row for row in records}
    for row in trace['requirements']:
        original = by_id.get(row['id'])
        if not original or any(row[key] != original[key] for key in ('ownerTask', 'consumerTasks', 'sourceCommit', 'sourceRefs')):
            errors.append('requirement provenance mismatch: ' + row['id'])
        if not set(row['baselineCases']).issubset(CASES):
            errors.append('unknown requirement fixture: ' + row['id'])
    fkeys = {(x['section'], x['ordinal']) for x in trace['appendixF']}
    if fkeys != {(section, n) for section, count in [('F.1',18),('F.2',8),('F.3',8),('F.4',8)] for n in range(1,count+1)}:
        errors.append('appendix F trace mismatch')
    if len(trace['appendixG']) != 16 or len({x['testId'] for x in trace['appendixG']}) != 16:
        errors.append('appendix G trace mismatch')
    return errors


def main():
    failures = []
    manifests = []
    for purpose in ('dev', 'demo'):
        path = f'fixtures/product/{purpose}/manifest.json'
        manifest = json.loads(exact_path(ROOT, path).read_text())
        manifests.append(manifest)
        failures.extend(path + ': ' + error for error in validate(ROOT, manifest))
    for key in ('baselineId', 'sources', 'assets', 'cases', 'languages', 'hosts'):
        if manifests[0][key] != manifests[1][key]:
            failures.append('dev/demo baseline drift: ' + key)
    if failures:
        print('\n'.join(failures))
        return 1
    print(f"Product fixture closure: dev/demo, {len(manifests[0]['assets'])} assets, 18 cases × 5 hosts × 2 languages; schema/hash only, UX/native/people not inferred")
    return 0


if __name__ == '__main__':
    sys.exit(main())
