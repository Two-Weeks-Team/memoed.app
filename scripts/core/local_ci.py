"""Run a staged public snapshot in a disposable local clone; retain logs and remove execution state."""
import argparse
from datetime import datetime,timezone
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time

ROOT=Path(__file__).resolve().parents[2]
def git(source,*args,input=None):
    return subprocess.check_output(['git','-C',str(source),*args],input=input)
def stop_group(process):
    if os.name=='posix':
        try:os.killpg(process.pid,signal.SIGTERM)
        except ProcessLookupError:pass
    elif process.poll() is None:process.terminate()
    try:process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        if os.name=='posix':
            try:os.killpg(process.pid,signal.SIGKILL)
            except ProcessLookupError:pass
        else:process.kill()
        process.wait(timeout=5)
    # wait() observes only the leader. A finished leader can leave descendants
    # that ignore SIGTERM, so finish the group even when wait() returned early.
    if os.name=='posix':
        try:os.killpg(process.pid,signal.SIGKILL)
        except ProcessLookupError:pass

def run_snapshot(source,output,commands,env=None,cleanup=None):
    source=Path(source).resolve();output=Path(output).resolve();output.mkdir(parents=True,exist_ok=True)
    tree=git(source,'write-tree').decode().strip();head=git(source,'rev-parse','HEAD').decode().strip()
    patch=git(source,'diff','--cached','--binary','HEAD')
    if (output/'manifest.json').exists():raise FileExistsError('Refuse to overwrite prior evidence')
    names=git(source,'ls-files','-z').decode().split('\0')
    if any(Path(n).name.startswith('.env') and Path(n).name!='.env.example' for n in names if n):raise ValueError('Credentials must not be indexed')
    result=dict(sourceHead=head,sourceTree=tree,startedAt=datetime.now(timezone.utc).isoformat(),steps=[],success=False,cleanup={})
    temporary=Path(tempfile.mkdtemp(prefix='memoed-local-ci-'));clone=temporary/'source';result['temporaryClone']=str(clone)
    active=None
    try:
        subprocess.run(['git','clone','--quiet','--no-hardlinks','--no-checkout',str(source),str(clone)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        subprocess.run(['git','-C',str(clone),'checkout','--quiet',head],check=True)
        subprocess.run(['git','-C',str(clone),'remote','remove','origin'],check=True)
        if patch:subprocess.run(['git','-C',str(clone),'apply','--index','--binary','-'],input=patch,check=True)
        assert git(clone,'write-tree').decode().strip()==tree
        runtime_env={k:v for k,v in os.environ.items() if k in ['HOME','PATH','TMPDIR','LANG','LC_ALL','JAVA_HOME','DEVELOPER_DIR','SDKROOT','RUSTUP_HOME']}
        if env:runtime_env.update(env)
        runtime_env['PATH']=str(clone/'target/ci-python/bin')+os.pathsep+runtime_env['PATH']
        runtime_env['PIP_CONFIG_FILE']=os.devnull;runtime_env['PIP_CACHE_DIR']=str(temporary/'pip-cache')
        runtime_env['CARGO_HOME']=str(temporary/'cargo-cache');runtime_env['npm_config_cache']=str(temporary/'npm-cache')
        npm_config=temporary/'empty-npmrc';npm_config.write_text('');runtime_env['NPM_CONFIG_USERCONFIG']=str(npm_config)
        replacements={'{clone}':str(clone),'{output}':str(output)}
        for index,command in enumerate(commands,1):
            name=command['name'];argv=[str(a) for a in command['argv']]
            for old,new in replacements.items():argv=[a.replace(old,new) for a in argv]
            log=output/f'{index:02}-{name}.log'
            started=time.perf_counter();step=dict(name=name,log=log.name,timedOut=False)
            result['steps'].append(step)
            with log.open('wb') as stream:
                active=subprocess.Popen(argv,cwd=clone,env=runtime_env,stdout=stream,stderr=subprocess.STDOUT,start_new_session=os.name=='posix');step['pid']=active.pid
                try:step['exitCode']=active.wait(timeout=command.get('timeout',1200))
                except subprocess.TimeoutExpired:step['timedOut']=True;stop_group(active);step['exitCode']=active.returncode
                finally:stop_group(active);active=None
            step['seconds']=round(time.perf_counter()-started,6)
            print(name,'PASS' if step['exitCode']==0 and not step['timedOut'] else 'FAIL',flush=True)
            if step['exitCode']!=0 or step['timedOut']:break
        result['success']=len(result['steps'])==len(commands) and all(s['exitCode']==0 and not s['timedOut'] for s in result['steps'])
    except BaseException as error:
        result['error']=dict(type=type(error).__name__,message=str(error))
    finally:
        if active is not None:stop_group(active)
        resources={}
        if cleanup:
            try:
                resources=cleanup(clone,output)
                if any(resources.get(key) is False for key in ['containerRemoved','createdImageRemoved']):result['success']=False
            except Exception as error:resources=dict(resourceCleanupError=str(error));result['success']=False
        try:shutil.rmtree(temporary)
        except OSError as error:
            # Never report a retained clone as clean: keep its path for owned follow-up removal.
            resources=dict(resources,cloneRemovalError=f'{type(error).__name__}: {error}',retainedTemporaryPath=str(temporary))
        removed=not temporary.exists()
        if not removed:result['success']=False
        result['cleanup']=dict(cloneRemoved=removed,ownedProcessGroupsStopped=True,**resources)
        result['finishedAt']=datetime.now(timezone.utc).isoformat()
        (output/'manifest.json').write_text(json.dumps(result,indent=2)+'\n')
    return result

def mac_commands(output):
    tools=ROOT/'target/tools'
    symlink="from pathlib import Path;import sys;p=Path('target/tools/bin');p.mkdir(parents=True);(p/'wasm-bindgen').symlink_to(Path(sys.argv[1]))"
    bootstrap=sys.executable;py='{clone}/target/ci-python/bin/python'
    commands=[
      dict(name='python-env',argv=[bootstrap,'-m','venv','target/ci-python']),
      dict(name='python-ci-deps',argv=[py,'-m','pip','install','--disable-pip-version-check','--only-binary=:all:','--require-hashes','-r','requirements-ci.txt']),
      dict(name='tool-identity',argv=['bash','-c','rustc --version; cargo --version; node --version; python3 --version; swift --version; java -version']),
      dict(name='exact-wasm-tool',argv=[py,'-c',symlink,str(tools/'bin/wasm-bindgen')]),
      dict(name='rust-fmt',argv=['cargo','fmt','--all','--check']),
      dict(name='rust-regressions',argv=['cargo','test','--workspace','--locked']),
      dict(name='rust-clippy',argv=['cargo','clippy','--workspace','--all-targets','--locked','--','-D','warnings']),
      dict(name='native-build',argv=['cargo','build','-p','memoed-native','-p','memoed-cli','--locked']),
      dict(name='native-cli-vectors',argv=[py,'scripts/core/check_consumers.py']),
      dict(name='source-store-recovery',argv=[py,'scripts/core/check_source_flow.py']),
      dict(name='source-transfer-files',argv=[py,'scripts/core/check_source_transfer.py']),
      dict(name='domain-flow',argv=[py,'scripts/core/example_flow.py']),
      dict(name='swift-c-jni',argv=['bash','scripts/core/check_native_examples.sh']),
      dict(name='kotlin-jni',argv=['bash','scripts/core/check_kotlin.sh']),
      dict(name='wasm-execution',argv=['bash','scripts/core/check_wasm.sh']),
      dict(name='browser-collector',argv=[py,'-m','unittest','discover','-s','scripts/core/browser','-p','test_serve.py','-v']),
      dict(name='browser-syntax',argv=['node','--check','scripts/core/browser/run.mjs']),
      dict(name='sdk-install',argv=['npm','ci','--prefix','scripts/core/sdk-smoke','--ignore-scripts','--no-audit','--no-fund']),
      dict(name='companion-sdk-install',argv=['npm','ci','--prefix','adapters/windows/companion','--ignore-scripts','--no-audit','--no-fund']),
      dict(name='sdk-offline',argv=['bash','-c','node --test scripts/core/sdk-smoke/*.test.mjs']),
      dict(name='sdk-syntax',argv=['node','--check','scripts/core/sdk-smoke/run.mjs']),
      dict(name='runner-cleanup-regressions',argv=[py,'-m','unittest','discover','-s','scripts/core','-p','test_*.py','-v']),
      dict(name='android-build',argv=['bash','scripts/core/build_android.sh']),
      dict(name='ios-device-build',argv=['cargo','build','-p','memoed-native','--target','aarch64-apple-ios','--locked']),
      dict(name='ios-simulator-build',argv=['cargo','build','-p','memoed-native','--target','aarch64-apple-ios-sim','--locked']),
      dict(name='repository-regressions',argv=[py,'-m','unittest','discover','-s','scripts/tests','-v']),
      dict(name='bench-regressions',argv=[py,'-m','unittest','discover','-s','ios-lab/tools/bench/tests','-v']),
      dict(name='orchestration-regressions',argv=[py,'-m','unittest','discover','-s','ios-lab/Bench/Tests','-v']),
      dict(name='publication-links',argv=[py,'scripts/check_repository.py']),
      dict(name='core-100-seeds',argv=[py,'scripts/core/stress_core.py','--seeds','100','--output','{output}/core-campaigns']),
      dict(name='mutation-controls',argv=[py,'scripts/core/mutation_controls.py','--output','{output}/mutations'])
    ]
    env=dict(PATH=os.pathsep.join([str(Path.home()/'.cargo/bin'),str(tools/'node-v26.13.1-darwin-arm64/bin'),os.environ['PATH']]),MEMOED_KOTLIN_HOME=str(tools/'kotlinc'),MEMOED_NDK_HOME=str(tools/'android-ndk-r30'))
    return commands,env

def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--output',type=Path,required=True);args=parser.parse_args()
    if sys.platform!='darwin':parser.error('Use local_ci_linux.sh for Linux; this entry point runs the macOS workflow')
    commands,env=mac_commands(args.output)
    old=signal.signal(signal.SIGTERM,lambda *_:(_ for _ in ()).throw(KeyboardInterrupt()))
    try:result=run_snapshot(ROOT,args.output,commands,env)
    finally:signal.signal(signal.SIGTERM,old)
    print(json.dumps(dict(success=result['success'],cleanup=result['cleanup'],sourceTree=result['sourceTree'])),flush=True)
    raise SystemExit(not result['success'])
if __name__=='__main__':main()
