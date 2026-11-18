"""Negative controls in the disposable CI clone; never run against the working checkout."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT=Path(__file__).resolve().parents[2]
def sha(data):return hashlib.sha256(data).hexdigest()
def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--output',required=True,type=Path);args=parser.parse_args()
    if not ROOT.parent.name.startswith('memoed-local-ci-'):raise SystemExit('Mutation controls require the disposable local_ci clone')
    out=args.output;out.mkdir(parents=True,exist_ok=True)
    domain=ROOT/'crates/memoed-core/src/domain.rs';audio=ROOT/'crates/memoed-core/src/audio.rs'
    originals={p:p.read_bytes() for p in [domain,audio]}
    mutations=[
      ('stale_revision',domain,'if expected != self.revision {','if false && expected != self.revision {','domain/late_interpretation'),
      ('deleted_guard',domain,'fn require_revision(&self, expected: u64) -> CoreResult<()> {\n        self.validate()?;\n        if self.deleted {','fn require_revision(&self, expected: u64) -> CoreResult<()> {\n        self.validate()?;\n        if false && self.deleted {','deleted/apply'),
      ('withdrawn_visit',domain,'v.status == VisitStatus::Confirmed && v.place_id == claim.place_id','v.place_id == claim.place_id','answer/withdrawn'),
      ('duration_cap',audio,'if n > MAX_SAMPLES {','if false && n > MAX_SAMPLES {','audio/above_30_seconds'),
      ('duplicate_source',domain,'if !seen.insert(&source.original_id) {','if false && !seen.insert(&source.original_id) {','answer/duplicate')
    ]
    results=[]
    try:
        for name,path,before,after,family in mutations:
            for p,data in originals.items():p.write_bytes(data)
            text=path.read_text();assert text.count(before)==1,(name,text.count(before));path.write_text(text.replace(before,after))
            evidence=out/name;evidence.mkdir()
            with (evidence/'build.log').open('wb') as log:
                built=subprocess.run(['cargo','build','-p','memoed-native','-p','memoed-cli','--locked'],cwd=ROOT,stdout=log,stderr=subprocess.STDOUT)
            result=dict(name=name,expectedFailingFamily=family,buildExit=built.returncode)
            if built.returncode==0:
                with (evidence/'test.log').open('wb') as log:
                    tested=subprocess.run([sys.executable,'scripts/core/stress_core.py','--seeds','1','--stop-on-failure','--output',str(evidence/'campaign')],cwd=ROOT,stdout=log,stderr=subprocess.STDOUT)
                summary=json.loads((evidence/'campaign/summary.json').read_text())
                with gzip.open(evidence/'campaign/cases.jsonl.gz','rt') as trace:
                    failure=next((json.loads(line) for line in trace if not json.loads(line)['pass']),None)
                result.update(testExit=tested.returncode,failedCases=summary['failedCases'],observedFamily=failure['family'] if failure else None,detected=tested.returncode==1 and summary['failedCases']>0 and failure['family']==family)
            else:result['detected']=False
            results.append(result);print(name,'DETECTED' if result['detected'] else 'NOT_DETECTED',flush=True)
    finally:
        for path,data in originals.items():path.write_bytes(data)
        restored=all(p.read_bytes()==data for p,data in originals.items())
        rebuilt=subprocess.run(['cargo','build','-p','memoed-native','-p','memoed-cli','--locked'],cwd=ROOT,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
        (out/'restore-build.log').write_bytes(rebuilt.stdout)
        report=dict(mutations=results,sourceRestored=restored,baselineBuildExit=rebuilt.returncode,originalFileHashes={str(p.relative_to(ROOT)):sha(data) for p,data in originals.items()})
        report['status']='PASS' if len(results)==5 and all(r['detected'] for r in results) and restored and rebuilt.returncode==0 else 'FAIL'
        (out/'summary.json').write_text(json.dumps(report,indent=2)+'\n')
    raise SystemExit(report['status']!='PASS')
if __name__=='__main__':main()
