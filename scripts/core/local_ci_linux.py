"""Owned Linux container on the local Unix-socket Docker engine, removed after validation."""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import uuid
from local_ci import ROOT,run_snapshot
IMAGE='rust@sha256:7dabf6d6fc774b4a25df2c10bd97cd9dfd444d1e3667bb607d29b31b4cd54d8c'

def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--output',type=Path,required=True);args=parser.parse_args()
    endpoint=subprocess.check_output(['docker','context','inspect','--format','{{.Endpoints.docker.Host}}'],text=True).strip()
    if not endpoint.startswith('unix://'):raise SystemExit('A local Unix-socket Docker engine is required')
    if subprocess.check_output(['docker','info','--format','{{.OSType}} {{.Architecture}}'],text=True).strip()!='linux aarch64':raise SystemExit('Pinned image is Linux arm64; this runner requires a local arm64 engine')
    existed=subprocess.run(['docker','image','inspect',IMAGE],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0
    name='memoed-core-ci-'+uuid.uuid4().hex
    def cleanup(clone,output):
        if subprocess.run(['docker','container','inspect',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0:
            subprocess.run(['docker','rm','-f',name],stdout=subprocess.PIPE,stderr=subprocess.PIPE,check=True)
        absent=subprocess.run(['docker','container','inspect',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode!=0
        # A timeout may prevent the main container's EXIT chown; recover only our mounted paths.
        if subprocess.run(['docker','image','inspect',IMAGE],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0:
            owner=str(os.getuid())+':'+str(os.getgid());helper=name+'-cleanup'
            try:
                subprocess.run(['docker','run','--rm','--name',helper,'--network','none','--mount','type=bind,src='+str(clone)+',dst=/cleanup','--mount','type=bind,src='+str(output)+',dst=/evidence',IMAGE,'chown','-R',owner,'/cleanup','/evidence'],check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=60)
            finally:
                subprocess.run(['docker','rm','-f',helper],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        image_removed=None
        if not existed:
            removed=subprocess.run(['docker','image','rm',IMAGE],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
            image_removed=removed.returncode==0
        return dict(containerRemoved=absent,imagePreexisted=existed,createdImageRemoved=image_removed,imageRef=IMAGE)
    commands=[dict(name='pinned-image',argv=['docker','pull',IMAGE],timeout=600),dict(name='linux-ci',timeout=2400,argv=['docker','run','--rm','--name',name,'--platform','linux/arm64','--env','MEMOED_HOST_UID='+str(os.getuid()),'--env','MEMOED_HOST_GID='+str(os.getgid()),'--mount','type=bind,src={clone},dst=/tmp/memoed-local-ci-linux/source','--mount','type=bind,src={output},dst=/evidence','--workdir','/tmp/memoed-local-ci-linux/source',IMAGE,'bash','scripts/core/local_ci_linux.sh'])]
    old=signal.signal(signal.SIGTERM,lambda *_:(_ for _ in ()).throw(KeyboardInterrupt()))
    try:result=run_snapshot(ROOT,args.output,commands,cleanup=cleanup)
    finally:signal.signal(signal.SIGTERM,old)
    print(json.dumps(dict(success=result['success'],cleanup=result['cleanup'],sourceTree=result['sourceTree'])),flush=True)
    raise SystemExit(not result['success'])
if __name__=='__main__':main()
