"""Real CLI/native transfer protocol with owned files and a LOCAL test sink.

No OS share service, Firebase sync, recipient delivery or encryption claim.
The real OS/SDK adapters must be verified separately on each supported host.
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import tempfile

import check_source_flow as bridge


class TransferProofStore(bridge.ProofStore):
    def __init__(self, root):
        super().__init__(root)
        self.main.execute('CREATE TABLE IF NOT EXISTS copies(handle TEXT PRIMARY KEY, key TEXT UNIQUE, body TEXT, filename TEXT)')
        self.readers = {}

    def persist(self, result):
        state = result['state']
        if 'preview' not in state:
            return super().persist(result)
        source_id = state['preview']['payload']['sources'][0]['sourceId']
        with self.main:
            self.main.execute('INSERT OR REPLACE INTO journals VALUES(?,?,?)',
                              (state['spec']['runId'], source_id, json.dumps(result, ensure_ascii=False)))
        self.protect()
        return result

    def authority(self, result):
        state = result['state']
        if 'preview' not in state:
            return super().authority(result)
        versions = []
        for reference in state['preview']['payload']['sources']:
            row = self.main.execute('SELECT body FROM sources WHERE id=?', (reference['sourceId'],)).fetchone()
            source = json.loads(row[0])
            versions.append(dict(sourceId=source['id'], version={key: source[key] for key in ('rowRevision', 'contentRevision', 'sourceEpoch')}))
        return dict(ownerId='owner-synthetic', scopeDigest=state['preview']['payloadSha256'], consentEpoch=1,
                    sourceVersions=versions, sync=False, share=True, cloudAi=False, revoked=False,
                    observedAtMs=20, serverSequence=0)

    def copy_record(self, handle):
        row = self.main.execute('SELECT body,filename FROM copies WHERE handle=?', (handle,)).fetchone()
        assert row, 'unknown owned handle'
        record = json.loads(row[0])
        path = self.root / row[1]
        assert path.parent == self.root
        return record, path

    @contextmanager
    def reader(self, handle):
        _, path = self.copy_record(handle)
        with path.open('rb') as stream:
            self.readers[handle] = self.readers.get(handle, 0) + 1
            try:
                yield stream
            finally:
                self.readers[handle] -= 1

    def execute(self, effect):
        kind = effect['kind']
        if kind == 'prepare_original_copy':
            assert effect['removeMetadata']
            data = (self.root / 'owned-original.blob').read_bytes()
            assert bridge.sha(data) == effect['originalSha256'] and len(data) == effect['originalBytes']
            # This fixture is original UTF-8 note text: preserve exact bytes;
            # no media metadata or filesystem path is embedded in the payload.
            data.decode('utf-8', errors='strict')
            key = effect['idempotencyKey']
            assert len(key) == 64 and all(c in '0123456789abcdef' for c in key)
            filename, handle = key + '.txt', 'owned-copy-' + key
            path = self.root / filename
            temporary = self.root / (key + '.tmp')
            with temporary.open('wb') as stream:
                os.chmod(temporary, 0o600)
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
            copy = dict(source=effect['source'], originalSha256=effect['originalSha256'], sha256=bridge.sha(path.read_bytes()),
                        bytes=path.stat().st_size, mime='text/plain', metadataPolicy='memoed-export@1', handle=handle)
            with self.main:
                self.main.execute('INSERT INTO copies VALUES(?,?,?,?)', (handle, key, json.dumps(copy), filename))
            self.protect()
            return dict(type='original_copy_prepared', effectId=effect['id'], copy=copy)
        if kind == 'query_original_copy':
            row = self.main.execute('SELECT body,filename FROM copies WHERE key=?', (effect['idempotencyKey'],)).fetchone()
            if not row:
                return dict(type='original_copy_absent', effectId=effect['id'])
            copy, path = json.loads(row[0]), self.root / row[1]
            assert bridge.sha(path.read_bytes()) == copy['sha256'] and path.stat().st_size == copy['bytes']
            return dict(type='original_copy_prepared', effectId=effect['targetEffectId'], copy=copy)
        if kind == 'cancel_operation':
            # The local copy has already finished in this proof; cancellation
            # acknowledges the attempt, without pretending the file is absent.
            return dict(type='cancellation_finished', effectId=effect['id'])
        if kind == 'dispatch_transfer':
            assert effect['purpose'] == 'share', 'no Firebase sync in this local sink'
            raw = effect['payloadJson'].encode()
            assert bridge.sha(raw) == effect['payloadSha256']
            for attachment in effect['attachments']:
                stored, path = self.copy_record(attachment['handle'])
                assert stored == attachment and bridge.sha(path.read_bytes()) == attachment['sha256']
            sink = self.root / 'local-test-sink.json'
            sink.write_bytes(raw)
            self.protect()
            assert bridge.sha(sink.read_bytes()) == effect['payloadSha256']
            return dict(type='handoff_accepted', effectId=effect['id'], payloadSha256=effect['payloadSha256'], receiptId='LOCAL-test-sink-not-OS')
        if kind in ('cleanup_prepared_copies', 'inspect_prepared_copies'):
            assert effect['handles'] == [copy['handle'] for copy in effect['copies']]
            if kind == 'cleanup_prepared_copies':
                assert effect['requireNoActiveReaders']
                active = [handle for handle in effect['handles'] if self.readers.get(handle, 0)]
                if active:
                    return dict(type='copy_cleanup_deferred', effectId=effect['id'], activeHandles=active)
                for expected in effect['copies']:
                    stored, path = self.copy_record(expected['handle'])
                    assert stored == expected
                    if path.exists():
                        assert bridge.sha(path.read_bytes()) == expected['sha256']
                        path.unlink()
                return dict(type='copies_cleaned', effectId=effect['id'], removedHandles=effect['handles'])
            remaining = []
            for expected in effect['copies']:
                stored, path = self.copy_record(expected['handle'])
                assert stored == expected
                if path.exists():
                    assert bridge.sha(path.read_bytes()) == expected['sha256']
                    remaining.append(expected['handle'])
            return dict(type='copy_cleanup_observed', effectId=effect['id'], remainingHandles=remaining)
        return super().execute(effect)


def change(store, result, operation, event=None):
    fields = dict(state=result['state'], expectedRevision=result['state']['revision'], nowMs=20,
                  clockDomain='proof-clock', authority=store.authority(result))
    if event is not None:
        fields['event'] = event
    return store.persist(bridge.core(operation, **fields))


def prepare(store, result):
    result = change(store, result, 'source_transfer_prepare_effect')
    assert result['effect'], result['view']
    return result


def run():
    with tempfile.TemporaryDirectory(prefix='memoed-transfer-proof-') as temporary:
        root = Path(temporary)
        store = TransferProofStore(root)
        result = bridge.begin(store, 'source-before-transfer', dict(type='ingest', source=bridge.FIXTURE['source']))
        for _ in bridge.FIXTURE['expectedStages']:
            result = bridge.step(store, result)
        source, version = result['state']['source'], result['state']['version']
        reference = dict(sourceId=source['id'], version=version)
        intent = dict(ownerId=source['ownerId'], purpose='share', selections=[dict(**reference, excerpt=None, includeOriginal=True)],
                      collections=[dict(id='selected-collection', body='실제 로컬 파일 검토', sources=[reference])])
        result = store.persist(bridge.core('source_transfer_begin', spec=dict(runId='transfer-proof', clockDomain='proof-clock',
            startedAtMs=10, stopAtMs=1000, consentEpoch=1, intent=intent, sources=[source], reviewedSha256=None)))
        result = prepare(store, result)
        store.execute(result['effect'])  # Actual copy is made; drop its ACK and restart.
        assert len(list(root.glob('*.txt'))) == 1
        store.close()
        store = TransferProofStore(root)
        result = json.loads(store.main.execute('SELECT body FROM journals WHERE id=?', ('transfer-proof',)).fetchone()[0])
        result = change(store, result, 'source_transfer_restore')
        assert result['state']['pending']['kind'] == 'query_original_copy'
        result = prepare(store, result)
        result = change(store, result, 'source_transfer_advance', store.execute(result['effect']))
        assert result['view']['phase'] == 'awaiting_review' and not result['view']['reviewed']
        assert len(list(root.glob('*.txt'))) == 1, 'recovery must not produce a second copy'
        digest = result['state']['preview']['payloadSha256']
        assert bridge.sha(result['state']['preview']['payloadJson'].encode()) == digest
        result = change(store, result, 'source_transfer_advance', dict(type='reviewed', payloadSha256=digest))
        result = prepare(store, result)
        result = change(store, result, 'source_transfer_advance', store.execute(result['effect']))
        assert result['view']['phase'] == 'handed_off' and not result['view']['delivered']
        assert result['view']['cleanupRequired']
        handle = result['state']['preparedCopies'][0]['handle']
        with store.reader(handle) as stream:
            assert bridge.sha(stream.read()) == source['original']['sha256']
            result = change(store, result, 'source_transfer_advance', dict(type='cleanup_requested'))
            result = prepare(store, result)
            result = change(store, result, 'source_transfer_advance', store.execute(result['effect']))
            assert result['view']['cleanupRequired'] and result['state']['pending'] is None
        result = change(store, result, 'source_transfer_advance', dict(type='cleanup_requested'))
        result = prepare(store, result)
        store.execute(result['effect'])  # Delete succeeds; drop ACK and restart.
        assert not list(root.glob('*.txt'))
        store.close()
        store = TransferProofStore(root)
        result = json.loads(store.main.execute('SELECT body FROM journals WHERE id=?', ('transfer-proof',)).fetchone()[0])
        result = change(store, result, 'source_transfer_restore')
        assert result['state']['pending']['kind'] == 'inspect_prepared_copies'
        result = prepare(store, result)
        result = change(store, result, 'source_transfer_advance', store.execute(result['effect']))
        assert not result['view']['cleanupRequired'] and result['view']['phase'] == 'handed_off'
        result = store.persist(bridge.core('source_transfer_begin', spec=dict(runId='cancel-copy-proof', clockDomain='proof-clock',
            startedAtMs=10, stopAtMs=1000, consentEpoch=1, intent=intent, sources=[source], reviewedSha256=None)))
        result = prepare(store, result)
        store.execute(result['effect'])  # A real second owned copy exists; its ACK is lost.
        assert len(list(root.glob('*.txt'))) == 1
        result = change(store, result, 'source_transfer_advance', dict(type='cancel'))
        result = prepare(store, result)
        result = change(store, result, 'source_transfer_advance', store.execute(result['effect']))
        result = prepare(store, result)
        assert result['effect']['kind'] == 'query_original_copy'
        result = change(store, result, 'source_transfer_advance', dict(type='effect_failed', effectId=result['effect']['id'], error='unavailable'))
        assert result['view']['cleanupRequired'] and result['state']['pending'] is None
        store.close()
        store = TransferProofStore(root)
        result = json.loads(store.main.execute('SELECT body FROM journals WHERE id=?', ('cancel-copy-proof',)).fetchone()[0])
        result = change(store, result, 'source_transfer_restore')
        result = prepare(store, result)
        assert result['effect']['kind'] == 'query_original_copy'
        result = change(store, result, 'source_transfer_advance', store.execute(result['effect']))
        result = prepare(store, result)
        assert result['effect']['kind'] == 'cleanup_prepared_copies'
        result = change(store, result, 'source_transfer_advance', store.execute(result['effect']))
        assert not result['view']['cleanupRequired'] and not list(root.glob('*.txt'))
        assert not result['state']['dispatched'] and not any(c['effect']['kind'] == 'dispatch_transfer' for c in result['state']['outbox'])
        store.close()
    assert not root.exists()
    print(f'{bridge.calls} identical actual {bridge.proof_surfaces} decisions; real file copy+SHA, copy ACK-loss/receipt recovery, final review, LOCAL sink, real held reader/deferred cleanup, cleanup ACK-loss/inspection, cancelled orphan copy + failed query/reopen/read-only recovery/cleanup PASS. No actual OS/Firebase/delivery certification.')


if __name__ == '__main__':
    bridge.run_and_close(run, bridge.close_owned_wasm)
