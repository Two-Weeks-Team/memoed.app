"""Generate current Core SDK effects for account-free official port guard tests.

Besides the text-goal `plan@1` effects (`<platform>.json`, `<platform>-measure.json`)
this writes the A1 capture effects `<platform>-{asr,ocr,memo}.json` (ko and en
locales, real synthetic media digests) and `<platform>-receipts.json`: receipt
goldens (inference-contract.md, receipt) that the Web, Apple and Android receipt
builders must reproduce. Synthetic data only; no account, network or model.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import time
ROOT = Path(__file__).resolve().parents[2]
CASES = json.loads((ROOT / 'fixtures/product/dev/inference-cases.json').read_text())['cases']
ROUTE_ORIGINS = {'only_on_device': 'core_local_only', 'only_in_cloud': 'core_cloud_only',
                 'prefer_on_device': 'sdk_hybrid', 'prefer_in_cloud': 'sdk_hybrid'}
MEASUREMENT_FIELDS = ['method', 'payloadSha256', 'mediaSha256', 'sdkVersion', 'modelId', 'modelConfigDigest', 'totalTokens',
                      'startedAtMs', 'finishedAtMs', 'completeEnvelope', 'responseSha256']
OBSERVATION_FIELDS = ['sdkVersion', 'modelId', 'returnedModelId', 'startedAtMs', 'finishedAtMs', 'usage', 'traceId', 'rawSha256',
                      'outputTokenUpperBound']


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    """serde_json bytes of a `Value`: sorted keys, compact, raw UTF-8."""
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()


def media_bytes(handle_id):
    """The synthetic bytes every port test's media resolver returns."""
    return ('memoed-synthetic-media:' + handle_id).encode()


class ReceiptError(Exception):
    def __init__(self, code):
        super().__init__(code); self.code = code


RECEIPT_EVENTS = {'measure_input': ('input_measured', 'input_measurement_failed'), 'invoke_sdk': ('sdk_returned', 'sdk_failed')}


def receipt(effect, event, owner_id, requested_mode):
    """Reference receipt (adapters/web/firebase-port.mjs `inferenceReceipt`)."""
    r, kind = effect.get('request') or {}, effect.get('kind')
    selected = r.get('mode')
    if (event.get('type') not in RECEIPT_EVENTS.get(kind, ()) or event.get('effectId') != effect.get('id')
            or r.get('effectId') != effect.get('id') or effect.get('mode') != selected or selected not in ROUTE_ORIGINS):
        raise ReceiptError('receipt_event_mismatch')
    if (not owner_id or requested_mode not in ROUTE_ORIGINS
            or (requested_mode != selected and not (requested_mode.startswith('prefer_') and selected.startswith('only_')))):
        raise ReceiptError('receipt_binding_invalid')
    base = {key: r[key] for key in ('runId', 'effectId', 'stepIndex', 'reservationId', 'leaseGeneration', 'scopeDigest', 'epoch',
                                     'sourceVersions', 'surface', 'sdkVersion', 'transportId', 'task')}
    base.update(kind=kind, mode=selected, modelProfileId=r['modelProfile']['id'], modelConfigDigest=r['modelProfile']['configDigest'],
                payloadSha256=r['payload']['sha256'], schemaId=r.get('schemaId'), locale=r.get('locale'),
                sourceRevision=r.get('sourceRevision'), baseRevisions=r.get('baseRevisions', []), requestedMode=requested_mode,
                selectedMode=selected, routeOrigin=ROUTE_ORIGINS[selected],
                mediaSha256=sha(canonical(r['media'])) if r.get('media') else None,
                requestIdempotencyKey=sha(canonical({'ownerId': owner_id, 'runId': r['runId'], 'effectId': r['effectId'], 'kind': kind,
                                                     'stepIndex': r['stepIndex'], 'leaseGeneration': r['leaseGeneration'],
                                                     'reservationId': r['reservationId'], 'payloadSha256': r['payload']['sha256']})))
    if kind == 'measure_input':
        base.update(measurements=[{k: m.get(k) for k in MEASUREMENT_FIELDS} for m in event.get('measurements', [])], error=event.get('error'))
        return base
    hybrid = base['routeOrigin'] == 'sdk_hybrid'
    if event['type'] == 'sdk_failed':
        counted = 0 if event.get('noDispatchVerified') is True else None
        base.update(provenance='unknown', observedLocal=counted, observedCloud=counted, verifiedUnused=None, finishReason=None,
                    error=event['error'], observation=None, fallbackObserved=None if hybrid and counted is None else False)
        return base
    raw_sha256 = sha(event.get('rawOutput', '').encode())
    given = (event.get('observation') or {}).get('rawSha256')
    if given is not None and given != raw_sha256: raise ReceiptError('receipt_raw_hash_mismatch')
    provenance, origin = event.get('provenance'), base['routeOrigin']
    if origin == 'core_local_only':
        if event.get('observedCloud', 0) > 0 or provenance == 'in_cloud': raise ReceiptError('privacy_violation')
        fallback = False
    elif origin == 'core_cloud_only':
        if event.get('observedLocal', 0) > 0 or provenance == 'on_device': raise ReceiptError('receipt_route_violation')
        fallback = False
    else:
        fallback = None if provenance == 'unknown' else provenance != ('on_device' if selected == 'prefer_on_device' else 'in_cloud')
    observation = {k: (event.get('observation') or {}).get(k) for k in OBSERVATION_FIELDS}
    observation['rawSha256'] = raw_sha256
    base.update(provenance=provenance, observedLocal=event.get('observedLocal'), observedCloud=event.get('observedCloud'),
                verifiedUnused=event.get('verifiedUnused'), finishReason=event.get('finishReason'), error=None, observation=observation,
                fallbackObserved=fallback)
    return base


