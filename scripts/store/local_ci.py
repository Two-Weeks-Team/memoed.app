"""Reproduce the changed workflow in an isolated staged clone.

Actual Windows/macOS signed keys/Android instrumentation remain separately
identified host runs. This runner never registers CI resources or deploys.
"""
import argparse
import importlib.util
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('core_local_ci', ROOT / 'scripts/core/local_ci.py')
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--output', type=Path, required=True)
    p.add_argument('--tools', type=Path, required=True, help='Accepted exact M0 tools directory')
    p.add_argument('--jdk', type=Path, required=True)
    p.add_argument('--android-sdk', type=Path, required=True)
    p.add_argument('--chrome', type=Path, required=True)
    args = p.parse_args()
    if sys.platform != 'darwin':
        p.error('This driver reproduces the macOS host; Windows actual runtime is a separate required CI job')
    tools = args.tools.resolve()
    commands, env = base.mac_commands(args.output)
    for c in commands:
        if c['name'] == 'exact-wasm-tool':
            c['argv'][-1] = str(tools / 'bin/wasm-bindgen')
    # Core/shell regressions run unchanged; the protected Store tests below
    # consume actual memoed-cli effects rather than a second policy engine.
    commands += [
        dict(name='public-source-api', argv=[sys.executable, 'scripts/core/check_public_source.py']),
        dict(name='wasm-source-flow', argv=[sys.executable, 'scripts/core/check_source_flow.py', '--wasm']),
        dict(name='wasm-source-transfer', argv=[sys.executable, 'scripts/core/check_source_transfer.py', '--wasm']),
        dict(name='runtime-100-seeds', argv=['node', 'scripts/core/runtime_campaign.mjs', '--seeds', '100', '--output', '{output}/runtime-campaigns']),
        dict(name='product-fixture-contract', argv=[sys.executable, 'scripts/check_product_fixtures.py']),
        dict(name='v55-plan-contract', argv=[sys.executable, 'scripts/check_v55_plan.py']),
        dict(name='firebase-install', argv=['npm', 'ci', '--prefix', 'scripts/firebase-live', '--ignore-scripts']),
        dict(name='firebase-contracts', argv=['npm', 'test', '--prefix', 'scripts/firebase-live']),
        dict(name='firebase-browser-bundle', argv=['node', 'scripts/firebase-live/node_modules/esbuild/bin/esbuild', 'scripts/firebase-live/browser-entry.mjs', '--bundle', '--format=esm', '--platform=browser', '--outfile=target/firebase-proof.js']),
        dict(name='authority-install', argv=['npm', 'ci', '--prefix', 'server', '--ignore-scripts', '--no-audit', '--no-fund']),
        dict(name='authority-imports', argv=[sys.executable, '-c', "import os;os.chdir('server');os.execvp('node',['node','--input-type=module','-e',\"await import('firebase-admin/app');await import('firebase-admin/auth');await import('firebase-admin/firestore');console.log('imports only; service not exercised')\"])"]),
        dict(name='store-vectors', argv=[sys.executable, 'scripts/store/prepare_vectors.py']),
        dict(name='swift-store', argv=['bash','scripts/store/check_swift.sh']),
        dict(name='web-browser-install', argv=['npm', 'ci', '--prefix', 'preview', '--ignore-scripts', '--no-audit', '--no-fund']),
        dict(name='web-store', argv=['node', 'scripts/store/web-test.mjs']),
        dict(name='windows-store-locked-restore', argv=[str(tools / 'dotnet-11.0.100/dotnet'), 'restore', 'adapters/windows/store/Tests/Memoed.Store.Tests.csproj', '--locked-mode']),
        dict(name='windows-store-crossbuild', argv=[str(tools / 'dotnet-11.0.100/dotnet'), 'build', 'adapters/windows/store/Tests/Memoed.Store.Tests.csproj', '--no-restore']),
        dict(name='android-store', argv=[str(tools / 'gradle-9.9.1/bin/gradle'), '-p', 'adapters/android/store', '--no-daemon', 'assembleDebug', 'assembleRelease', 'assembleDebugAndroidTest']),
        dict(name='sdk-fixtures', argv=[sys.executable, 'scripts/core/prepare_sdk_port_fixtures.py', '--output', 'target/sdk-port-fixtures']),
        dict(name='apple-sdk', argv=['swift', 'test', '--package-path', 'adapters/swift/sdk', '--scratch-path', 'target/apple-sdk', '--disable-automatic-resolution']),
        dict(name='android-sdk', argv=[str(tools / 'gradle-9.9.1/bin/gradle'), '-p', 'adapters/android/sdk', '--no-daemon', 'assembleDebug', 'assembleRelease', 'testDebugUnitTest']),
        dict(name='android-proof-fixtures', argv=[sys.executable, '-I', 'scripts/core/prepare_android_proof.py', 'host-jni']),
        dict(name='android-proof', argv=[str(tools / 'gradle-9.9.1/bin/gradle'), '-p', 'adapters/android/proof', '--no-daemon', ':app:assembleDebug', ':app:assembleRelease', ':app:testDebugUnitTest']),
        dict(name='android-proof-debug-apk', argv=[sys.executable, '-I', 'scripts/core/prepare_android_proof.py', 'verify-apk', 'adapters/android/proof/app/build/outputs/apk/debug/app-debug.apk']),
        dict(name='android-proof-release-apk', argv=[sys.executable, '-I', 'scripts/core/prepare_android_proof.py', 'verify-apk', 'adapters/android/proof/app/build/outputs/apk/release/app-release-unsigned.apk']),
        dict(name='android-merged-manifests', argv=[sys.executable, 'scripts/store/verify_android_manifests.py']),
        dict(name='docs-install', argv=['npm', 'ci', '--prefix', 'docs-site', '--ignore-scripts', '--no-audit', '--no-fund']),
        dict(name='docs-build', argv=[sys.executable, 'docs-site/build.py']),
        dict(name='docs-verify', argv=[sys.executable, 'docs-site/verify.py']),
        dict(name='docs-artifact-tests', argv=[sys.executable, '-m', 'unittest', 'discover', '-s', 'docs-site', '-p', 'test_public_artifact.py', '-v']),
        dict(name='docs-sdk-tests', argv=['node', '--test', 'docs-site/local-sdk.test.mjs']),
        dict(name='docs-syntax', argv=['node', '--check', 'docs-site/site/app.mjs']),
        dict(name='docs-package-dry-run', argv=[sys.executable, '-c', "import os;os.environ['WRANGLER_SEND_METRICS']='false';os.execvp('node',['node','docs-site/node_modules/wrangler/bin/wrangler.js','deploy','--config','docs-site/wrangler.jsonc','--dry-run'])"]),
        dict(name='dependency-contract', argv=[sys.executable, 'scripts/check_dependencies.py']),
    ]
    env.update(PATH=os.pathsep.join([str(Path.home()/'.cargo/bin'), str(tools/'node-v26.13.1-darwin-arm64/bin'), os.environ['PATH']]),
               JAVA_HOME=str(args.jdk.resolve()), ANDROID_HOME=str(args.android_sdk.resolve()),
               GRADLE_USER_HOME='{clone}/target/gradle-store-ci', MEMOED_STORE_CHROME=str(args.chrome.resolve()),
               MEMOED_KOTLIN_HOME=str(tools/'kotlinc'), MEMOED_NDK_HOME=str(tools/'android-ndk-r30'),
               MEMOED_APPLE_EFFECT_FIXTURE='{clone}/target/sdk-port-fixtures/macos.json',
               MEMOED_ANDROID_EFFECT_FIXTURE='{clone}/target/sdk-port-fixtures/android.json')
    # run_snapshot substitutes command argv, so resolve clone-relative fixture
    # paths through the cwd instead of adding private absolute checkout paths.
    for name, variable, value in [('apple-sdk','MEMOED_APPLE_EFFECT_FIXTURE','target/sdk-port-fixtures/macos.json'),('android-sdk','MEMOED_ANDROID_EFFECT_FIXTURE','target/sdk-port-fixtures/android.json')]:
        c = next(c for c in commands if c['name'] == name)
        original = c['argv']
        c['argv'] = [sys.executable, '-c', 'import os,sys;from pathlib import Path;os.environ[sys.argv[1]]=str(Path(sys.argv[2]).resolve());os.execvpe(sys.argv[3],sys.argv[3:],os.environ)', variable, value, *original]
    for c in commands:
        if c['name'] in ['android-store', 'android-proof']:
            c['argv']=[sys.executable, '-c', "import os,sys;from pathlib import Path;os.environ['GRADLE_USER_HOME']=str(Path('target/store-gradle-ci').resolve());os.execvpe(sys.argv[1],sys.argv[1:],os.environ)", *c['argv']]
        elif c['name'] == 'android-sdk':
            c['argv'][2]="import os,sys;from pathlib import Path;os.environ['GRADLE_USER_HOME']=str(Path('target/store-gradle-ci').resolve());os.environ[sys.argv[1]]=str(Path(sys.argv[2]).resolve());os.execvpe(sys.argv[3],sys.argv[3:],os.environ)"
    env.pop('MEMOED_APPLE_EFFECT_FIXTURE');env.pop('MEMOED_ANDROID_EFFECT_FIXTURE');env.pop('GRADLE_USER_HOME')
    result = base.run_snapshot(ROOT, args.output, commands, env)
    print('Local workflow:', result['success'], 'tree:', result['sourceTree'], 'cleanup:', result['cleanup'])
    return 0 if result['success'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
