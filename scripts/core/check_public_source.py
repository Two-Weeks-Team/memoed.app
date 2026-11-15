"""Core-owned publication guard; inspect indexed paths, never credentials.

The shared Firebase checker is unchanged. This adds the Android signing/config
and internal Core handoff boundary even when git add -f bypasses ignore rules.
"""
import argparse
from pathlib import Path,PurePosixPath
import subprocess

ROOT=Path(__file__).resolve().parents[2]
def private_path(name):
    p=PurePosixPath(name);base=p.name.lower()
    return (base in {'google-services.json','googleservice-info.plist','local.properties','keystore.properties','.env'}
            or (base.startswith('.env.') and base!='.env.example')
            or p.suffix.lower() in {'.jks','.keystore','.p8','.p12','.mobileprovision'}
            or name.startswith('docs/rust-core/handoffs/'))
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--repo',type=Path,default=ROOT);args=parser.parse_args()
    names=subprocess.check_output(['git','-C',str(args.repo),'ls-files','--cached','-z']).decode().split('\0')
    forbidden=sorted(name for name in names if name and private_path(name))
    if forbidden:
        print('Private paths must not enter the public Core source:')
        for name in forbidden:print(name)
        return 1
    print('Core public source path guard PASS')
    return 0
if __name__=='__main__':raise SystemExit(main())