def entry(effect, event, owner_id, requested_mode):
    """A golden: the expected receipt, or the refusal code every builder must raise."""
    golden = {'effect': effect, 'event': event, 'binding': {'ownerId': owner_id, 'requestedMode': requested_mode}}
    try: golden['receipt'] = receipt(effect, event, owner_id, requested_mode)
    except ReceiptError as error: golden['error'] = error.code
    return golden


def route_goldens(core, fixture):
    """Every Core route (Web surface; the builder is surface-agnostic): LocalOnly,
    OfficialHybrid with fallbackObserved true/false/null, PREFER narrowed to an
    ONLY route, and the refusals privacy_violation, receipt_route_violation,
    receipt_binding_invalid and receipt_raw_hash_mismatch."""
    owner = fixture['spec']['ownerId']; plan = '{"type":"plan","steps":[]}'
    def flight(mode, cloud_ai=True, local_ready=True, bound_mode=None):
        bound_mode = bound_mode or mode
        request = json.loads(json.dumps(fixture)); request['spec']['locale'] = 'ko'; request['spec']['scope']['cloudAi'] = cloud_ai
        c = request['configuration']; c['mode'] = mode; c['localAllowed'] = mode != 'only_in_cloud'
        c['host'].update(localApi=True, localReady=local_ready, userActivation=True, noCloudGuardVerified=True)
        c['modelProfile'].update(localModel='chrome-managed', thinkingLevel=None)
        c['bounds'] = [dict(c['bounds'][0], mode=bound_mode, maximum=2 if bound_mode == 'prefer_in_cloud' else 1,
                            cloudMaximum=(2 if bound_mode == 'prefer_in_cloud' else 1) if cloud_ai else 0)]
        authority = dict(ownerId=owner, scopeDigest=request['spec']['scope']['digest'], epoch=1, sourceRevision=1, cloudAi=cloud_ai, sync=False,
                         share=False, deleted=False, observedAtMs=1200, leaseGeneration=1, serverSequence=1, sourceVersions=[])
        result = core(request)
        def advance(event):
            state = result_box[0]['state']
            result_box[0] = core(dict(schemaVersion=1, operation='runtime_advance', state=state, expectedRevision=state['revision'],
                                      nowMs=1200, authority=authority, event=event))
            return result_box[0]['effect']
        result_box = [result]
        measure = advance(dict(type='authority_refreshed', effectId=result['effect']['id']))
        q = measure['request']; measurements = []
        for cloud in (False, True):
            if (cloud and q['mode'] == 'only_on_device') or (not cloud and q['mode'] == 'only_in_cloud'): continue
            measurements.append(dict(method='firebase_cloud_count_tokens' if cloud else 'chrome_prompt_measure_context',
                payloadSha256=q['payload']['sha256'], mediaSha256=None, sdkVersion=q['sdkVersion'],
                modelId=q['modelProfile']['cloudModel' if cloud else 'localModel'], modelConfigDigest=q['modelProfile']['configDigest'],
                totalTokens=12, startedAtMs=1200, finishedAtMs=1200, completeEnvelope=True, responseSha256='d' * 64))
        measured = dict(type='input_measured', effectId=measure['id'], measurements=measurements)
        reserve = advance(measured)
        invoke = advance(dict(type='reservation_committed', effectId=reserve['id'], receiptId='route-golden'))
        if invoke['kind'] != 'invoke_sdk': raise RuntimeError('Missing route invoke for ' + mode)
        return measure, measured, invoke
    def returned(invoke, provenance, **change):
        q = invoke['request']; local = provenance == 'on_device'
        event = dict(type='sdk_returned', effectId=invoke['id'], request=q, provenance=provenance, observedLocal=int(local),
                     observedCloud=int(provenance == 'in_cloud'), verifiedUnused=0, finishReason='stop', rawOutput=plan,
                     observation=dict(sdkVersion=q['sdkVersion'], modelId=q['modelProfile']['localModel' if local else 'cloudModel'],
                                      returnedModelId=None, startedAtMs=q['dispatchedAtMs'], finishedAtMs=1200, usage=None, traceId='trace-route',
                                      rawSha256=None, outputTokenUpperBound=dict(method='chrome_prompt_measure_output_upper', rawSha256=sha(plan.encode()),
                                          payloadSha256=q['payload']['sha256'], modelConfigDigest=q['modelProfile']['configDigest'], totalTokens=8,
                                          startedAtMs=1200, finishedAtMs=1200, responseSha256='e' * 64) if local else None))
        event.update(change); return event
    goldens = []
    measure, measured, invoke = flight('only_on_device', cloud_ai=False)
    goldens += [entry(measure, measured, owner, 'only_on_device'), entry(invoke, returned(invoke, 'on_device'), owner, 'only_on_device'),
                entry(invoke, returned(invoke, 'on_device', observedCloud=1), owner, 'only_on_device'),
                entry(invoke, returned(invoke, 'in_cloud'), owner, 'only_on_device')]
    measure, measured, invoke = flight('prefer_on_device')
    goldens += [entry(measure, measured, owner, 'prefer_on_device')] + [entry(invoke, returned(invoke, p), owner, 'prefer_on_device')
                                                                       for p in ('on_device', 'in_cloud', 'unknown')]
    goldens.append(entry(invoke, dict(type='sdk_failed', effectId=invoke['id'], error='network', noDispatchVerified=False), owner, 'prefer_on_device'))
    _, _, invoke = flight('prefer_in_cloud')
    goldens += [entry(invoke, returned(invoke, p), owner, 'prefer_in_cloud') for p in ('in_cloud', 'on_device')]
    measure, measured, invoke = flight('prefer_in_cloud', cloud_ai=False, bound_mode='only_on_device')
    goldens += [entry(measure, measured, owner, 'prefer_in_cloud'), entry(invoke, returned(invoke, 'on_device'), owner, 'prefer_in_cloud')]
    measure, measured, invoke = flight('prefer_on_device', local_ready=False)
    goldens += [entry(measure, measured, owner, 'prefer_on_device'), entry(invoke, returned(invoke, 'in_cloud'), owner, 'prefer_on_device'),
                entry(invoke, returned(invoke, 'on_device'), owner, 'prefer_on_device'),
                entry(invoke, returned(invoke, 'in_cloud'), owner, 'only_on_device'),
                entry(invoke, returned(invoke, 'in_cloud', observation=dict(returned(invoke, 'in_cloud')['observation'], rawSha256='0' * 64)),
                      owner, 'prefer_on_device')]
    expected = {(g['effect']['request']['mode'], g['binding']['requestedMode'], g.get('error') or (g['receipt'].get('routeOrigin'), g['receipt'].get('fallbackObserved', 'measure')))
                for g in goldens}
    for needed in [('only_on_device', 'only_on_device', ('core_local_only', False)), ('prefer_on_device', 'prefer_on_device', ('sdk_hybrid', True)),
                   ('prefer_on_device', 'prefer_on_device', ('sdk_hybrid', False)), ('prefer_on_device', 'prefer_on_device', ('sdk_hybrid', None)),
                   ('only_on_device', 'prefer_in_cloud', ('core_local_only', False)), ('only_in_cloud', 'prefer_on_device', ('core_cloud_only', False)),
                   ('only_on_device', 'only_on_device', 'privacy_violation'), ('only_in_cloud', 'prefer_on_device', 'receipt_route_violation'),
                   ('only_in_cloud', 'only_on_device', 'receipt_binding_invalid'), ('only_in_cloud', 'prefer_on_device', 'receipt_raw_hash_mismatch')]:
        if needed not in expected: raise RuntimeError(f'Missing route golden {needed}')
    return goldens


