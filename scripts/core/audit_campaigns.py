"""Reconcile stored synthetic traces, summaries and cross-host input identities."""
import argparse
import base64
from collections import Counter
import gzip
import hashlib
import json
from pathlib import Path

def audit(directory):
    directory=Path(directory);summary=json.loads((directory/'summary.json').read_text())
    trace=directory/'cases.jsonl.gz';sha=hashlib.sha256(trace.read_bytes()).hexdigest()
    assert sha==summary['traceSha256'],'Trace digest mismatch'
    unique=set();seeds=Counter();families=Counter();outcomes=Counter();sequence=hashlib.sha256();oversize=0
    with gzip.open(trace,'rt',encoding='utf8') as stream:
        for line in stream:
            case=json.loads(line);payload=base64.b64decode(case['requestBase64'],validate=True)
            digest=hashlib.sha256(payload).hexdigest();assert digest==case['requestSha256'],'Input digest mismatch'
            assert case['index']==seeds[case['seed']],'Case order mismatch'
            assert case['pass'] and all(case[c]['response']==case['expected'] and case[c]['inputImmutable'] for c in ['native','wasm']),'Observed result mismatch'
            if len(payload)>4*1024*1024:
                oversize+=1;assert case['native']['transportStatus']==2 and case['native']['consumer']=='native_transport_rejection_and_actual_core_cli'
            unique.add(digest);seeds[case['seed']]+=1;families[case['family']]+=1
            expected=case['expected'];outcomes['ok' if expected['ok'] else 'error/'+expected['error']['code']]+=1
            sequence.update(json.dumps([case['seed'],case['index'],digest,expected],sort_keys=True,separators=(',',':')).encode()+b'\n')
    assert set(seeds)==set(range(summary['seeds'])) and all(n==172 for n in seeds.values()),'Seed denominator mismatch'
    assert sum(seeds.values())==summary['cases'] and len(unique)==summary['uniqueInputs'],'Input denominator mismatch'
    assert dict(outcomes)==summary['expectedOutcomes'],'Outcome denominator mismatch'
    assert {k:v['cases'] for k,v in summary['families'].items()}==dict(families),'Family denominator mismatch'
    assert summary['failedCases']==0 and all(v['failed']==0 for v in summary['families'].values()),'Summary failure mismatch'
    return dict(status='PASS',host=summary['host'],seeds=len(seeds),cases=sum(seeds.values()),uniqueInputs=len(unique),nativeAbiCases=sum(seeds.values())-oversize,nativeTransportRejectionPlusActualCliCases=oversize,wasmCases=sum(seeds.values()),expectedOutcomes=dict(outcomes),sequenceSha256=sequence.hexdigest(),traceSha256=sha)

def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('directories',nargs='+',type=Path);args=parser.parse_args()
    results=[audit(p) for p in args.directories]
    assert len({r['sequenceSha256'] for r in results})==1,'Cross-host input or expected result mismatch'
    print(json.dumps(dict(status='PASS',sameInputAndOracleSequence=True,hosts=results),indent=2)+'\n')
if __name__=='__main__':main()
