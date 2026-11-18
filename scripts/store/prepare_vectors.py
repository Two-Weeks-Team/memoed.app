"""Generate exact Source effects using the built CLI, not a test reimplementation.

Only the synthetic Store receipts below are authored here. Their literal
invariants are checked by the persistent host tests. No provider/OS claim.
"""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / 'target/debug' / ('memoed-cli.exe' if sys.platform == 'win32' else 'memoed-cli')


def core(operation, **fields):
    request = dict(schemaVersion=1, operation=operation, **fields)
    result = json.loads(subprocess.run([str(CLI)], input=json.dumps(request, ensure_ascii=False).encode(), capture_output=True, check=True).stdout)
    if not result['ok']:
        raise ValueError(result)
    return result['result']


def receipt(effect):
    rid = 'r:' + hashlib.sha256(effect['idempotencyKey'].encode()).hexdigest()
    if effect['kind'] == 'stage_original':
        o = effect['original']
        r = dict(kind='original_staged', sha256=o['sha256'], bytes=o['bytes'], handle=o['handle'], receiptId=rid)
    elif effect['kind'] == 'commit_source':
        r = dict(kind='source_committed', sourceSha256=effect['sourceSha256'], outboxSha256=effect['outboxSha256'], version=effect['outbox']['version'], receiptId=rid)
    elif effect['kind'] == 'apply_index':
        r = dict(kind='index_applied', projectionSha256=effect['projectionSha256'], version=effect['version'], receiptId=rid, purgedScopes=effect['purgeScopes'])
    else:
        raise ValueError(effect['kind'])
    return dict(type='receipt', effectId=effect['id'], receipt=r)


def mutation(run_id, intent, previous):
    result = core('source_begin', spec=dict(runId=run_id, clockDomain='store-fixture-clock', startedAtMs=10, stopAtMs=1000, mutation=intent))
    start = result
    steps = []
    while result['state']['pending']:
        s = result['state']
        authority = dict(ownerId=s['spec']['ownerId'], sourceId=s['source']['id'], rowRevision=previous['rowRevision'] if previous else 0,
                         contentRevision=previous['contentRevision'] if previous else 0, sourceEpoch=previous['sourceEpoch'] if previous else s['version']['sourceEpoch'],
                         deleted=previous is not None and previous['status'] in ('deleted', 'access_revoked'), observedAtMs=20)
        fields = dict(state=s, expectedRevision=s['revision'], nowMs=20, clockDomain='store-fixture-clock', authority=authority)
        prepared = core('source_prepare_effect', **fields)
        effect = prepared['effect']
        event = receipt(effect)
        if effect['kind'] == 'commit_source':
            previous = effect['source']
            authority.update(rowRevision=previous['rowRevision'], contentRevision=previous['contentRevision'], sourceEpoch=previous['sourceEpoch'], deleted=previous['status'] in ('deleted', 'access_revoked'))
        result = core('source_advance', state=prepared['state'], expectedRevision=prepared['state']['revision'], nowMs=20, clockDomain='store-fixture-clock', authority=authority, event=event)
        steps.append(dict(prepared=prepared, event=event, next=result))
    return dict(name=run_id, begin=start, steps=steps, final=result), result['state']['source']