def rehashed(effect, change):
    """An effect whose payload content is changed and re-hashed, so only the A1
    identity check (not the payload hash) can refuse it."""
    effect = json.loads(json.dumps(effect)); content = effect['request']['payload']['content']
    change(content); effect['request']['payload']['sha256'] = sha(canonical(content))
    return effect


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--core-cli', type=Path, default=ROOT / 'target/debug/memoed-cli')
    args = parser.parse_args(); args.output.mkdir(parents=True, exist_ok=True)
    fixture = json.loads((ROOT / 'fixtures/core/runtime-begin.json').read_text())
    executable = args.core_cli.resolve()
    def core(request):
        result = json.loads(subprocess.check_output([str(executable)], input=json.dumps(request).encode(), timeout=10))
        if not result['ok']: raise RuntimeError(result['error']['code'])
        return result['result']
    def write(name, value):
        (args.output / name).write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    for platform, surface, version in [('macos', 'firebase_apple', '13.2.0'), ('android', 'firebase_android', '18.2.0+ondevice16.0.0-beta08')]:
        goldens = []
        def golden(effect, event, owner_id=fixture['spec']['ownerId']):
            goldens.append(entry(effect, event, owner_id, 'only_in_cloud'))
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
                golden(result['effect'], event)
                golden(result['effect'], dict(type='input_measurement_failed', effectId=result['effect']['id'], error='network'))
            if event_type=='reservation_committed':event['receiptId']='synthetic-port-guard'
            result=core(dict(schemaVersion=1,operation='runtime_advance',state=result['state'],expectedRevision=result['state']['revision'],nowMs=now,authority=authority,event=event))
        if result['effect']['kind']!='invoke_sdk':raise RuntimeError('Missing actual Core SDK effect')
        (args.output / (platform+'.json')).write_text(json.dumps(result['effect'],ensure_ascii=False,indent=2)+'\n')
        for verified in (True, False):
            golden(result['effect'], dict(type='sdk_failed', effectId=result['effect']['id'], error='network', noDispatchVerified=verified))
        # A1 capture effects: asr@1 and memo-draft@2 in ko, ocr@1 in en.
        for case_id, names in [('capture-asr-memo-ko-success', ['asr', 'memo']), ('capture-ocr-memo-en-success', ['ocr'])]:
            for name, effect in capture_effects(core, now, platform, surface, version, case_id, golden):
                if name in names: write(f'{platform}-{name}.json', effect)
                if name == 'asr':
                    write(f'{platform}-asr-content-schema-id.json', rehashed(effect, lambda c: c.update(schemaId='ocr@1')))
                    write(f'{platform}-asr-output-type.json',
                          rehashed(effect, lambda c: c['schema']['properties']['type'].update(enum=['vision'])))
        write(f'{platform}-receipts.json', goldens + route_goldens(core, fixture))
    for label, ready in [('prefer', True), ('cloud-subset', False)]:
        for name, effect in android_hybrid_effects(core, fixture, ready).items():
            write(f'android-hybrid-{label}{name}.json', effect)
    # Exercise the actual Core transition, not just an initially unready configuration.
    android_hybrid_effects(core, fixture, True, lose_ready=True)
    print('Actual Rust effects and receipt goldens prepared for Apple/Android SDK guard tests; no account/network')


