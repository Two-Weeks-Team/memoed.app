"""Regenerate synthetic, literal expected contract vectors; no user media."""
import argparse, hashlib, json, struct
from pathlib import Path
ROOT=Path(__file__).resolve().parents[2]
def req(operation,**kw): return dict(schemaVersion=1,operation=operation,**kw)
def ok(result): return dict(schemaVersion=1,ok=True,result=result)
def err(code): return dict(schemaVersion=1,ok=False,error=dict(code=code))
def wav(samples,channels=1,rate=16000,bits=16):
 data=struct.pack('<'+'h'*len(samples),*samples)
 return list(b'RIFF'+struct.pack('<I',36+len(data))+b'WAVEfmt '+struct.pack('<IHHIIHH',16,1,channels,rate,rate*channels*bits//8,channels*bits//8,bits)+b'data'+struct.pack('<I',len(data))+data)
def gate(samples,status,reason=None):
 return dict(status=status,reason=reason,sampleCount=len(samples),durationMs=len(samples)*1000//16000,clippedSamples=sum(abs(x)>=32760 for x in samples),activeDurationMs=(len(samples)*1000//16000 if status=='signal_present' or reason=='clipping' else 0),speech='not_evaluated')
def state(**kw):
 s=dict(original=dict(id='o1',kind='audio',capturedAt='2026-11-13T00:00:00Z'),revision=1,deleted=False,interpretation=None,correction=None,visit=None)
 s.update(kw); return s
visit=dict(placeId='gangmun',period='2026-11-12',confirmedAt='2026-11-13T00:01:00Z',status='confirmed')
interp=dict(placeId='gyeongpo',sdk='synthetic-sdk',model='synthetic-model',observedAt='2026-11-13T00:01:00Z')
correction=dict(status='active',withdrawnAt=None,placeId='gangmun',correctedAt='2026-11-13T00:02:00Z')
cases=[]
def add(name,request,expected): cases.append(dict(id=name,input=request,expected=expected))
add('unknown_schema',req('audio_gate',wav=[])|{'schemaVersion':2},err('unsupported_schema'))
add('invalid_wav',req('audio_gate',wav=[82,73,70,70]),err('invalid_wav'))
for name,samples,status,reason in [('zero',[0]*32,'rerecord','zero_pcm'),('dc',[1000]*32,'rerecord','dc_signal'),('quiet',[1,-1]*16,'rerecord','low_signal'),('clipping',[32767,-32768]*16,'rerecord','clipping'),('signal',[1200,-1200]*800,'signal_present',None)]:
 add('audio_'+name,req('audio_gate',wav=wav(samples)),ok(gate(samples,status,reason)))
bad=wav([10,-10]); bad[4]=0
add('riff_length_mismatch',req('audio_gate',wav=bad),err('invalid_wav'))
add('stereo_rejected',req('audio_gate',wav=wav([0]*32,channels=2)),err('unsupported_audio'))
add('bad_rate',req('audio_gate',wav=wav([0]*32,rate=8000)),err('unsupported_audio'))
add('create',req('create',original=state()['original']),ok(state()))
corrected=state(revision=3,interpretation=interp,correction=correction)
add('correct_place_not_visit',req('apply',record=state(revision=2,interpretation=interp),originalId='o1',expectedRevision=2,event=dict(type='correct_place',placeId=correction['placeId'],correctedAt=correction['correctedAt'])),ok(corrected))
add('wrong_original',req('apply',record=state(),originalId='o2',expectedRevision=1,event=dict(type='delete')),err('original_mismatch'))
add('late_interpretation',req('apply',record=corrected,originalId='o1',expectedRevision=2,event=dict(type='interpret',**interp)),err('stale_revision'))
add('deleted_cannot_resurrect',req('apply',record=state(revision=2,deleted=True),originalId='o1',expectedRevision=2,event=dict(type='interpret',**interp)),err('deleted'))
add('projection_correction',req('project',record=corrected,expectedRevision=3),ok(dict(sourceSearchable=True,resolvedPlaceId='gangmun',confirmedVisitPlaceId=None,originalId='o1',revision=3,placeId='gangmun',placeBasis='user_correction',visitStatus='unconfirmed',period=None)))
confirmed=state(revision=4,interpretation=interp,correction=correction,visit=visit)
add('explicit_visit',req('apply',record=corrected,originalId='o1',expectedRevision=3,event=dict(type='confirm_visit',placeId='gangmun',period=visit['period'],confirmedAt=visit['confirmedAt'])),ok(confirmed))
withdrawn=state(revision=5,interpretation=interp,correction=correction,visit=visit|{'status':'withdrawn'})
add('withdraw',req('apply',record=confirmed,originalId='o1',expectedRevision=4,event=dict(type='withdraw_visit')),ok(withdrawn))
add('old_projection',req('project',record=withdrawn,expectedRevision=4),err('stale_revision'))
def claim(visited,sources,place='gangmun',**kw):return dict(placeId=place,visited=visited,sources=sources,**kw)
def answer(name,records,c,expected):add(name,req('check_answer',records=records,claim=c),expected)
ref=dict(originalId='o1',revision=4)
answer('empty_insufficient',[],claim(False,[]),ok(dict(status='insufficient_evidence',visited=False,placeId='gangmun',sources=[],message='There is not enough evidence to confirm your visit.')))
answer('no_evidence_visit',[],claim(True,[]),err('unconfirmed_visit'))
answer('provider_prose_bypass',[],claim(False,[],text='I visited Gangmun'),err('invalid_json'))
answer('valid_visit',[confirmed],claim(True,[ref]),ok(dict(status='confirmed_visit',visited=True,placeId='gangmun',sources=[ref],message='You confirmed a visit to gangmun (2026-11-12).')))
answer('unknown_source',[confirmed],claim(True,[dict(originalId='o2',revision=4)]),err('unknown_source'))
answer('duplicate_source',[confirmed],claim(True,[ref,ref]),err('duplicate_source'))
answer('different_place',[confirmed],claim(True,[ref],place='sokcho'),err('place_mismatch'))
answer('withdrawn_visit',[withdrawn],claim(True,[ref|{'revision':5}]),err('unconfirmed_visit'))
answer('stale_answer',[withdrawn],claim(True,[ref]),err('stale_revision'))
answer('place_correction_is_not_visit',[corrected],claim(True,[ref|{'revision':3}]),err('unconfirmed_visit'))
answer('duplicate_record_ids',[confirmed,confirmed],claim(True,[ref]),err('duplicate_source'))
add('projection_nil_source',req('project',record=state(),expectedRevision=1),ok(dict(sourceSearchable=True,resolvedPlaceId=None,confirmedVisitPlaceId=None,originalId='o1',revision=1,placeId=None,placeBasis='unknown',visitStatus='unconfirmed',period=None)))
add('projection_withdrawn_source',req('project',record=withdrawn,expectedRevision=5),ok(dict(sourceSearchable=True,resolvedPlaceId='gangmun',confirmedVisitPlaceId=None,originalId='o1',revision=5,placeId='gangmun',placeBasis='user_correction',visitStatus='withdrawn',period=None)))
add('projection_verified_place',req('project',record=confirmed,expectedRevision=4),ok(dict(sourceSearchable=True,resolvedPlaceId='gangmun',confirmedVisitPlaceId='gangmun',originalId='o1',revision=4,placeId='gangmun',placeBasis='user_correction',visitStatus='confirmed_visit',period='2026-11-12')))
unlinked=state(revision=4,interpretation=interp,correction=correction|{'status':'withdrawn','withdrawnAt':'2026-11-13T02:00:00Z'})
add('withdraw_place',req('apply',record=corrected,originalId='o1',expectedRevision=3,event=dict(type='withdraw_place_correction',withdrawnAt='2026-11-13T02:00:00Z')),ok(unlinked))
add('projection_withdrawn_place',req('project',record=unlinked,expectedRevision=4),ok(dict(sourceSearchable=True,resolvedPlaceId=None,confirmedVisitPlaceId=None,originalId='o1',revision=4,placeId='gyeongpo',placeBasis='interpretation',visitStatus='unconfirmed',period=None)))
add('dependency_current',req('validate_dependencies',records=[confirmed],sources=[ref]),ok(dict(status='current',sources=[ref])))
add('dependency_stale',req('validate_dependencies',records=[withdrawn],sources=[ref]),err('stale_revision'))
add('dependency_deleted',req('validate_dependencies',records=[state(revision=2,deleted=True)],sources=[dict(originalId='o1',revision=2)]),err('deleted'))
add('delete_rejects_extra_fields',req('apply',record=state(),originalId='o1',expectedRevision=1,event=dict(type='delete',text='extra')),err('invalid_json'))
add('withdraw_rejects_extra_fields',req('apply',record=confirmed,originalId='o1',expectedRevision=4,event=dict(type='withdraw_visit',text='extra')),err('invalid_json'))
def sha(data):return hashlib.sha256(data).hexdigest()
def canonical(value):return json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':')).encode()
def manifest(kind,content):
 payload=sha(content['body'].encode())
 identity=dict(schemaVersion=1,kind=kind,originalSha256=content['originalSha256'],method=content['method'],methodVersion=content['methodVersion'],anchor=content['anchor'],payloadSha256=payload)
 return dict(contentDigest=sha(canonical(content)),payloadSha256=payload,evidenceId=sha(canonical(identity)))
body='합성 참고 글입니다.'
content=dict(purpose='reference',schemaVersion=1,contentRevision=1,originalSha256=sha(body.encode()),body=body,method='original_text',methodVersion='utf8-v1',anchor=dict(kind='text',startByte=0,endByte=len(body.encode())))
add('content-manifest-independent-sha256',req('content_manifest',sourceKind='note',content=content),ok(manifest('note',content)))
add('content-manifest-rejects-body-hash-mismatch',req('content_manifest',sourceKind='note',content=content|{'originalSha256':'0'*64}),err('invalid_field'))
original=dict(id='content-source',kind='note',capturedAt='2026-11-14')
empty=state(original=original)
stored=empty|dict(revision=2,content=content)
add('content-store-authentic-revision',req('apply',record=empty,originalId='content-source',expectedRevision=1,event=dict(type='store_content',content=content)),ok(stored))
add('content-delete-removes-body',req('apply',record=stored,originalId='content-source',expectedRevision=2,event=dict(type='delete')),ok(empty|dict(revision=3,deleted=True)))
text='합성 원문입니다.'
excerpt=dict(schemaVersion=1,purpose='reference',contentRevision=1,originalSha256=sha(text.encode()),body='합성',method='original_text_excerpt',methodVersion='utf8-v1',anchor=dict(kind='text',startByte=0,endByte=6))
add('core-selected-utf8-original-excerpt',req('text_content',sourceKind='web',contentRevision=1,purpose='reference',text=text,range=dict(startByte=0,endByte=6)),ok(dict(content=excerpt,manifest=manifest('web',excerpt),originalBytes=len(text.encode()),coveredBytes=6,truncated=True)))
# Independent calendar expectations: New York local midnight offsets are -05/-04.
# UTC millisecond literals are calculated from the standard UTC datetime library,
# never from Rust/Jiff or the host local timezone database.
from datetime import datetime, timezone
def utc_ms(iso): return int(datetime.fromisoformat(iso).replace(tzinfo=timezone.utc).timestamp()*1000)
def time_result(precision,local,zone,status,start=None,end=None,resolved=None,reason=None):
 return dict(local=local,zone=zone,precision=precision,resolution='reject',status=status,reason=reason,
  startUtcMs=start,endUtcMs=end,resolvedLocal=resolved,tzdbVersion='2026f',policyVersion='memoed-time@1/jiff0.2.44/tzdb0.1.10')
add('time-dst-day',req('time_range',precision='day',local='2026-03-08',zone='America/New_York'),ok(time_result('day','2026-03-08','America/New_York','resolved',utc_ms('2026-03-08T05:00:00'),utc_ms('2026-03-09T04:00:00'),'2026-03-08T00:00:00')))
add('time-unknown-zone-no-observed-fallback',req('time_range',precision='day',local='2026-11-14',zone=None),ok(time_result('day','2026-11-14',None,'unknown_timezone')))
add('time-fold-requires-choice',req('time_range',precision='minute',local='2026-11-01T01:30',zone='America/New_York'),ok(time_result('minute','2026-11-01T01:30','America/New_York','needs_resolution',reason='ambiguous_local_time')))
add('time-invalid-date',req('time_range',precision='day',local='2026-02-30',zone='Etc/UTC'),err('invalid_field'))
source=dict(schemaVersion=1,id='source-synthetic',ownerId='owner-synthetic',kind='note',origin='attested_own_import',isSample=True,status='active',uploadStatus='pending',rowRevision=7,contentRevision=1,sourceEpoch=3,
 original=dict(sha256=content['originalSha256'],bytes=len(content['body'].encode()),availability='local',handle='original-synthetic'),content=content,correction=None,sourceDeclaredAt=None,firstObservedAtMs=1794690000000,recordedAtMs=1794691000000)
projection=dict(sourceId=source['id'],rowRevision=7,contentRevision=1,sourceEpoch=3,lineageGroup='sha256:'+content['originalSha256'],indexable=True,searchKey='합성 참고 글입니다',purpose='reference',declaredStartUtcMs=None)
add('source-independent-lineage-and-search',req('source_validate',source=source),ok(projection))
add('source-hidden-not-indexed',req('source_validate',source=source|dict(status='hidden')),ok(projection|dict(indexable=False,searchKey='')))
add('source-tombstone-rejects-body',req('source_validate',source=source|dict(status='deleted')),err('invalid_field'))
card=dict(sourceId=source['id'],version=dict(rowRevision=7,contentRevision=1,sourceEpoch=3),lineageGroup='sha256:'+content['originalSha256'],purpose='reference',correctionRevision=None,sourceKind='note',sourceOrigin='attested_own_import',originalSha256=content['originalSha256'],originalAvailability='local',matchOrigin='original_text',originalAnchor=content['anchor'],matchRange=dict(startByte=7,endByte=13,startUtf16=3,endUtf16=5),originalTextRange=dict(startByte=7,endByte=13),excerpt=content['body'],excerptTruncated=False,visitStatus='unconfirmed',placeId=None,score=1)
add('source-search-reference-not-a-visit',req('source_search',spec=dict(ownerId=source['ownerId'],query='참고',sourceIds=[source['id']],timeFilter=None,limit=8,includeSamples=True),sources=[source],indexHits=[]),ok(dict(status='matches',cards=[card],unknownTimeCount=0,sourcesWithoutText=0,duplicateLineageCount=0,rejectedIndexHits=0,truncated=False)))
reference=dict(sourceId=source['id'],version=dict(rowRevision=7,contentRevision=1,sourceEpoch=3))
collection=dict(id='collection-synthetic',body='공유할 준비 메모',sources=[reference])
payload=dict(schemaVersion=1,policyVersion='memoed-transfer@1',ownerId=source['ownerId'],purpose='share',sources=[reference],collections=[collection],excerpts=[],originals=[])
payload_json=json.dumps(payload,ensure_ascii=False,separators=(',',':'))
add('source-share-C-only-excludes-q-S',req('source_transfer_preview',intent=dict(ownerId=source['ownerId'],purpose='share',selections=[dict(**reference,excerpt=None,includeOriginal=False)],collections=[collection]),sources=[source]),ok(dict(payload=payload,payloadJson=payload_json,payloadSha256=sha(payload_json.encode()),payloadBytes=len(payload_json.encode()),ready=True,requiresReview=True,reason=None,originalCopies=[])))
def inference_expected(s,c,judgment=None):
 record=state(original=dict(id=s['id'],kind=s['kind'],capturedAt='unknown'),revision=s['rowRevision'],content=c)
 if judgment is not None:record=judgment|dict(content=c)
 version=dict(sourceId=s['id'],contentRevision=s['contentRevision'],rowRevision=s['rowRevision'],contentDigest=manifest(s['kind'],c)['contentDigest'],tombstoneGeneration=0,accessEpoch=s['sourceEpoch'])
 if judgment is not None:version['judgmentRevision']=judgment['revision']
 return dict(records=[record],sources=[dict(originalId=s['id'],revision=record['revision'])],sourceVersions=[version],sourceTimes=[dict(sourceId=s['id'],declaredAt=None)])
add('source-inference-keeps-access-epoch-separate',req('source_inference_snapshot',ownerId=source['ownerId'],sources=[source]),ok(inference_expected(source,content)))
corrected_content=content|dict(body='사용자가 바로잡은 글',method='user_correction',methodVersion='user-text-v1',anchor=dict(kind='user_correction',correctionRevision=2,baseContentRevision=1,originalAnchor=content['anchor']))
corrected_source=source|dict(correction=dict(body=corrected_content['body'],revision=2,baseContentRevision=1,recordedAtMs=1794691000000))
judgment=state(original=dict(id=source['id'],kind='note',capturedAt='unknown'),revision=43,interpretation=interp)
add('source-inference-correction-and-judgment-counters',req('source_inference_snapshot',ownerId=source['ownerId'],sources=[corrected_source],judgments=[judgment]),ok(inference_expected(source,corrected_content,judgment)))
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--check',action='store_true',help='Compare all contracts without writing fixtures')
args=parser.parse_args()
target=ROOT/'fixtures/core/vectors.json'
if args.check:
 if json.loads(target.read_text())!=cases:raise SystemExit('Generated fixture contracts differ from checked-in corpus')
else:target.write_text(json.dumps(cases,ensure_ascii=False,indent=2)+'\n')
print(len(cases),'synthetic vectors')
