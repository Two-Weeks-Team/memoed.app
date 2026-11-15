"""Seeded contract campaigns against actual native and WASM core consumers; no model calls."""
import argparse
import base64
import copy
import ctypes
from datetime import datetime,timezone
import gzip
import hashlib
import json
import itertools
import math
from pathlib import Path
import platform
import random
import statistics
import struct
import subprocess
import sys
import time
from owned_wasm import close_process

ROOT=Path(__file__).resolve().parents[2]
GENERATOR_VERSION=2
SCHEMA=1
LIMIT=4*1024*1024

def encode(value):return json.dumps(value,ensure_ascii=False,separators=(',',':')).encode()
def envelope(operation,**fields):return dict(schemaVersion=1,operation=operation,**fields)
def ok(result):return dict(schemaVersion=1,ok=True,result=result)
def err(code):return dict(schemaVersion=1,ok=False,error=dict(code=code))
def wav(samples):
    data=struct.pack('<'+'h'*len(samples),*samples)
    return b'RIFF'+struct.pack('<I',36+len(data))+b'WAVEfmt '+struct.pack('<IHHIIHH',16,1,1,16000,32000,2,16)+b'data'+struct.pack('<I',len(data))+data

def campaigns(seed):
    """Independent literal/model expectations; never call production code to derive an oracle."""
    rng=random.Random(seed)
    def case(family,request,expected):return dict(seed=seed,family=family,request=encode(request) if isinstance(request,dict) else request,expected=expected)
    def audio(name,samples,reason,active):
        report=dict(status='signal_present' if reason is None else 'rerecord',reason=reason,sampleCount=len(samples),durationMs=len(samples)*1000//16000,clippedSamples=sum(abs(x)>=32760 for x in samples),activeDurationMs=active*1000//16000,speech='not_evaluated')
        return case('audio/'+name,envelope('audio_gate',wav=list(wav(samples))),ok(report))
    # Balanced +/- samples have an analytic AC RMS equal to the amplitude; no copied gate formula.
    n=320*rng.randint(5,20);amp=rng.randint(101,12000)
    yield audio('balanced_signal',[amp,-amp]*(n//2),None,n)
    yield audio('zero',[0]*n,'zero_pcm',0)
    yield audio('constant_dc',[rng.randint(101,30000)]*n,'dc_signal',0)
    yield audio('below_rms_threshold',[99,-99]*(n//2),'low_signal',0)
    yield audio('at_rms_threshold',[100,-100]*(n//2),None,n)
    yield audio('below_active_duration',[amp,-amp]*799+[amp],'low_signal',1599)
    yield audio('at_active_duration',[amp,-amp]*800,None,1600)
    yield audio('dc_dominance',[1100,900]*(n//2),'dc_signal',n)
    clipped=[amp,-amp]*800
    for i in range(16):clipped[i]=32760 if i%2==0 else -32760
    yield audio('clipping_at_one_percent',clipped,'clipping',1600)
    clipped[15]=-amp
    yield audio('clipping_below_one_percent',clipped,None,1600)
    for samples,expected,name in [(480000,None,'at_30_seconds'),(480001,'duration_exceeded','above_30_seconds')]:
        request=envelope('audio_gate',wav=list(wav([0]*samples)))
        result=ok(dict(status='rerecord',reason='zero_pcm',sampleCount=samples,durationMs=30000,clippedSamples=0,activeDurationMs=0,speech='not_evaluated')) if expected is None else err(expected)
        yield case('audio/'+name,request,result)
    base=wav([amp,-amp]*800)
    # Every malformed case violates one known container/format contract, with exact error identity.
    for name,offset,value,code in [('riff_signature',0,b'FAIL','invalid_wav'),('wave_signature',8,b'FAIL','invalid_wav'),('riff_length',4,struct.pack('<I',1),'invalid_wav'),('fmt_length',16,struct.pack('<I',0xffffffff),'invalid_wav'),('data_length',40,struct.pack('<I',0xffffffff),'invalid_wav'),('stereo',22,struct.pack('<H',2),'unsupported_audio'),('rate',24,struct.pack('<I',8000),'unsupported_audio'),('bit_depth',34,struct.pack('<H',8),'unsupported_audio'),('byte_rate',28,struct.pack('<I',32001),'invalid_wav'),('alignment',32,struct.pack('<H',4),'invalid_wav')]:
        b=bytearray(base);b[offset:offset+len(value)]=value
        yield case('wav/'+name,envelope('audio_gate',wav=list(b)),err(code))
    junk=bytes(rng.randrange(256) for _ in range(2*rng.randint(1,25)+1))
    padded=bytearray(base+b'JUNK'+struct.pack('<I',len(junk))+junk+b'\0');padded[4:8]=struct.pack('<I',len(padded)-8)
    expected=ok(dict(status='signal_present',reason=None,sampleCount=1600,durationMs=100,clippedSamples=0,activeDurationMs=100,speech='not_evaluated'))
    yield case('wav/odd_padding_valid',envelope('audio_gate',wav=list(padded)),expected)
    padded.pop();padded[4:8]=struct.pack('<I',len(padded)-8)
    yield case('wav/missing_padding',envelope('audio_gate',wav=list(padded)),err('invalid_wav'))
    duplicate=bytearray(base+base[36:]);duplicate[4:8]=struct.pack('<I',len(duplicate)-8)
    yield case('wav/duplicate_data',envelope('audio_gate',wav=list(duplicate)),err('invalid_wav'))
    for length in [rng.randrange(0,12),rng.randrange(12,44),len(base)-1]:
        yield case('wav/truncated_'+str(length),envelope('audio_gate',wav=list(base[:length])),err('invalid_wav'))
    big=bytearray(base+b'JUNK'+struct.pack('<I',1024*1024)+bytes(1024*1024));big[4:8]=struct.pack('<I',len(big)-8)
    yield case('wav/container_cap',envelope('audio_gate',wav=list(big)),err('input_too_large'))
    yield case('json/invalid_utf8',b'\xff'+rng.randbytes(rng.randrange(0,80)),err('invalid_utf8'))
    yield case('json/unknown_operation',envelope('op_'+str(seed)),err('invalid_json'))
    yield case('json/unsupported_schema',envelope('audio_gate',wav=[])|{'schemaVersion':rng.randint(2,100000)},err('unsupported_schema'))
    yield case('json/duplicate_field',b'{"schemaVersion":1,"schemaVersion":2,"operation":"audio_gate","wav":[]}',err('invalid_json'))
    yield case('json/depth',b'['*rng.randint(129,200)+b']'*200,err('invalid_json'))
    yield case('json/size',b' '*(LIMIT+1),err('input_too_large'))
    oid='seed-'+str(seed)+'-'+str(rng.getrandbits(48));place='place-'+str(rng.getrandbits(48));other='other-'+str(seed)
    stamp=f'2026-11-13T00:{seed%60:02}:00Z'
    original=dict(id=oid,kind=rng.choice(['audio','photo','video','note','web','capture','event']),capturedAt=stamp)
    state=dict(original=original,revision=1,deleted=False,interpretation=None,correction=None,visit=None)
    yield case('domain/create',envelope('create',original=original),ok(copy.deepcopy(state)))
    def transition(name,event,next_state):
        return case('domain/'+name,envelope('apply',record=copy.deepcopy(state),originalId=oid,expectedRevision=state['revision'],event=event),ok(next_state))
    interpretation=dict(placeId=place,sdk='synthetic-sdk-'+str(seed),model='synthetic-model-'+str(seed),observedAt=stamp)
    next_state=copy.deepcopy(state)|dict(revision=2,interpretation=interpretation)
    yield transition('interpret',dict(type='interpret',**interpretation),next_state);state=next_state
    ref=lambda rev:dict(originalId=oid,revision=rev)
    claim=lambda visited,refs,p=place:dict(placeId=p,visited=visited,sources=refs)
    yield case('answer/interpretation_not_visit',envelope('check_answer',records=[state],claim=claim(True,[ref(2)])),err('unconfirmed_visit'))
    correction=dict(status='active',withdrawnAt=None,placeId=other,correctedAt=stamp)
    next_state=copy.deepcopy(state)|dict(revision=3,correction=correction)
    yield transition('correct',dict(type='correct_place',placeId=other,correctedAt=stamp),next_state);state=next_state
    yield case('domain/late_interpretation',envelope('apply',record=state,originalId=oid,expectedRevision=2,event=dict(type='interpret',**interpretation)),err('stale_revision'))
    yield case('domain/wrong_original',envelope('apply',record=state,originalId=oid+'-wrong',expectedRevision=3,event=dict(type='delete')),err('original_mismatch'))
    yield case('projection/corrected',envelope('project',record=state,expectedRevision=3),ok(dict(sourceSearchable=True,resolvedPlaceId=other,confirmedVisitPlaceId=None,originalId=oid,revision=3,placeId=other,placeBasis='user_correction',visitStatus='unconfirmed',period=None)))
    day=f'{rng.randint(2000,2099)}-11-{rng.randint(1,28):02}'
    yield case('domain/wrong_visit_place',envelope('apply',record=state,originalId=oid,expectedRevision=3,event=dict(type='confirm_visit',placeId=place,period=day,confirmedAt=stamp)),err('place_mismatch'))
    for bad_date in ['2026-02-29','1900-02-29','0000-01-01','2026-04-31','tomorrow']:
        yield case('domain/invalid_date_'+bad_date,envelope('apply',record=state,originalId=oid,expectedRevision=3,event=dict(type='confirm_visit',placeId=other,period=bad_date,confirmedAt=stamp)),err('invalid_field'))
    visit=dict(placeId=other,period=day,confirmedAt=stamp,status='confirmed')
    next_state=copy.deepcopy(state)|dict(revision=4,visit=visit)
    yield transition('confirm',dict(type='confirm_visit',placeId=other,period=day,confirmedAt=stamp),next_state);state=next_state
    valid_claim=claim(True,[ref(4)],other)
    answer=dict(status='confirmed_visit',visited=True,placeId=other,sources=[ref(4)],message=f'You confirmed a visit to {other} ({day}).')
    yield case('answer/confirmed',envelope('check_answer',records=[state],claim=valid_claim),ok(answer))
    yield case('answer/duplicate',envelope('check_answer',records=[state],claim=claim(True,[ref(4),ref(4)],other)),err('duplicate_source'))
    yield case('answer/unknown',envelope('check_answer',records=[state],claim=claim(True,[dict(originalId=oid+'-unknown',revision=4)],other)),err('unknown_source'))
    yield case('answer/cross_place',envelope('check_answer',records=[state],claim=claim(True,[ref(4)],place)),err('place_mismatch'))
    yield case('answer/prose',envelope('check_answer',records=[state],claim=valid_claim|{'text':'I visited somewhere'}),err('invalid_json'))
    insufficient=dict(status='insufficient_evidence',visited=False,placeId=other,sources=[],message='There is not enough evidence to confirm your visit.')
    yield case('answer/empty_insufficient',envelope('check_answer',records=[],claim=claim(False,[],other)),ok(insufficient))
    yield case('answer/no_positive_evidence',envelope('check_answer',records=[],claim=claim(True,[],other)),err('unconfirmed_visit'))
    confirmed=copy.deepcopy(state)
    next_state=copy.deepcopy(state);next_state['revision']=5;next_state['visit']['status']='withdrawn'
    yield transition('withdraw_visit',dict(type='withdraw_visit'),next_state);state=next_state
    yield case('answer/withdrawn',envelope('check_answer',records=[state],claim=claim(True,[ref(5)],other)),err('unconfirmed_visit'))
    yield case('projection/stale',envelope('project',record=state,expectedRevision=4),err('stale_revision'))
    yield case('dependency/stale',envelope('validate_dependencies',records=[state],sources=[ref(4)]),err('stale_revision'))
    yield case('dependency/current',envelope('validate_dependencies',records=[state],sources=[ref(5)]),ok(dict(status='current',sources=[ref(5)])))
    next_state=copy.deepcopy(state);next_state['revision']=6;next_state['correction']['status']='withdrawn';next_state['correction']['withdrawnAt']=stamp
    yield transition('withdraw_place',dict(type='withdraw_place_correction',withdrawnAt=stamp),next_state);state=next_state
    yield case('projection/withdrawn_place',envelope('project',record=state,expectedRevision=6),ok(dict(sourceSearchable=True,resolvedPlaceId=None,confirmedVisitPlaceId=None,originalId=oid,revision=6,placeId=place,placeBasis='interpretation',visitStatus='withdrawn',period=None)))
    next_state=copy.deepcopy(state)|dict(revision=7,deleted=True,interpretation=None,correction=None,visit=None)
    next_state.pop('content',None)
    yield transition('delete',dict(type='delete'),next_state);state=next_state
    for name,request in [('apply',envelope('apply',record=state,originalId=oid,expectedRevision=7,event=dict(type='interpret',**interpretation))),('project',envelope('project',record=state,expectedRevision=7)),('dependency',envelope('validate_dependencies',records=[state],sources=[ref(7)]))]:
        yield case('deleted/'+name,request,err('deleted'))
    exhausted=copy.deepcopy(confirmed)|dict(revision=9007199254740991)
    yield case('domain/revision_exhausted',envelope('apply',record=exhausted,originalId=oid,expectedRevision=9007199254740991,event=dict(type='delete')),err('revision_exhausted'))
    yield case('domain/invalid_revision',envelope('project',record=copy.deepcopy(confirmed)|dict(revision=9007199254740992),expectedRevision=4),err('invalid_state'))
    for count in [128,129]:
        records=[dict(original=dict(id=f'{oid}-{i}',kind='note',capturedAt=stamp),revision=1,deleted=False,interpretation=None,correction=None,visit=None) for i in range(count)]
        yield case('bounds/records_'+str(count),envelope('check_answer',records=records,claim=claim(False,[],other)),ok(insufficient) if count==128 else err('invalid_field'))

def state_campaign(seed):
    """100 seeded event-order choices checked against the written transition contract."""
    rng=random.Random(seed^0x5a17c0de)
    oid=f'fsm-{seed}';places=[f'fsm-place-{seed}-{i}' for i in range(3)]
    stamp=f'2026-11-13T01:{seed%60:02}:00Z'
    state=dict(original=dict(id=oid,kind='note',capturedAt=stamp),revision=1,deleted=False,interpretation=None,correction=None,visit=None)
    def emit(label,request,expected):return dict(seed=seed,family='state_machine/'+label,request=encode(request),expected=expected)
    yield emit('create',envelope('create',original=state['original']),ok(copy.deepcopy(state)))
    def effective(record):
        correction=record['correction']
        if correction and correction['status']=='active':return correction['placeId'],'user_correction'
        if record['interpretation']:return record['interpretation']['placeId'],'interpretation'
        return None,'unknown'
    def reference_error(record,refs):
        seen=set()
        for ref in refs:
            if ref['originalId'] in seen:return 'duplicate_source'
            seen.add(ref['originalId'])
            if ref['originalId']!=oid:return 'unknown_source'
            if record['deleted']:return 'deleted'
            if ref['revision']!=record['revision']:return 'stale_revision'
        return None
    for step in range(100):
        action=rng.choice(['interpret','correct_place','withdraw_place','confirm_visit','withdraw_visit','stale','wrong_original','project','answer','dependencies','invalid_date'])
        if step==rng.randrange(80,100):action='delete'
        before=copy.deepcopy(state);revision=state['revision'];candidate,basis=effective(state)
        if action=='project':
            expected_rev=rng.choice([revision,max(1,revision-1)])
            request=envelope('project',record=before,expectedRevision=expected_rev)
            error='deleted' if state['deleted'] else 'stale_revision' if expected_rev!=revision else None
            if error:expected=err(error)
            else:
                visit=state['visit'];confirmed=bool(visit and visit['status']=='confirmed')
                resolved=state['correction']['placeId'] if state['correction'] and state['correction']['status']=='active' else None
                if confirmed:resolved=candidate
                expected=ok(dict(sourceSearchable=True,resolvedPlaceId=resolved,confirmedVisitPlaceId=candidate if confirmed else None,originalId=oid,revision=revision,placeId=candidate,placeBasis=basis,visitStatus='confirmed_visit' if confirmed else 'withdrawn' if visit else 'unconfirmed',period=visit['period'] if confirmed else None))
            yield emit('project',request,expected);continue
        if action in ['answer','dependencies']:
            kind=rng.choice(['empty','current','stale','duplicate','unknown'])
            ref=dict(originalId=oid,revision=revision)
            refs=[] if kind=='empty' else [ref,ref] if kind=='duplicate' else [dict(originalId=oid+'-absent',revision=revision)] if kind=='unknown' else [ref|{'revision':max(0,revision-1)}] if kind=='stale' else [ref]
            if action=='dependencies':
                error='invalid_field' if not refs else reference_error(state,refs)
                yield emit('dependencies_'+kind,envelope('validate_dependencies',records=[before],sources=refs),err(error) if error else ok(dict(status='current',sources=refs)));continue
            place=rng.choice(places);visited=rng.choice([True,False]);error=reference_error(state,refs)
            if not error and refs and candidate!=place:error='place_mismatch'
            if not error and visited and (not refs or not state['visit'] or state['visit']['status']!='confirmed'):error='unconfirmed_visit'
            if error:expected=err(error)
            else:
                message=f"You confirmed a visit to {place} ({state['visit']['period']})." if visited else 'There is not enough evidence to confirm your visit.'
                expected=ok(dict(status='confirmed_visit' if visited else 'insufficient_evidence',visited=visited,placeId=place,sources=refs,message=message))
            yield emit('answer_'+kind,envelope('check_answer',records=[before],claim=dict(placeId=place,visited=visited,sources=refs)),expected);continue
        event={};error=None;expected_rev=revision;target=oid;next_state=copy.deepcopy(state)
        if action in ['interpret','stale']:
            event=dict(type='interpret',placeId=rng.choice(places+[None]),sdk='synthetic-fsm-sdk',model=f'synthetic-{seed}-{step}',observedAt=stamp)
            if action=='stale':expected_rev=max(0,revision-1)
            else:
                next_state['interpretation']={k:v for k,v in event.items() if k!='type'}
                if effective(next_state)[0]!=candidate and next_state['visit']:next_state['visit']['status']='withdrawn'
        elif action=='correct_place':
            event=dict(type='correct_place',placeId=rng.choice(places+[None]),correctedAt=stamp)
            next_state['correction']=dict(status='active',withdrawnAt=None,placeId=event['placeId'],correctedAt=stamp)
            if next_state['visit']:next_state['visit']['status']='withdrawn'
        elif action=='withdraw_place':
            event=dict(type='withdraw_place_correction',withdrawnAt=stamp)
            if not state['correction'] or state['correction']['status']!='active':error='invalid_state'
            else:
                next_state['correction']['status']='withdrawn';next_state['correction']['withdrawnAt']=stamp
                if next_state['visit']:next_state['visit']['status']='withdrawn'
        elif action in ['confirm_visit','invalid_date']:
            place=(candidate if candidate is not None else rng.choice(places)) if action=='invalid_date' else rng.choice(places)
            day='2026-02-29' if action=='invalid_date' else f'2024-02-{rng.randint(1,29):02}'
            event=dict(type='confirm_visit',placeId=place,period=day,confirmedAt=stamp)
            if candidate!=place:error='place_mismatch'
            elif action=='invalid_date':error='invalid_field'
            else:next_state['visit']=dict(placeId=place,period=day,confirmedAt=stamp,status='confirmed')
        elif action=='withdraw_visit':
            event=dict(type='withdraw_visit')
            if next_state['visit']:next_state['visit']['status']='withdrawn'
        elif action in ['delete','wrong_original']:
            event=dict(type='delete');next_state['deleted']=True
            next_state.update(interpretation=None,correction=None,visit=None)
            next_state.pop('content',None)
            if action=='wrong_original':target=oid+'-wrong'
        if target!=oid:error='original_mismatch'
        elif state['deleted']:error='deleted'
        elif expected_rev!=revision:error='stale_revision'
        request=envelope('apply',record=before,originalId=target,expectedRevision=expected_rev,event=event)
        if error:expected=err(error)
        else:
            next_state['revision']=revision+1;expected=ok(copy.deepcopy(next_state));state=next_state
        yield emit(action,request,expected)

class NativeResult(ctypes.Structure):_fields_=[('status',ctypes.c_uint32),('len',ctypes.c_size_t)]
class Native:
    def __init__(self,path):
        self.library=ctypes.CDLL(str(Path(path).resolve()));self.call=self.library.memoed_process_v1
        self.call.argtypes=[ctypes.c_void_p,ctypes.c_size_t,ctypes.c_void_p,ctypes.c_size_t];self.call.restype=NativeResult
    def run(self,payload):
        if len(payload)>LIMIT:
            # The JSON core size check is reached by CLI/WASM; native rejects at its transport boundary.
            status=self.call(None,len(payload),None,0).status
            start=time.perf_counter_ns()
            result=subprocess.run([str(ROOT/'target/debug'/('memoed-cli.exe' if sys.platform=='win32' else 'memoed-cli'))],input=payload,stdout=subprocess.PIPE,check=True,timeout=10)
            return dict(response=json.loads(result.stdout),elapsedNs=None,coreCliElapsedNs=time.perf_counter_ns()-start,inputImmutable=True,transportStatus=status,consumer='native_transport_rejection_and_actual_core_cli')
        input_buffer=ctypes.create_string_buffer(payload)
        start=time.perf_counter_ns();size=self.call(input_buffer,len(payload),None,0)
        if size.status!=3:raise RuntimeError('native sizing status '+str(size.status))
        output=ctypes.create_string_buffer(size.len);result=self.call(input_buffer,len(payload),output,size.len)
        if result.status!=0:raise RuntimeError('native status '+str(result.status))
        return dict(response=json.loads(output.raw[:result.len]),elapsedNs=time.perf_counter_ns()-start,inputImmutable=input_buffer.raw[:-1]==payload)
class Wasm:
    def __init__(self,path):
        self.process=subprocess.Popen(['node',str(ROOT/'scripts/core/stress_wasm.cjs'),str(Path(path).resolve())],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,bufsize=1)
    def run(self,payload):
        self.process.stdin.write(json.dumps(dict(requestBase64=base64.b64encode(payload).decode()))+'\n');self.process.stdin.flush()
        line=self.process.stdout.readline()
        if not line:raise RuntimeError('WASM consumer ended')
        value=json.loads(line)
        if 'error' in value:raise RuntimeError(value['error'])
        return value
    def close(self):
        process,self.process=self.process,None
        if process is not None:close_process(process,5)

def digest(path):return hashlib.sha256(Path(path).read_bytes()).hexdigest()
def percentile(values,p):return sorted(values)[max(0,math.ceil(len(values)*p)-1)] if values else None

def run_campaigns(native_path,wasm_path,output,seeds=100,stop_on_failure=False):
    output=Path(output);output.mkdir(parents=True,exist_ok=True)
    if (output/'cases.jsonl.gz').exists():raise FileExistsError('Refuse to overwrite prior evidence')
    native=Native(native_path);wasm=Wasm(wasm_path)
    summary=dict(generatorVersion=GENERATOR_VERSION,seeds=seeds,startedAt=datetime.now(timezone.utc).isoformat(),sourceHead=subprocess.check_output(['git','rev-parse','HEAD'],cwd=ROOT,text=True).strip(),cargoLockSha256=digest(ROOT/'Cargo.lock'),generatorSha256=digest(__file__),nativeSha256=digest(native_path),wasmGlueSha256=digest(wasm_path),host=dict(system=platform.system(),machine=platform.machine(),python=platform.python_version()),cases=0,failedCases=0,seedResults=[],families={},expectedOutcomes={})
    unique=set();latencies={'native':[],'wasm':[]}
    body_error=cleanup_error=None
    try:
        with gzip.open(output/'cases.jsonl.gz','wt',encoding='utf8',compresslevel=6) as trace:
            for seed in range(seeds):
                failures=0;count=0
                for index,case in enumerate(itertools.chain(campaigns(seed),state_campaign(seed))):
                    payload=case.pop('request');case['index']=index;case['requestSha256']=hashlib.sha256(payload).hexdigest();case['requestBase64']=base64.b64encode(payload).decode()
                    unique.add(case['requestSha256'])
                    for consumer,implementation in [('native',native),('wasm',wasm)]:
                        try:case[consumer]=implementation.run(payload)
                        except Exception as error:case[consumer]=dict(response=None,elapsedNs=None,inputImmutable=False,error=dict(type=type(error).__name__,message=str(error)))
                    valid_transport=len(payload)<=LIMIT or case['native'].get('transportStatus')==2
                    passed=valid_transport and all(case[c]['response']==case['expected'] and case[c]['inputImmutable'] for c in ['native','wasm'])
                    case['pass']=passed;trace.write(json.dumps(case,ensure_ascii=False,separators=(',',':'))+'\n')
                    count+=1;summary['cases']+=1;summary['failedCases']+=not passed;failures+=not passed
                    family=summary['families'].setdefault(case['family'],dict(cases=0,failed=0));family['cases']+=1;family['failed']+=not passed
                    outcome='ok' if case['expected']['ok'] else 'error/'+case['expected']['error']['code']
                    summary['expectedOutcomes'][outcome]=summary['expectedOutcomes'].get(outcome,0)+1
                    for consumer in latencies:
                        elapsed=case[consumer]['elapsedNs']
                        if elapsed is not None:latencies[consumer].append(elapsed)
                    if stop_on_failure and not passed:break
                summary['seedResults'].append(dict(seed=seed,cases=count,failed=failures))
                if stop_on_failure and failures:break
    except BaseException as error:body_error=error
    finally:
        try:wasm.close()
        except BaseException as error:cleanup_error=error
    if body_error is not None:summary['bodyError']=dict(type=type(body_error).__name__,message=str(body_error))
    if cleanup_error is not None:summary['cleanupError']=dict(type=type(cleanup_error).__name__,message=str(cleanup_error))
    summary['uniqueInputs']=len(unique);summary['completedSeeds']=len(summary['seedResults']);summary['status']='PASS' if summary['failedCases']==0 and summary['completedSeeds']==seeds and body_error is None and cleanup_error is None else 'FAIL';summary['finishedAt']=datetime.now(timezone.utc).isoformat()
    summary['timingNs']={key:dict(n=len(values),median=statistics.median(values),p95=percentile(values,.95),max=max(values)) for key,values in latencies.items() if values}
    summary['traceSha256']=digest(output/'cases.jsonl.gz');summary['scope']='deterministic synthetic campaigns, not an IID production failure-rate or inference-quality estimate'
    (output/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps({k:summary[k] for k in ['status','completedSeeds','cases','uniqueInputs','failedCases']},ensure_ascii=False),flush=True)
    if body_error is not None:
        if cleanup_error is not None:raise BaseExceptionGroup('campaign and teardown failed',[body_error,cleanup_error])
        raise body_error
    return summary

def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--seeds',type=int,default=100);parser.add_argument('--output',type=Path,required=True);parser.add_argument('--stop-on-failure',action='store_true');parser.add_argument('--native',type=Path);parser.add_argument('--wasm',type=Path,default=ROOT/'adapters/web/pkg/memoed_wasm.js')
    args=parser.parse_args();name='memoed_native.dll' if sys.platform=='win32' else 'libmemoed_native.dylib' if sys.platform=='darwin' else 'libmemoed_native.so'
    if args.seeds<1:parser.error('seeds must be positive')
    summary=run_campaigns(args.native or ROOT/'target/debug'/name,args.wasm,args.output,args.seeds,args.stop_on_failure)
    raise SystemExit(summary['status']!='PASS')
if __name__=='__main__':main()