def android_hybrid_effects(core, fixture, ready, lose_ready=False):
    """Real Core A2 effects; the model/readiness and measurements are synthetic."""
    request = json.loads(json.dumps(fixture))
    now = int(time.time() * 1000)
    spec = request['spec']
    spec.update(nowMs=now, deadlineMs=now + 3600000, stopAtMs=now + 3600000,
                inputText='Find the synthetic saved lighthouse reference.')
    spec['lease']['expiresAtMs'] = now + 3600000
    c = request['configuration']
    c['host'].update(platform='android', surface='firebase_android', sdkVersion='18.2.0+ondevice16.0.0-beta08',
                     localApi=True, localReady=ready, noCloudGuardVerified=ready)
    c.update(mode='prefer_on_device', localAllowed=True, transportId='android-text-hybrid-v1')
    c['modelProfile'].update(id='android-text-hybrid-v1', localModel='nano-v4-synthetic',
                             thinkingLevel=None, modalities=['text'])
    c['bounds'] = [dict(mode='prefer_on_device', maximum=2, cloudMaximum=1,
                        evidenceId='synthetic-android-hybrid', configDigest=c['modelProfile']['configDigest'])]
    result = core(request)
    out, unavailable_id = {}, None
    for _ in range(8):
        state = result['state']
        scope = state['spec']['scope']
        authority = dict(ownerId=spec['ownerId'], scopeDigest=scope['digest'], epoch=scope['epoch'],
                         sourceRevision=scope['sourceRevision'], cloudAi=True, sync=False, share=False, deleted=False,
                         observedAtMs=now, leaseGeneration=spec['lease']['generation'], serverSequence=scope['serverSequence'],
                         sourceVersions=scope['sourceVersions'])
        if not result.get('effect'):
            result = core(dict(schemaVersion=1, operation='runtime_prepare_effect', state=state,
                               expectedRevision=state['revision'], nowMs=now, authority=authority))
            continue
        e = result['effect']
        if e['kind'] == 'invoke_sdk':
            if lose_ready:
                assert unavailable_id and e['request']['mode'] == 'only_in_cloud' and state['ledger']['limit'] == 2
            out[''] = e
            return out
        if e['kind'] == 'refresh_authority':
            event = dict(type='authority_refreshed', effectId=e['id'])
        elif e['kind'] == 'measure_input':
            out['-measure'] = e
            r = e['request']
            modes = ['only_in_cloud'] if r['mode'] == 'only_in_cloud' else ['only_on_device', 'only_in_cloud']
            event = dict(type='input_measured', effectId=e['id'], measurements=[dict(
                method='firebase_cloud_count_tokens' if mode == 'only_in_cloud' else 'ml_kit_android_typed_plan_count_tokens_v1',
                payloadSha256=r['payload']['sha256'], mediaSha256=None, sdkVersion=r['sdkVersion'],
                modelId=r['modelProfile']['cloudModel' if mode == 'only_in_cloud' else 'localModel'],
                modelConfigDigest=r['modelProfile']['configDigest'], totalTokens=1, startedAtMs=now, finishedAtMs=now,
                completeEnvelope=True, responseSha256='a' * 64) for mode in modes])
            if lose_ready and unavailable_id is None:
                assert r['mode'] == 'prefer_on_device'
                unavailable_id = e['id']
                event = dict(type='input_measurement_failed', effectId=e['id'], error='unsupported', localUnavailable=True)
            elif unavailable_id:
                assert r['mode'] == 'only_in_cloud' and e['id'] != unavailable_id
        elif e['kind'] == 'reserve_attempts':
            if unavailable_id:
                assert e['attempts'] == 1 and e['cloudAttempts'] == 1
            event = dict(type='reservation_committed', effectId=e['id'], receiptId='synthetic-android-hybrid')
        else:
            raise RuntimeError('Unexpected Android hybrid effect ' + str(e))
        result = core(dict(schemaVersion=1, operation='runtime_advance', state=state,
                           expectedRevision=state['revision'], nowMs=now, authority=authority, event=event))
    raise RuntimeError('Android hybrid did not produce a measured SDK effect')


