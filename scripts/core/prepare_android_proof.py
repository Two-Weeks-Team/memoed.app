#!/usr/bin/env python3
"""Android proof helpers. Outputs go only to target/android-proof/.

  host-jni            Build the current Rust core + adapters/android/memoed_jni.c for the
                      host JVM so app unit tests can drive the actual byte JNI ABI.
  device-inputs      Capture exact Core/NDK inputs before the target compilation.
  device-manifest    Verify unchanged inputs and bind the built device JNI hash.
  verify-device-jni   Require the arm64 device library to match the current Core source.
  verify-apk <apk>    Check the packaged APK is credential-free, carries the copied JNI
                      library unchanged and requests no privacy-sensitive permission.
  verify-product-apk <apk> <debug|release>
                      Verify the product package, launcher, SDK levels and JNI.

No device, emulator, ADB, account or network service is touched.
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'target/android-proof'
TOOLCHAIN = '1.100.0'
DEVICE_JNI = ROOT / 'target/aarch64-linux-android/debug/libmemoed_jni.so'
CREDENTIAL_PATTERNS = {
    'google_api_key_shape': re.compile(rb'AIza[0-9A-Za-z_\-]{35}'),
    'private_key_block': re.compile(rb'-----BEGIN [A-Z ]*PRIVATE KEY-----'),
    'oauth_access_token_shape': re.compile(rb'ya29\.[0-9A-Za-z_\-]{20,}'),
}
# The SDK code legitimately contains these resource *names*; only an actual string
# resource with that name (what google-services.json generates) is a credential leak.
GOOGLE_SERVICES_RESOURCES = re.compile(r'string/(google_app_id|google_api_key|google_crash_reporting_api_key|gcm_defaultSenderId|firebase_database_url|project_id|google_storage_bucket)\b')
# Normal-level permissions merged from the pinned SDK artifacts (datatransport, AICore
# on-device beta, androidx.core). Anything else fails the check.
ALLOWED_MERGED_PERMISSIONS = {
    'android.permission.ACCESS_NETWORK_STATE',
    'com.google.android.apps.aicore.service.BIND_SERVICE',
}
PRODUCT_PERMISSIONS = {'android.permission.RECORD_AUDIO'}
SENSITIVE_PERMISSIONS = re.compile(
    r'RECORD_AUDIO|CAMERA|ACCESS_(FINE|COARSE|BACKGROUND)_LOCATION|READ_(CONTACTS|CALENDAR|SMS|CALL_LOG|PHONE_STATE|'
    r'MEDIA_[A-Z_]+|EXTERNAL_STORAGE)|WRITE_EXTERNAL_STORAGE|BODY_SENSORS|ACTIVITY_RECOGNITION|FOREGROUND_SERVICE_'
    r'(MICROPHONE|CAMERA|MEDIA_PROJECTION)|SYSTEM_ALERT_WINDOW|POST_NOTIFICATIONS|GET_ACCOUNTS|USE_CREDENTIALS')


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def toolchain_bin() -> Path:
    home = Path(os.environ.get('RUSTUP_HOME', Path.home() / '.rustup'))
    matches = sorted((home / 'toolchains').glob(f'{TOOLCHAIN}-*'))
    if not matches:
        raise SystemExit(f'Rust {TOOLCHAIN} toolchain not installed')
    return matches[0] / 'bin'


def core_source_hashes() -> dict:
    paths = [ROOT / p for p in ('Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', '.cargo/config.toml', 'adapters/android/memoed_jni.c', 'adapters/native/memoed.h', 'adapters/android/exports.map', 'scripts/core/build_android.sh', 'scripts/core/prepare_android_proof.py')]
    paths += [p for p in (ROOT / 'crates').rglob('*') if p.is_file() and (p.suffix == '.rs' or p.name == 'Cargo.toml')]
    return {str(p.relative_to(ROOT)): sha256(p) for p in sorted(set(paths)) if p.is_file()}


def host_jni() -> dict:
    before_sources = core_source_hashes()
    bin_dir = toolchain_bin()
    env = dict(os.environ, PATH=f"{bin_dir}{os.pathsep}{os.environ['PATH']}", RUSTC=str(bin_dir / 'rustc'),
               CARGO_TARGET_DIR=str(OUT / 'cargo'))
    subprocess.run([str(bin_dir / 'cargo'), 'build', '-p', 'memoed-native', '--locked', '--offline'],
                   cwd=ROOT, env=env, check=True)
    java_home = Path(os.environ.get('JAVA_HOME') or subprocess.check_output(['/usr/libexec/java_home', '-v', '17'], text=True).strip())
    platform, name, shared = ('darwin', 'libmemoed_jni.dylib', '-dynamiclib') if sys.platform == 'darwin' else ('linux', 'libmemoed_jni.so', '-shared')
    target = OUT / 'host-jni' / name
    target.parent.mkdir(parents=True, exist_ok=True)
    static = OUT / 'cargo/debug/libmemoed_native.a'
    subprocess.run(['cc', '-std=c11', '-Wall', '-Wextra', '-Werror', '-fPIC', shared,
                    '-I', str(java_home / 'include'), '-I', str(java_home / 'include' / platform),
                    str(ROOT / 'adapters/android/memoed_jni.c'), str(static), *(['-ldl', '-lpthread', '-lm'] if platform == 'linux' else []), '-o', str(target)], check=True)
    if core_source_hashes() != before_sources:
        raise SystemExit('Core inputs changed during host JNI compilation')
    head = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    dirty = subprocess.check_output(['git', 'status', '--porcelain', '--', 'crates', 'Cargo.lock', 'adapters/android/memoed_jni.c'], cwd=ROOT, text=True)
    report = {'hostJni': str(target.relative_to(ROOT)), 'sha256': sha256(target), 'rustToolchain': TOOLCHAIN,
              'sourceHead': head, 'coreSourcesDirty': bool(dirty.strip()), 'coreSourceHashes': before_sources, 'javaHome': str(java_home),
              'purpose': 'host JVM unit tests only; not packaged in the APK'}
    (OUT / 'host-jni.json').write_text(json.dumps(report, indent=2) + '\n')
    return report


def device_inputs_current() -> dict:
    return {'coreSourceHashes': core_source_hashes(),
            'ndkPropertiesSha256': sha256(Path(os.environ['MEMOED_NDK_HOME']) / 'source.properties')}


def device_inputs() -> dict:
    report = device_inputs_current()
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'device-inputs.json').write_text(json.dumps(report, indent=2) + '\n')
    return report


def device_manifest() -> dict:
    before = json.loads((OUT / 'device-inputs.json').read_text())
    if before != device_inputs_current():
        raise SystemExit('Core/NDK inputs changed during Android compilation')
    report = {**before, 'sha256': sha256(DEVICE_JNI), 'target': 'aarch64-linux-android', 'api': 26,
              'rustToolchain': TOOLCHAIN, 'ndkRevision': '30.0.16248370',
              'sourceHead': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()}
    (OUT / 'device-jni.json').write_text(json.dumps(report, indent=2) + '\n')
    return report


def device_jni_binding() -> bool:
    try:
        report = json.loads((OUT / 'device-jni.json').read_text())
        return (report['sha256'] == sha256(DEVICE_JNI) and report['coreSourceHashes'] == core_source_hashes()
                and report['rustToolchain'] == TOOLCHAIN and report['ndkRevision'] == '30.0.16248370'
                and report['target'] == 'aarch64-linux-android' and report['api'] == 26)
    except (OSError, KeyError, ValueError):
        return False


def aapt2() -> Path:
    sdk = Path(os.environ.get('ANDROID_HOME') or os.environ.get('ANDROID_SDK_ROOT') or Path.home() / 'Library/Android/sdk')
    tool = sdk / 'build-tools/36.0.0/aapt2'
    if not tool.exists():
        raise SystemExit('build-tools 36.0.0 aapt2 not found')
    return tool


def verify_apk(apk: Path, product_variant: str | None = None) -> dict:
    application_id = 'dev.memoed.coreproof'
    if product_variant is not None:
        application_id = 'co.twoweeks.memoedagent' + ('.debug' if product_variant == 'debug' else '')
    allowed = ALLOWED_MERGED_PERMISSIONS | {application_id + '.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION'}
    findings, entries = [], []
    with zipfile.ZipFile(apk) as z:
        for info in z.infolist():
            entries.append(info.filename)
            if info.filename.endswith('google-services.json'):
                findings.append({'entry': info.filename, 'kind': 'google_services_file'})
            data = z.read(info.filename)
            for kind, pattern in CREDENTIAL_PATTERNS.items():
                if pattern.search(data):
                    findings.append({'entry': info.filename, 'kind': kind})
        jni_entries = [e for e in entries if e.endswith('/libmemoed_jni.so')]
        packaged = {e: hashlib.sha256(z.read(e)).hexdigest() for e in jni_entries}
    source_sha = sha256(DEVICE_JNI) if DEVICE_JNI.exists() else None
    badging = subprocess.run([str(aapt2()), 'dump', 'badging', str(apk)], capture_output=True, text=True, check=True).stdout
    permissions = sorted(set(re.findall(r"uses-permission: name='([^']+)'", badging)))
    package = re.search(r"package: name='([^']+)'", badging)
    product_permissions = PRODUCT_PERMISSIONS if product_variant is not None else set()
    allowed |= product_permissions
    sensitive = [p for p in permissions if SENSITIVE_PERMISSIONS.search(p) and p not in product_permissions]
    unexpected = [p for p in permissions if p != 'android.permission.INTERNET' and p not in allowed]
    resources = subprocess.run([str(aapt2()), 'dump', 'resources', str(apk)], capture_output=True, text=True, check=True).stdout
    for name in sorted(set(GOOGLE_SERVICES_RESOURCES.findall(resources))):
        findings.append({'entry': 'resources.arsc', 'kind': 'google_services_string_resource', 'name': name})
    report = {
        'apk': str(apk.relative_to(ROOT)) if apk.is_relative_to(ROOT) else apk.name,
        'apkSha256': sha256(apk), 'applicationId': package.group(1) if package else None,
        'permissions': permissions, 'sensitivePermissions': sensitive, 'unexpectedPermissions': unexpected,
        'mergedSdkPermissionsAllowed': sorted(allowed & set(permissions)),
        'credentialFindings': findings,
        'jniEntries': packaged, 'deviceJniSource': str(DEVICE_JNI.relative_to(ROOT)), 'deviceJniSourceSha256': source_sha,
        'jniMatchesSource': list(packaged) == ['lib/arm64-v8a/libmemoed_jni.so'] and set(packaged.values()) == {source_sha},
        'deviceJniBoundToCurrentSources': device_jni_binding(),
        'nativeAbis': sorted({e.split('/')[1] for e in entries if e.startswith('lib/') and e.count('/') >= 2}),
    }
    report['pass'] = (report['applicationId'] == application_id and not findings and not sensitive and not unexpected
                      and 'android.permission.INTERNET' in permissions and report['jniMatchesSource']
                      and report['deviceJniBoundToCurrentSources'])
    OUT.mkdir(parents=True, exist_ok=True)
    report_name = f'verify-{apk.stem}.json'
    if product_variant is not None:
        report['variant'] = product_variant
        report['launcher'] = "launchable-activity: name='co.twoweeks.memoed.MainActivity'" in badging
        report['sdkLevels'] = all(level in badging.splitlines() for level in ["minSdkVersion:'26'", "targetSdkVersion:'37'"])
        report['pass'] = (report['pass'] and PRODUCT_PERMISSIONS.issubset(permissions)
                          and report['launcher'] and report['sdkLevels'] and report['nativeAbis'] == ['arm64-v8a'])
        report_name = f'verify-product-{product_variant}.json'
    (OUT / report_name).write_text(json.dumps(report, indent=2) + '\n')
    return report


def main() -> int:
    if len(sys.argv) == 2 and sys.argv[1] in ('device-inputs', 'device-manifest'):
        print(json.dumps(device_inputs() if sys.argv[1] == 'device-inputs' else device_manifest(), indent=2))
        return 0
    if len(sys.argv) >= 2 and sys.argv[1] == 'host-jni':
        print(json.dumps(host_jni(), indent=2))
        return 0
    if sys.argv[1:] == ['verify-device-jni']:
        if not device_jni_binding():
            sys.exit('Android JNI is missing or stale. Run scripts/core/build_android.sh with the pinned NDK.')
        return 0
    proof_apk = len(sys.argv) == 3 and sys.argv[1] == 'verify-apk'
    product_apk = len(sys.argv) == 4 and sys.argv[1] == 'verify-product-apk' and sys.argv[3] in ('debug', 'release')
    if proof_apk or product_apk:
        report = verify_apk(Path(sys.argv[2]).resolve(), sys.argv[3] if product_apk else None)
        print(json.dumps(report, indent=2))
        return 0 if report['pass'] else 1
    print(__doc__)
    return 2


if __name__ == '__main__':
    raise SystemExit(main())
