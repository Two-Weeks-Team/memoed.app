"""Run only the owned emulator fixture and judge the actual test denominator.

No physical device selection, account changes, provider calls or generic cleanup.
The caller owns emulator lifecycle; private serial/AVD routing stays in argv/raw.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys


def instrumentation_seconds(value):
    seconds = int(value)
    if not 1 <= seconds <= 86_400:
        raise argparse.ArgumentTypeError('instrumentation timeout must be 1..86400 seconds')
    return seconds


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--adb', required=True)
    parser.add_argument('--serial', required=True)
    parser.add_argument('--avd', required=True)
    parser.add_argument('--apk', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--test', default='co.twoweeks.memoed.store.RecoveryTests')
    # The full API 26/36 Store suite takes about 150-380 s on a loaded host; 180 s cut off valid runs.
    parser.add_argument('--instrumentation-timeout', type=instrumentation_seconds, default=600)
    args = parser.parse_args()
    if not re.fullmatch(r'emulator-\d{4,5}', args.serial):
        raise ValueError('Only an explicitly owned emulator serial is supported')
    args.output.mkdir(parents=True, exist_ok=False)
    adb = [args.adb, '-s', args.serial]

    def call(name, command, timeout=60):
        p = subprocess.run(command, capture_output=True, timeout=timeout)
        raw = p.stdout + p.stderr
        (args.output / (name + '.log')).write_bytes(raw)
        if p.returncode:
            raise RuntimeError(name + ' failed with exit ' + str(p.returncode))
        return raw.decode('utf-8', errors='strict')

    name = call('avd-name', adb + ['emu', 'avd', 'name']).splitlines()
    if not name or name[0].strip() != args.avd:
        raise ValueError('Emulator ownership name mismatch; no install performed')
    if call('boot-state', adb + ['shell', 'getprop', 'sys.boot_completed']).strip() != '1':
        raise RuntimeError('Owned emulator is not booted')
    package = 'co.twoweeks.memoed.store.fixture.m101'
    aapt = Path(args.adb).resolve().parents[1] / 'build-tools/36.0.0' / ('aapt2.exe' if sys.platform == 'win32' else 'aapt2')
    badging = call('apk-badging', [str(aapt), 'dump', 'badging', str(args.apk)])
    if not re.search(r"^package: name='" + re.escape(package) + r"'", badging, re.M):
        raise ValueError('Fixture APK package mismatch; no install performed')
    previous = subprocess.run(adb + ['shell', 'run-as', package, 'cat', 'no_backup/m101-fixture-cleanup.jsonl'], capture_output=True)
    (args.output / 'audit-before.private.jsonl').write_bytes(previous.stdout)
    (args.output / 'audit-before-retrieval.log').write_bytes(previous.stderr)
    installed = subprocess.run(adb + ['shell', 'pm', 'path', package], capture_output=True)
    if previous.returncode == 0:
        audit_before_state = 'existing_audit'
    elif not installed.stdout.strip():
        audit_before_state = 'fixture_not_installed'
    elif b'No such file' in previous.stdout + previous.stderr:
        audit_before_state = 'installed_without_audit'
    else:
        raise RuntimeError('Cannot read pre-existing fixture audit; no install performed')
    baseline = previous.stdout.splitlines() if previous.returncode == 0 else []
    baseline_ids = {json.loads(line)['caseId'] for line in baseline}
    (args.output / 'audit-boundary.json').write_text(json.dumps(dict(state=audit_before_state, rows=len(baseline), sha256=hashlib.sha256(previous.stdout).hexdigest()), indent=2)+'\n')
    call('install', adb + ['install', '-t', '-r', str(args.apk)])
    timed_out = False
    try:
        raw = call('instrumentation', adb + ['shell', 'am', 'instrument', '-w', '-r', '-e', 'class', args.test,
                                           package + '/android.test.InstrumentationTestRunner'], timeout=args.instrumentation_timeout)
    except subprocess.TimeoutExpired as error:
        # Keep the partial output and still record a failed result and the cleanup audit.
        timed_out = True
        partial = (error.stdout or b'') + (error.stderr or b'')
        (args.output / 'instrumentation.log').write_bytes(partial)
        raw = partial.decode('utf-8', errors='replace')
    match = re.search(r'\bOK \((\d+) tests?\)', raw)
    failures = re.findall(r'INSTRUMENTATION_STATUS_CODE: (-[12])\b', raw)
    successful = len(re.findall(r'INSTRUMENTATION_STATUS_CODE: 0\b', raw))
    instrumentation_passed = bool(not timed_out and match and int(match[1]) > 0 and int(match[1]) == successful
                                  and not failures and 'FAILURES!!!' not in raw)
    # Leave a failed result if cleanup audit retrieval or validation raises.
    result = dict(passed=False, tests=int(match[1]) if match else None, successfulStatuses=successful,
                  failureStatuses=len(failures), instrumentationTimedOut=timed_out,
                  instrumentationTimeoutSeconds=args.instrumentation_timeout,
                  apkSha256=hashlib.sha256(args.apk.read_bytes()).hexdigest(),
                  scope='Actual owned Android emulator/Keystore/SQLite; no physical device, provider or backup acceptance')
    (args.output / 'result.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
    audit = subprocess.run(adb + ['shell', 'run-as', package, 'cat', 'no_backup/m101-fixture-cleanup.jsonl'], capture_output=True)
    (args.output / 'key-cleanup.private.jsonl').write_bytes(audit.stdout)
    (args.output / 'key-cleanup-retrieval.log').write_bytes(audit.stderr)
    if audit.returncode:
        result['cleanupAuditAvailable'] = False
    else:
        lines = audit.stdout.splitlines()
        if lines[:len(baseline)] != baseline:
            raise RuntimeError('Pre-existing fixture audit changed')
        rows = [json.loads(line) for line in lines[len(baseline):] if line.strip()]
        result['cleanupAuditAvailable'] = True
        result['cleanupCases'] = len(rows)
        ids = [row['caseId'] for row in rows]
        unique = len(set(ids)) == len(ids) and not baseline_ids.intersection(ids)
        def invalid(row):
            return (bool(row.get('failures')) or row.get('baselinePreserved') is not True
                    or row.get('baselineAliasCount') != row.get('finalAliasCount') or row.get('ownedFilesRemoved') is not True
                    or any(set(p.get('attemptedVersions', [])) != set(p.get('cleanedVersions', []))
                           or not set(p.get('returnedVersions', [])).issubset(set(p.get('attemptedVersions', [])))
                           for p in row.get('providers', [])))
        result['cleanupUniqueCases'] = unique
        result['cleanupFailures'] = sum(invalid(row) for row in rows)
        result['passed'] = (instrumentation_passed and not result['cleanupFailures']
                            and unique and len(rows) == result['tests'])
    (args.output / 'result.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(result))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