def capture_effects(core, now, platform, surface, version, case_id, golden):
    """Drive one A1 capture case through the actual Core with synthetic events."""
    case = next(c for c in CASES if c['id'] == case_id)
    ids = case['sourceIds']; steps = iter(case['steps'])
    audio, frames = case.get('audio', True) is not False, case.get('frames') is True
    spec = {'runId': 'run-port-' + case_id, 'ownerId': 'owner-synthetic', 'kind': 'capture', 'locale': case['locale'],
            'lease': {'generation': 1, 'expiresAtMs': now + 3600000},
            'scope': {'digest': 'scope-port-fixtures', 'epoch': 2, 'sourceRevision': 7, 'cloudAi': True, 'sync': False, 'share': False,
                      'serverSequence': 5,
                      'sourceVersions': [{'sourceId': i, 'contentRevision': 1, 'rowRevision': 1, 'contentDigest': 'digest-' + i,
                                          'tombstoneGeneration': 0} for i in ids],
                      'sources': [{'originalId': i, 'revision': 1} for i in ids]},
            'nowMs': now, 'deadlineMs': now + 3600000, 'stopAtMs': now + 3600000, 'inputRef': 'context-first-voice',
            'records': [{'original': {'id': i, 'kind': 'audio' if i == 'first-voice' else 'note', 'capturedAt': '2026-11-14T00:00:00Z'},
                         'revision': 1, 'deleted': False, 'interpretation': None, 'correction': None, 'visit': None} for i in ids],
            'media': {'contextRef': 'context-first-voice', 'clockDomain': 'synthetic-monotonic', 'acquisitionStartMs': 0, 'acquisitionEndMs': 9000,
                      'audioSegments': [{'id': 'first-voice-seg-1', 'sha256': sha(media_bytes('first-voice-seg-1')), 'mimeType': 'audio/wav',
                                         'startMs': 0, 'endMs': 3000, 'serializedBytes': 96000}] if audio else [],
                      'frames': [{'id': 'first-voice-frame-1', 'sha256': sha(media_bytes('first-voice-frame-1')), 'mimeType': 'image/png',
                                  'acquiredStartMs': 100, 'acquiredEndMs': 110, 'serializedBytes': 2048}] if frames else []},
            'memoTargets': [{'targetRef': 'memo-first-note', 'baseRevision': 3}]}
    configuration = {'host': {'platform': platform, 'surface': surface, 'sdkVersion': version, 'localApi': False, 'localReady': False,
                              'secureContext': True, 'userActivation': False, 'noCloudGuardVerified': False, 'cloudApi': True,
                              'appCheckReady': True},
                     'mode': 'only_in_cloud', 'localAllowed': False, 'transportId': 'web-fetch-single',
                     'modelProfile': {'id': 'synthetic-a1-profile', 'cloudModel': 'gemini-3.5-flash-lite', 'localModel': None,
                                      'configDigest': 'synthetic-a1-v1', 'evidenceId': 'synthetic-a1-contract', 'inputTokenLimit': 8192,
                                      'outputTokenLimit': 1024, 'modalities': ['text', 'audio', 'image'], 'features': [],
                                      'languages': ['ko', 'en']},
                     'bounds': [{'mode': 'only_in_cloud', 'maximum': 1, 'cloudMaximum': 1, 'evidenceId': 'synthetic-a1-dispatch',
                                 'configDigest': 'synthetic-a1-v1'}]}
    names = {'capture_asr': 'asr', 'vision': 'ocr', 'memo': 'memo'}
    result = core({'schemaVersion': 1, 'operation': 'runtime_begin', 'spec': spec, 'configuration': configuration})
    for _ in range(32):
        e = result['effect']
        if not e or e['kind'] == 'commit_artifact': break
        state = result['state']; scope = state['spec']['scope']
        if e['kind'] == 'refresh_authority':
            event = {'type': 'authority_refreshed', 'effectId': e['id']}
        elif e['kind'] == 'measure_input':
            r = e['request']
            event = {'type': 'input_measured', 'effectId': e['id'], 'measurements': [{
                'method': 'firebase_cloud_count_tokens', 'payloadSha256': r['payload']['sha256'], 'mediaSha256': sha(canonical(r['media'])) if r.get('media') else None,
                'sdkVersion': version, 'modelId': 'gemini-3.5-flash-lite', 'modelConfigDigest': 'synthetic-a1-v1', 'totalTokens': 64,
                'startedAtMs': now, 'finishedAtMs': now, 'completeEnvelope': True, 'responseSha256': 'c' * 64}]}
            measured = (e, event)
        elif e['kind'] == 'reserve_attempts':
            event = {'type': 'reservation_committed', 'effectId': e['id'], 'receiptId': 'synthetic-port-' + e['id']}
        elif e['kind'] == 'invoke_sdk':
            step = next(steps)
            if step['task'] != e['task']: raise RuntimeError('Unexpected Core task ' + e['task'])
            golden(*measured, 'owner-synthetic')
            event = {'type': 'sdk_returned', 'effectId': e['id'], 'request': e['request'], 'provenance': 'in_cloud', 'observedLocal': 0,
                     'observedCloud': 1, 'verifiedUnused': 0, 'finishReason': 'stop',
                     'rawOutput': json.dumps(step['output'], ensure_ascii=False),
                     'observation': {'sdkVersion': version, 'modelId': 'gemini-3.5-flash-lite', 'returnedModelId': 'gemini-3.5-flash-lite-001',
                                     'startedAtMs': e['request']['dispatchedAtMs'], 'finishedAtMs': now, 'usage': None,
                                     'traceId': 'trace-' + e['id'], 'rawSha256': None}}
            golden(e, event, 'owner-synthetic')
            yield names[e['task']], e
        else:
            raise RuntimeError('Unexpected Core effect ' + e['kind'])
        authority = {'ownerId': 'owner-synthetic', 'scopeDigest': scope['digest'], 'epoch': 2, 'sourceRevision': 7, 'cloudAi': True,
                     'sync': False, 'share': False, 'deleted': False, 'observedAtMs': now, 'leaseGeneration': 1, 'serverSequence': 5,
                     'sourceVersions': scope['sourceVersions'], 'memoTargets': [{'targetRef': 'memo-first-note', 'revision': 3}]}
        result = core({'schemaVersion': 1, 'operation': 'runtime_advance', 'state': state, 'expectedRevision': state['revision'],
                       'nowMs': now, 'authority': authority, 'event': event})
    else:
        raise RuntimeError('Capture case did not settle')


if __name__=='__main__':main()