def prepare():
    fixture = json.loads((ROOT / 'fixtures/core/source-flow.json').read_text())
    scenarios = []
    source = fixture['source']
    for name, intent in [
        ('ingest-a', dict(type='ingest', source=source)),
        ('correct-a', dict(type='correct_text', body='수정된 합성 계획', recordedAtMs=1794691000001)),
        ('hide-a', dict(type='set_hidden', hidden=True, recordedAtMs=1794691000002)),
        ('unhide-a', dict(type='set_hidden', hidden=False, recordedAtMs=1794691000003)),
        ('delete-a', dict(type='delete', recordedAtMs=1794691000004)),
    ]:
        intent['source'] = source
        scenario, source = mutation(name, intent, None if name == 'ingest-a' else source)
        scenarios.append(scenario)
    for ending in ('delete', 'revoke'):
        b = json.loads(json.dumps(fixture['source']))
        b['id'] = 'source-' + ending
        b['original']['handle'] = 'original-' + ending
        ingested, b = mutation('ingest-' + ending, dict(type='ingest', source=b), None)
        finished, b = mutation(ending + '-b', dict(type=ending, source=b, recordedAtMs=1794691000005), b)
        scenarios.extend([ingested, finished])
    missing = json.loads(json.dumps(fixture['source']))
    missing.update(id='source-missing', status='origin_missing')
    missing['original'].update(availability='missing', handle=None)
    for name, intent in [('ingest-missing',dict(type='ingest')),('hide-missing',dict(type='set_hidden',hidden=True,recordedAtMs=1794691000006)),('unhide-missing',dict(type='set_hidden',hidden=False,recordedAtMs=1794691000007)),('correct-missing',dict(type='correct_text',body='수정된 원본 누락 합성',recordedAtMs=1794691000008))]:
        intent['source']=missing
        scenario, missing=mutation(name,intent,None if name=='ingest-missing' else missing)
        scenarios.append(scenario)
    ack_loss=[]
    for scenario_index, prerequisites in [(4,[0,1,2,3]),(8,[7])]:
        scenario=scenarios[scenario_index]
        for step_index, step in enumerate(scenario['steps']):
            state=step['prepared']['state']
            authority=dict(ownerId=state['spec']['ownerId'],sourceId=state['source']['id'],rowRevision=state['version']['rowRevision'],contentRevision=state['version']['contentRevision'],sourceEpoch=state['version']['sourceEpoch'],deleted=True,observedAtMs=30)
            def advance(operation, result, **extra):
                return core(operation,state=result['state'],expectedRevision=result['state']['revision'],nowMs=30,clockDomain='store-fixture-clock',authority=authority,**extra)
            restored=advance('source_restore',step['prepared'])
            prepared=advance('source_prepare_effect',restored)
            assert prepared['effect']['kind']=='query_receipt'
            event=dict(type='receipt_found',effectId=prepared['effect']['id'],receipt=step['event']['receipt'])
            finished=advance('source_advance',prepared,event=event)
            assert finished['state']['committed']
            if step_index==len(scenario['steps'])-1:
                assert finished['view']['purged'] and finished['view']['phase']=='complete'
            ack_loss.append(dict(name=scenario['name']+'-'+step['prepared']['effect']['kind'],scenarioIndex=scenario_index,prerequisites=prerequisites,stepIndex=step_index,restored=restored,prepared=prepared,event=event,next=finished))
    alternate=json.loads(json.dumps(fixture['source']))
    body='different synthetic original B'
    alternate['original'].update(sha256=hashlib.sha256(body.encode()).hexdigest(),bytes=len(body.encode()))
    alternate['content']=None
    collision,_=mutation('collision-b',dict(type='ingest',source=alternate),None)
    c3 = json.loads(json.dumps(fixture['source']))
    c3.update(id='source-c3', sourceEpoch=2)
    c3['original']['handle'] = 'original-c3'
    c3_ingest,_ = mutation('ingest-c3', dict(type='ingest',source=c3), None)
    return dict(schemaVersion=1, originalText=fixture['originalText'], source=fixture['source'], scenarios=scenarios,ackLossCases=ack_loss,collision=dict(originalText=body,effect=collision['steps'][0]['prepared']['effect']),c3Ingest=c3_ingest,provenance='Actual memoed-cli Source engine; synthetic receipts and authority; no provider calls')


if __name__ == '__main__':
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'target/store-vectors.json'
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(prepare(), ensure_ascii=False, indent=2) + '\n')
    print('Source vectors:', len(json.loads(output.read_text())['scenarios']), 'scenarios;', hashlib.sha256(output.read_bytes()).hexdigest())
