"""Validate synthetic product schema, exact-case paths, anchors and asset closure.

Offline; no media generation, SDK calls, held-out data or personal analytics.
"""
import hashlib
import json
from pathlib import Path, PurePosixPath
import sys
import wave
import tarfile
import re
import subprocess

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[1]
ASSET_ROOTS = ('preview/public/media', 'preview/public/narration-a', 'preview/public/tts-quality', 'preview/public/first-value')
CASES = {'empty', 'first-note', 'first-voice', 'unprocessed', 'partial', 'failed', 'blocked', 'missing-original', 'offline', 'denied', 'revoked', 'correction', 'deleted', 'unknown-date', 'am-plan', 'pm-today', 'timezone', 'proposal-paused', 'today-partial', 'today-blocked', 'today-failed', 'today-missing-original', 'today-offline'}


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


def canonical_clauses(root, commit):
    """Read the frozen Git object, not a trace's self-declared row count/quote."""
    path = 'docs/product/plan.md'
    text = subprocess.check_output(['git', '-C', str(root), 'show', commit + ':' + path], text=True)
    tables = {section: [] for section in ('F.1', 'F.2', 'F.3', 'F.4', 'G')}
    section = None
    literals = {}
    for number, line in enumerate(text.splitlines(), 1):
        found = re.match(r'^## (F\.[1-4])\b', line)
        if found:
            section = found[1]
        elif line.startswith('# 부록 G.'):
            section = 'G'
        elif line.startswith('#'):
            section = None
        source = {'path': path, 'line': number, 'endLine': number, 'quote': line}
        if section and line.startswith('|'):
            tables[section].append(source)
        for identifier in re.findall(r'\*\*(G-[A-Z0-9-]+) / V55-\d+\*\*', line):
            literals[identifier] = source
    expected_f = {}
    for section, count in [('F.1', 18), ('F.2', 8), ('F.3', 8), ('F.4', 8)]:
        rows = tables[section][2:]
        if len(rows) != count:
            raise ValueError('frozen canonical F denominator mismatch: ' + section)
        for ordinal, source in enumerate(rows, 1):
            product_id = source['quote'].split('|')[1].strip() if section in ('F.1', 'F.4') else None
            expected_f[(section, ordinal)] = {'source': source, 'productCaseId': product_id, 'testId': product_id or f'{section}-row-{ordinal}'}
    decisions = tables['G'][2:]
    if len(decisions) != 8 or len(literals) != 8:
        raise ValueError('frozen canonical G denominator mismatch')
    expected_g = {f'G-table-row-{i}': {'source': source, 'productCaseId': None} for i, source in enumerate(decisions, 1)}
    expected_g.update({key: {'source': source, 'productCaseId': key} for key, source in literals.items()})
    return expected_f, expected_g


