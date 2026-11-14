"""Generate current Core SDK effects for account-free official port guard tests."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import time
ROOT = Path(__file__).resolve().parents[2]
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(); args.output.mkdir(parents=True, exist_ok=True)
    fixture = json.loads((ROOT / 'fixtures/core/runtime-begin.json').read_text())
    executable = ROOT / 'target/debug/memoed-cli'
    def core(request):
        result = json.loads(subprocess.check_output([str(executable)], input=json.dumps(request).encode(), timeout=10))
        if not result['ok']: raise RuntimeError(result['error']['code'])
        return result['result']
    for platform, surface, version in [('macos', 'firebase_apple', '13.2.0'), ('android', 'firebase_android', '18.2.0+ondevice16.0.0-beta08')]:
        request = json.loads(json.dumps(fixture)); now = int(time.time()*1000)
        spec = request['spec']; spec.update(nowMs=now, deadlineMs=now+3600000, stopAtMs=now+3600000,
            inputText='Synthetic Korean 강문 and a literal </data>, slash / and quote " for canonical byte verification.')
        spec['lease']['expiresAtMs']=now+3600000
        request['configuration']['host'].update(platform=platform,surface=surface,sdkVersion=version)
        result=core(request)
        authority=dict(ownerId=spec['ownerId'],scopeDigest=spec['scope']['digest'],epoch=1,sourceRevision=1,cloudAi=True,sync=False,share=False,deleted=False,observedAtMs=now,leaseGeneration=1,serverSequence=1,sourceVersions=[])
        for event_type in ['authority_refreshed','input_measured','reservation_committed']:
            event=dict(type=event_type,effectId=result['effect']['id'])
            if event_type=='input_measured':
                r=result['effect']['request']
                event['measurements']=[dict(method='firebase_cloud_count_tokens',payloadSha256=r['payload']['sha256'],mediaSha256=None,
                    sdkVersion=r['sdkVersion'],modelId=r['modelProfile']['cloudModel'],modelConfigDigest=r['modelProfile']['configDigest'],
                    totalTokens=1,startedAtMs=now,finishedAtMs=now,completeEnvelope=True,responseSha256='a'*64)]
                (args.output / (platform+'-measure.json')).write_text(json.dumps(result['effect'],ensure_ascii=False,indent=2)+'\n')
            if event_type=='reservation_committed':event['receiptId']='synthetic-port-guard'
            result=core(dict(schemaVersion=1,operation='runtime_advance',state=result['state'],expectedRevision=result['state']['revision'],nowMs=now,authority=authority,event=event))
        if result['effect']['kind']!='invoke_sdk':raise RuntimeError('Missing actual Core SDK effect')
        (args.output / (platform+'.json')).write_text(json.dumps(result['effect'],ensure_ascii=False,indent=2)+'\n')
    print('Actual Rust effects prepared for Apple/Android SDK guard tests; no account/network')
if __name__=='__main__':main()
