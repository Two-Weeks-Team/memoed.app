"""Runnable host-service example: no SDK, network, storage or UI dependency."""
import json,subprocess,sys
from pathlib import Path
root=Path(__file__).resolve().parents[2]
cli=root/'target/debug'/('memoed-cli.exe' if sys.platform=='win32' else 'memoed-cli')
def request(operation,**fields):
 payload=dict(schemaVersion=1,operation=operation,**fields)
 return json.loads(subprocess.check_output([str(cli)],input=json.dumps(payload).encode()))
def change(record,event):
 response=request('apply',record=record,originalId=record['original']['id'],expectedRevision=record['revision'],event=event)
 assert response['ok'],response
 return response['result']
record=request('create',original=dict(id='demo-o1',kind='audio',capturedAt='2026-11-13T00:00:00Z'))['result']
record=change(record,dict(type='interpret',placeId='gyeongpo',sdk='synthetic-sdk',model='synthetic-model',observedAt='2026-11-13T00:00:01Z'))
record=change(record,dict(type='correct_place',placeId='gangmun',correctedAt='2026-11-13T00:00:02Z'))
p=request('project',record=record,expectedRevision=record['revision'])['result']
assert p['resolvedPlaceId']=='gangmun' and p['confirmedVisitPlaceId'] is None
# Only an authentic, explicit place-and-date confirmation may enter this branch.
record=change(record,dict(type='confirm_visit',placeId='gangmun',period='2026-11-12',confirmedAt='2026-11-13T00:00:03Z'))
refs=[dict(originalId=record['original']['id'],revision=record['revision'])]
answer=request('check_answer',records=[record],claim=dict(placeId='gangmun',visited=True,sources=refs))
assert answer['result']['status']=='confirmed_visit'
print(answer['result']['message'])
record=change(record,dict(type='withdraw_visit'))
stale=request('validate_dependencies',records=[record],sources=refs)
assert stale['error']['code']=='stale_revision'
print('Withdrawal invalidated the prior answer/preparation dependency; source remains searchable.')
assert request('project',record=record,expectedRevision=record['revision'])['result']['sourceSearchable']
record=change(record,dict(type='withdraw_place_correction',withdrawnAt='2026-11-13T00:00:04Z'))
p=request('project',record=record,expectedRevision=record['revision'])['result']
assert p['resolvedPlaceId'] is None and p['placeId']=='gyeongpo'
print('Place correction withdrawal preserved the tentative interpretation and original.')
record=change(record,dict(type='delete'))
assert request('project',record=record,expectedRevision=record['revision'])['error']['code']=='deleted'
print('Deleted source cannot produce a current projection.')