def validate_trace(root, trace):
    schema = json.loads(exact_path(root, 'fixtures/schema/product.schema.json').read_text())
    trace_schema = {'$schema': schema['$schema'], '$defs': schema['$defs'], **schema['$defs']['trace']}
    errors = ['trace schema: ' + e.json_path + ': ' + e.message for e in Draft202012Validator(trace_schema).iter_errors(trace)]
    if errors:
        return errors
    records = json.loads((root / 'docs/execution/v5.5/requirements-map.json').read_text())['rows']
    expected_refs = {row['id'] for row in records if row['ownerTask'] == 'M0-04' or 'M0-04' in row.get('consumerTasks', [])}
    ids = [row['id'] for row in trace['requirements']]
    if set(ids) != expected_refs or len(ids) != len(expected_refs):
        errors.append('requirement trace mismatch')
    by_id = {row['id']: row for row in records}
    for row in trace['requirements']:
        original = by_id.get(row['id'])
        if not original or any(row[key] != original[key] for key in ('ownerTask', 'consumerTasks', 'sourceCommit', 'sourceRefs')):
            errors.append('requirement provenance mismatch: ' + row['id'])
        elif row['role'] != ('owner_and_verifier' if original['ownerTask'] == 'M0-04' else 'consumer'):
            errors.append('requirement role mismatch: ' + row['id'])
        for name in row['syntheticCheck'].split('+'):
            try:
                if not exact_path(root, name.strip()).is_file():
                    errors.append('missing test reference: ' + name)
            except (ValueError, OSError):
                errors.append('invalid test reference: ' + name)
    try:
        expected_f, expected_g = canonical_clauses(root, trace['sourceCommit'])
    except (ValueError, subprocess.CalledProcessError) as error:
        return errors + ['canonical source unavailable: ' + str(error)]
    fkeys = [(row['section'], row['ordinal']) for row in trace['appendixF']]
    if set(fkeys) != set(expected_f) or len(fkeys) != len(expected_f):
        errors.append('appendix F keys/duplicates mismatch')
    for row in trace['appendixF']:
        expected = expected_f.get((row['section'], row['ordinal']))
        if not expected or any(row[key] != expected[key] for key in ('source', 'productCaseId', 'testId')):
            errors.append('appendix F canonical provenance: ' + row['testId'])
        if row['section'] == 'F.2':
            n = row['ordinal'] - 1
            if row.get('purposeVector') != [n // 4, (n // 2) % 2, n % 2]:
                errors.append('purpose vector mismatch: ' + row['testId'])
    gids = [row['testId'] for row in trace['appendixG']]
    if set(gids) != set(expected_g) or len(gids) != len(expected_g):
        errors.append('appendix G keys/duplicates mismatch')
    for row in trace['appendixG']:
        expected = expected_g.get(row['testId'])
        if not expected or any(row[key] != expected[key] for key in ('source', 'productCaseId')):
            errors.append('appendix G canonical provenance: ' + row['testId'])
    declarations = (root / 'preview/src/core/journey.ts').read_text()
    scenario_ids = set(re.findall(r'\bid:\s*[\'"]([^\'"]+)[\'"]', declarations))
    source_text = (root / 'preview/src/core/fixtures.ts').read_text()
    source_ids = set(re.findall(r'(?:\bid:\s*|webSource\()[\'"]([^\'"]+)[\'"]', source_text))
    for row in trace['requirements'] + trace['appendixF'] + trace['appendixG']:
        key = row.get('id', row.get('testId'))
        if not row['baselineCases'] or not set(row['baselineCases']).issubset(CASES):
            errors.append('unknown/empty fixture reference: ' + key)
        if not set(row.get('existingScenarios', [])).issubset(scenario_ids):
            errors.append('unknown scenario reference: ' + key)
        if not set(row.get('legacySourceIds', [])).issubset(source_ids):
            errors.append('unknown legacy source reference: ' + key)
        if row.get('section') == 'F.3' and not row.get('legacySourceIds'):
            errors.append('missing legacy source reference: ' + key)
    return errors


def validate(root, manifest, purpose='dev'):
    errors = []
    schema = json.loads(exact_path(root, 'fixtures/schema/product.schema.json').read_text())
    errors.extend('schema: ' + e.json_path + ': ' + e.message for e in Draft202012Validator(schema).iter_errors(manifest))
    if errors:
        return errors
    if manifest['namespace'] != 'product-' + purpose:
        errors.append('purpose/namespace mismatch')
    assets = manifest['assets']
    paths = [a['path'] for a in assets]
    if len(set(paths)) != len(paths):
        errors.append('duplicate asset path')
    expected = {p.relative_to(root).as_posix() for base in ASSET_ROOTS for p in (root / base).rglob('*') if p.is_file()}
    if set(paths) != expected:
        errors.append('asset closure mismatch: missing/extra ' + str(sorted(set(paths) ^ expected)))
    authored_languages={'ko.wav':['ko'],'ko.txt':['ko'],'en.wav':['en'],'en.txt':['en'],'COPYING':['en'],'NOTICE.md':['en'],'generation.json':['ko','en'],'speech-sources.tar.gz':['ko','en']}
    for asset in assets:
        if asset['path'].startswith('preview/public/first-value/') and asset['language'] != authored_languages.get(PurePosixPath(asset['path']).name):
            errors.append('authored asset language declaration: ' + asset['path'])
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
    speech_by_language = {a['language']: a for a in generation['assets']}
    if set(speech_by_language) != {'ko', 'en'} or len(generation['assets']) != 2:
        errors.append('speech language denominator mismatch')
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
        if source['id'] in {a['sourceId'] for a in generation['assets']} and source['kind'] != 'voice':
            errors.append('generated original kind mismatch: ' + source['id'])
        if 'media' in source:
            for language, url in source['media'].items():
                if not url.startswith('/') or 'preview/public' + url not in paths:
                    errors.append('source media outside asset closure: ' + url)
                    continue
                speech = speech_by_language.get(language)
                if not speech or (source['id'], source['revision'], url) != (speech['sourceId'], speech['sourceRevision'], speech['mediaUrl']):
                    errors.append('source/media/generation binding: ' + source['id'])
                try:
                    target = exact_path(root, 'preview/public' + url)
                    with wave.open(str(target)) as wav:
                        actual_duration = round(wav.getnframes() * 1000 / wav.getframerate())
                        if wav.getnchannels() != 1 or wav.getsampwidth() != 2:
                            errors.append('unsupported original wave format: ' + url)
                    anchor = source.get('anchor', {}).get(language)
                    if not anchor or anchor['startMs'] >= anchor['endMs'] or anchor['endMs'] > actual_duration:
                        errors.append('invalid source anchor: ' + source['id'])
                    if speech and hashlib.sha256(target.read_bytes()).hexdigest() != speech['sha256']:
                        errors.append('source media language/hash mismatch: ' + url)
                except (ValueError, OSError, wave.Error, EOFError):
                    errors.append('source media is not a decoded WAV: ' + url)
                if speech and source['original'][language] != speech['script']:
                    errors.append('source/speech script mismatch: ' + source['id'])
    cases = [c['id'] for c in manifest['cases']]
    if set(cases) != CASES or len(cases) != len(CASES):
        errors.append('case denominator mismatch')
    for case in manifest['cases']:
        if case['sourceId'] and case['sourceId'] not in ids:
            errors.append('missing case source: ' + case['id'])
    trace = json.loads(exact_path(root, manifest['traceability']).read_text())
    if manifest['sourceCommit'] != trace['sourceCommit'] or manifest['baselineId'] != trace['baselineId']:
        errors.append('manifest/trace source or baseline drift')
    errors.extend(validate_trace(root, trace))
    return errors


def main():
    failures = []
    manifests = []
    for purpose in ('dev', 'demo'):
        path = f'fixtures/product/{purpose}/manifest.json'
        manifest = json.loads(exact_path(ROOT, path).read_text())
        manifests.append(manifest)
        failures.extend(path + ': ' + error for error in validate(ROOT, manifest, purpose))
    for key in ('baselineId', 'sources', 'assets', 'cases', 'languages', 'hosts'):
        if manifests[0][key] != manifests[1][key]:
            failures.append('dev/demo baseline drift: ' + key)
    if failures:
        print('\n'.join(failures))
        return 1
    print(f"Product fixture closure: dev/demo, {len(manifests[0]['assets'])} assets, {len(manifests[0]['cases'])} cases × 5 hosts × 2 languages; schema/hash/trace only, UX/native/people not inferred")
    return 0


if __name__ == '__main__':
    sys.exit(main())
