"""Actual CLI/native Source consumer + isolated SQLite/FTS/file I/O.

Synthetic local Store proof, not a production encrypted Store, OS notification,
Firebase server-authority or five-platform acceptance claim. No credentials.
"""
import ctypes
import atexit
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from owned_wasm import close_process, run_and_close

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = json.loads((ROOT / 'fixtures/core/source-flow.json').read_text())
LIB = 'memoed_native.dll' if sys.platform == 'win32' else 'libmemoed_native.dylib' if sys.platform == 'darwin' else 'libmemoed_native.so'
CLI = ROOT / 'target/debug' / ('memoed-cli.exe' if sys.platform == 'win32' else 'memoed-cli')


class NativeResult(ctypes.Structure):
    _fields_ = [('status', ctypes.c_uint32), ('length', ctypes.c_size_t)]


native = ctypes.CDLL(str(ROOT / 'target/debug' / LIB)).memoed_process_v1
native.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t]
native.restype = NativeResult
calls = 0
wasm_process = None
proof_surfaces = 'CLI/native'


def close_owned_wasm():
    global wasm_process
    process, wasm_process = wasm_process, None
    atexit.unregister(close_owned_wasm)
    if process is not None:
        close_process(process)


if '--wasm' in sys.argv:
    import wasm_manifest
    identity = wasm_manifest.validate_build(ROOT)
    assert hashlib.sha256((ROOT / 'adapters/web/pkg/memoed_wasm_bg.wasm').read_bytes()).hexdigest() == identity['assets']['memoed_wasm_bg.wasm']
    assert subprocess.check_output(['node', '--version'], text=True).strip() == 'v26.13.1'
    program = "const r=require('node:readline').createInterface({input:process.stdin});const w=require('./adapters/web/pkg/memoed_wasm.js');r.on('line',s=>process.stdout.write(Buffer.from(w.process_bytes(new TextEncoder().encode(s))).toString('utf8')+'\\n'));"
    wasm_process = subprocess.Popen(['node', '-e', program], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8')
    proof_surfaces += '/WASM'

    atexit.register(close_owned_wasm)


def core(operation, **fields):
    global calls
    payload = json.dumps(dict(schemaVersion=1, operation=operation, **fields), ensure_ascii=False).encode()
    data = ctypes.create_string_buffer(payload)
    size = native(data, len(payload), None, 0)
    assert size.status == 3 and 0 < size.length <= 4 * 1024 * 1024
    output = ctypes.create_string_buffer(size.length)
    result = native(data, len(payload), output, size.length)
    assert result.status == 0
    actual = json.loads(output.raw[:result.length])
    cli = json.loads(subprocess.run([str(CLI)], input=payload, capture_output=True, check=True).stdout)
    assert actual == cli, operation
    if wasm_process is not None:
        wasm_process.stdin.write(payload.decode('utf-8') + '\n')
        wasm_process.stdin.flush()
        wasm = json.loads(wasm_process.stdout.readline())
        assert wasm == actual, ('WASM', operation)
    assert actual['ok'], actual
    calls += 1
    return actual['result']


def sha(data):
    return hashlib.sha256(data).hexdigest()


class ProofStore:
    def __init__(self, root):
        self.root = root
        root.chmod(0o700)
        self.main = sqlite3.connect(root / 'main.sqlite')
        self.cache = sqlite3.connect(root / 'cache.sqlite')
        for db in (self.main, self.cache):
            db.execute('PRAGMA journal_mode=WAL')
            db.execute('PRAGMA secure_delete=ON')
        self.main.executescript('''CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, body TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS journals(id TEXT PRIMARY KEY, source_id TEXT, body TEXT NOT NULL);''')
        self.cache.execute('CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(source_id UNINDEXED, body)')
        self.protect()

    def protect(self):
        for path in self.root.iterdir():
            if path.is_file():
                path.chmod(0o600)

    def authority(self, result):
        state = result['state']
        row = self.main.execute('SELECT body FROM sources WHERE id=?', (state['source']['id'],)).fetchone()
        source = json.loads(row[0]) if row else None
        return dict(ownerId=state['spec']['ownerId'], sourceId=state['source']['id'],
                    rowRevision=source['rowRevision'] if source else 0,
                    contentRevision=source['contentRevision'] if source else 0,
                    sourceEpoch=source['sourceEpoch'] if source else state['version']['sourceEpoch'],
                    deleted=source is not None and source['status'] in ('deleted', 'access_revoked'), observedAtMs=20)

    def persist(self, result):
        s = result['state']
        with self.main:
            self.main.execute('INSERT OR REPLACE INTO journals VALUES(?,?,?)',
                              (s['spec']['runId'], s['source']['id'], json.dumps(result, ensure_ascii=False)))
        self.protect()
        return result

    def execute(self, effect):
        kind, key = effect['kind'], effect['idempotencyKey']
        if kind == 'query_receipt':
            row = self.main.execute('SELECT body FROM receipts WHERE id=?', (effect['targetKey'],)).fetchone()
            return dict(type='receipt_found', effectId=effect['id'], receipt=json.loads(row[0])) if row else dict(type='receipt_absent', effectId=effect['id'])
        existing = self.main.execute('SELECT body FROM receipts WHERE id=?', (key,)).fetchone()
        if existing:
            return dict(type='receipt', effectId=effect['id'], receipt=json.loads(existing[0]))
        if kind == 'stage_original':
            original = effect['original']
            data = FIXTURE['originalText'].encode()
            assert sha(data) == original['sha256'] and len(data) == original['bytes']
            temporary = self.root / 'owned-original.tmp'
            with temporary.open('wb') as stream:
                os.chmod(temporary, 0o600)
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, self.root / 'owned-original.blob')
            assert sha((self.root / 'owned-original.blob').read_bytes()) == original['sha256']
            receipt = dict(kind='original_staged', sha256=original['sha256'], bytes=original['bytes'], handle=original['handle'], receiptId='original-receipt')
        elif kind == 'commit_source':
            source, outbox = effect['sourceJson'], effect['outboxJson']
            assert json.loads(source) == effect['source'] and sha(source.encode()) == effect['sourceSha256']
            assert json.loads(outbox) == effect['outbox'] and sha(outbox.encode()) == effect['outboxSha256']
            sid = effect['source']['id']
            with self.main:
                row = self.main.execute('SELECT body FROM sources WHERE id=?', (sid,)).fetchone()
                before = json.loads(row[0]) if row else None
                version = {key: before[key] for key in ('rowRevision', 'contentRevision', 'sourceEpoch')} if before else None
                assert version == effect['baseVersion'], 'canonical TX CAS conflict'
                assert before is None or before['status'] not in ('deleted', 'access_revoked'), 'resurrection'
                self.main.execute('INSERT OR REPLACE INTO sources VALUES(?,?)', (sid, source))
                self.main.execute('INSERT INTO outbox VALUES(?,?)', (key, outbox))
                receipt = dict(kind='source_committed', sourceSha256=effect['sourceSha256'], outboxSha256=effect['outboxSha256'], version=effect['outbox']['version'], receiptId='commit-receipt')
                self.main.execute('INSERT INTO receipts VALUES(?,?)', (key, json.dumps(receipt)))
            self.protect()
            return dict(type='receipt', effectId=effect['id'], receipt=receipt)
        elif kind == 'apply_index':
            sid, projection = effect['sourceId'], effect['projection']
            assert json.loads(effect['projectionJson']) == projection
            assert sha(effect['projectionJson'].encode()) == effect['projectionSha256']
            row = self.main.execute('SELECT body FROM sources WHERE id=?', (sid,)).fetchone()
            source = json.loads(row[0])
            assert all(source[field] == effect['version'][field] for field in ('rowRevision', 'contentRevision', 'sourceEpoch'))
            # ProofStore is single-threaded; production must serialize this main
            # version check through cache commit with deletion/revocation writes.
            with self.cache:
                self.cache.execute('DELETE FROM search WHERE source_id=?', (sid,))
                if projection['indexable']:
                    self.cache.execute('INSERT INTO search VALUES(?,?)', (sid, projection['searchKey']))
            if effect['removeOriginal']:
                assert effect['purgeScopes'] == FIXTURE['purgeScopes']
                (self.root / 'owned-original.blob').unlink(missing_ok=True)
                with self.main:
                    self.main.execute('DELETE FROM journals WHERE source_id=?', (sid,))
                    self.main.execute('DELETE FROM outbox')
                    self.main.execute('DELETE FROM receipts')
                # This controlled proof creates no Evidence, Artifact, external
                # notification or temporary export. No OS cleanup is claimed.
                assert not list(self.root.glob('*.tmp'))
            receipt = dict(kind='index_applied', projectionSha256=effect['projectionSha256'], version=effect['version'], receiptId='index-receipt', purgedScopes=effect['purgeScopes'])
        else:
            raise AssertionError(kind)
        with self.main:
            self.main.execute('INSERT OR REPLACE INTO receipts VALUES(?,?)', (key, json.dumps(receipt)))
        self.protect()
        return dict(type='receipt', effectId=effect['id'], receipt=receipt)

    def close(self):
        for db in (self.main, self.cache):
            db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
            db.close()


def transition(store, result, operation, event=None, now_ms=20):
    fields = dict(state=result['state'], expectedRevision=result['state']['revision'], nowMs=now_ms, clockDomain='proof-clock', authority=store.authority(result))
    if event is not None:
        fields['event'] = event
    return store.persist(core(operation, **fields))


def step(store, result):
    prepared = transition(store, result, 'source_prepare_effect')
    assert prepared['effect'], prepared['view']
    return transition(store, prepared, 'source_advance', store.execute(prepared['effect']))


def begin(store, run_id, mutation):
    return store.persist(core('source_begin', spec=dict(runId=run_id, clockDomain='proof-clock', startedAtMs=10, stopAtMs=1000, mutation=mutation)))


def search(store, text):
    sources = [json.loads(row[0]) for row in store.main.execute('SELECT body FROM sources')]
    return core('source_search', spec=dict(ownerId='owner-synthetic', query=text,
                sourceIds=[s['id'] for s in sources], timeFilter=None, limit=8, includeSamples=True),
                sources=sources, indexHits=[])


def run():
    with tempfile.TemporaryDirectory(prefix='memoed-source-proof-') as temporary:
        root = Path(temporary)
        store = ProofStore(root)
        result = begin(store, 'ingest-proof', dict(type='ingest', source=FIXTURE['source']))
        result = step(store, result)
        assert result['state']['pending']['kind'] == 'commit_source'
        result = transition(store, result, 'source_prepare_effect')
        store.execute(result['effect'])  # Actual commit succeeds; deliberately drop its ACK.
        assert store.cache.execute('SELECT count(*) FROM search').fetchone()[0] == 0
        store.close()
        store = ProofStore(root)
        result = json.loads(store.main.execute('SELECT body FROM journals WHERE id=?', ('ingest-proof',)).fetchone()[0])
        result = transition(store, result, 'source_restore')
        assert result['state']['pending']['kind'] == 'query_receipt'
        result = step(store, result)
        assert result['view']['saved'] and result['state']['pending']['kind'] == 'apply_index'
        result = step(store, result)
        assert result['view']['indexed']
        assert store.cache.execute("SELECT count(*) FROM search WHERE search MATCH '참고'").fetchone()[0] == 1
        found = search(store, '참고')
        assert found['status'] == 'matches' and found['cards'][0]['purpose'] == 'reference'
        assert found['cards'][0]['visitStatus'] == 'unconfirmed' and found['cards'][0]['placeId'] is None
        reference = dict(sourceId=result['state']['source']['id'], version=result['state']['version'])
        preview = core('source_transfer_preview', intent=dict(ownerId='owner-synthetic', purpose='share',
            selections=[dict(**reference, excerpt=None, includeOriginal=False)],
            collections=[dict(id='prepared-collection', body='공유할 준비 메모', sources=[reference])]),
            sources=[result['state']['source']])
        assert sha(preview['payloadJson'].encode()) == preview['payloadSha256']
        assert preview['payloadBytes'] == len(preview['payloadJson'].encode())
        assert preview['ready'] and preview['requiresReview']
        assert not preview['payload']['originals'] and not preview['payload']['excerpts']
        assert FIXTURE['originalText'] not in preview['payloadJson'] and 'original-synthetic' not in preview['payloadJson']
        source = result['state']['source']
        result = begin(store, 'correction-proof', dict(type='correct_text', source=source, body='수정된 산책 계획', recordedAtMs=1794691000001))
        result = step(store, result)
        assert result['view']['saved'] and not result['view']['indexed']
        result = step(store, result)
        assert store.cache.execute("SELECT count(*) FROM search WHERE search MATCH '참고'").fetchone()[0] == 0
        assert store.cache.execute("SELECT count(*) FROM search WHERE search MATCH '산책'").fetchone()[0] == 1
        assert result['state']['source']['content']['body'] == FIXTURE['originalText']
        assert search(store, '참고')['cards'] == []
        corrected = search(store, '산책')
        assert corrected['cards'][0]['matchOrigin'] == 'user_correction'
        assert corrected['cards'][0]['version']['rowRevision'] == 2
        current = json.loads(store.main.execute('SELECT body FROM sources WHERE id=?', (source['id'],)).fetchone()[0])
        snapshot = core('source_inference_snapshot', ownerId='owner-synthetic', sources=[current])
        assert snapshot['records'][0]['content']['body'] == '수정된 산책 계획'
        assert snapshot['records'][0]['content']['method'] == 'user_correction'
        assert snapshot['records'][0]['content']['originalSha256'] == current['original']['sha256']
        assert snapshot['records'][0]['original']['capturedAt'] == 'unknown'
        request = json.loads((ROOT / 'fixtures/core/runtime-content.json').read_text())
        request['spec']['ownerId'] = 'owner-synthetic'
        request['spec']['records'] = snapshot['records']
        request['spec']['scope'].update(sources=snapshot['sources'], sourceVersions=snapshot['sourceVersions'])
        inference = core('runtime_begin', **{k: v for k, v in request.items() if k not in ('schemaVersion', 'operation')})
        assert inference['state']['spec']['records'][0]['content']['method'] == 'user_correction'
        result = begin(store, 'delete-proof', dict(type='delete', source=result['state']['source'], recordedAtMs=1794691000002))
        result = step(store, result)
        assert result['view']['saved'] and not result['view']['purged']
        result = step(store, result)
        assert result['view']['purged'] and not (root / 'owned-original.blob').exists()
        assert store.cache.execute('SELECT count(*) FROM search').fetchone()[0] == 0
        assert FIXTURE['originalText'] not in ''.join(row[0] for row in store.main.execute('SELECT body FROM journals'))
        tombstone = json.loads(store.main.execute('SELECT body FROM sources').fetchone()[0])
        assert all(tombstone[key] is None for key in ('original', 'content', 'correction', 'sourceDeclaredAt'))
        assert tombstone['rowRevision'] == 3 and tombstone['contentRevision'] == 1 and tombstone['sourceEpoch'] == 4
        assert search(store, '산책')['cards'] == []
        if os.name != 'nt':
            assert all(path.stat().st_mode & 0o077 == 0 for path in root.iterdir())
        store.close()
    assert not root.exists()
    # Exercise the terminal cleanup path against actual reopened SQLite/FTS and
    # owned files. Only exact receipt reads/purge may run after cancel/deadline.
    for mutation in ('delete', 'revoke'):
        for cancelled in (False, True):
            for lost_ack in (False, True):
                with tempfile.TemporaryDirectory(prefix='memoed-tombstone-cleanup-') as temporary:
                    cleanup_root = Path(temporary)
                    store = ProofStore(cleanup_root)
                    try:
                        result = begin(store, 'cleanup-input', dict(type='ingest', source=FIXTURE['source']))
                        for _ in range(3):
                            result = step(store, result)
                        result = begin(store, 'terminal-purge', dict(type=mutation, source=result['state']['source'], recordedAtMs=1794691000002))
                        result = transition(store, result, 'source_prepare_effect')
                        event = store.execute(result['effect'])
                        if not lost_ack:
                            result = transition(store, result, 'source_advance', event)
                        now = 20 if cancelled else 1000
                        result = transition(store, result, 'source_advance' if cancelled else 'source_restore', dict(type='cancel') if cancelled else None, now)
                        assert result['view']['phase'] == ('cancelled' if cancelled else 'expired')
                        store.close()
                        store = ProofStore(cleanup_root)
                        result = json.loads(store.main.execute('SELECT body FROM journals WHERE id=?', ('terminal-purge',)).fetchone()[0])
                        result = transition(store, result, 'source_restore', now_ms=now)
                        executed = []
                        for _ in range(2):
                            result = transition(store, result, 'source_prepare_effect', now_ms=now)
                            if not result['effect']:
                                break
                            executed.append(result['effect']['kind'])
                            assert result['effect']['kind'] in ('query_receipt', 'apply_index')
                            result = transition(store, result, 'source_advance', store.execute(result['effect']), now)
                        assert result['view']['purged'] and result['view']['phase'] == ('cancelled' if cancelled else 'expired')
                        assert executed == (['query_receipt', 'apply_index'] if lost_ack else ['apply_index'])
                        assert store.cache.execute('SELECT count(*) FROM search').fetchone()[0] == 0
                        assert not (cleanup_root / 'owned-original.blob').exists()
                        assert FIXTURE['originalText'] not in ''.join(row[0] for row in store.main.execute('SELECT body FROM journals'))
                    finally:
                        store.close()
                assert not cleanup_root.exists()
    for kind in ('delete', 'revoke'):
        for stop in ('none', 'cancel', 'deadline'):
            with tempfile.TemporaryDirectory(prefix='memoed-purge-lock-proof-') as temporary:
                root = Path(temporary)
                store = ProofStore(root)
                try:
                    result = begin(store, 'ingest-lock-proof', dict(type='ingest', source=FIXTURE['source']))
                    for _ in range(3):
                        result = step(store, result)
                    result = begin(store, 'purge-lock-proof', dict(type=kind, source=result['state']['source'], recordedAtMs=1794691000002))
                    result = step(store, result)
                    result = transition(store, result, 'source_prepare_effect')
                    effect = result['effect']
                    store.cache.execute('PRAGMA busy_timeout=10')
                    blocker = sqlite3.connect(root / 'cache.sqlite')
                    try:
                        blocker.execute('BEGIN IMMEDIATE')
                        try:
                            store.execute(effect)
                        except sqlite3.OperationalError as error:
                            assert 'locked' in str(error).lower()
                        else:
                            raise AssertionError('real locked cache unexpectedly accepted purge')
                    finally:
                        blocker.rollback()
                        blocker.close()
                    result = transition(store, result, 'source_advance', dict(type='effect_failed', effectId=effect['id'], error='unknown'))
                    now = 1000 if stop == 'deadline' else 20
                    if stop != 'none':
                        result = transition(store, result, 'source_advance', dict(type='cancel' if stop == 'cancel' else 'tick'), now)
                    before = len(result['state']['outbox'])
                    for _ in range(4):
                        result = transition(store, result, 'source_prepare_effect', now_ms=now)
                        assert result['effect'] is None and len(result['state']['outbox']) == before
                    assert result['view']['canRetry'] and result['view']['recoveryRequired']
                    assert (root / 'owned-original.blob').exists()
                    assert store.cache.execute('SELECT count(*) FROM search').fetchone()[0] == 1
                    store.close()
                    store = ProofStore(root)
                    result = json.loads(store.main.execute('SELECT body FROM journals WHERE id=?', ('purge-lock-proof',)).fetchone()[0])
                    # Real journal restore may inspect this interrupted write once.
                    result = transition(store, result, 'source_restore', now_ms=now)
                    result = transition(store, result, 'source_prepare_effect', now_ms=now)
                    assert result['effect']['kind'] == 'query_receipt'
                    query = result['effect']
                    store.close()
                    try:
                        store.execute(query)
                    except sqlite3.ProgrammingError as error:
                        assert 'closed' in str(error).lower()
                    else:
                        raise AssertionError('closed SQLite receipt read unexpectedly succeeded')
                    store = ProofStore(root)
                    result = json.loads(store.main.execute('SELECT body FROM journals WHERE id=?', ('purge-lock-proof',)).fetchone()[0])
                    result = transition(store, result, 'source_advance', dict(type='effect_failed', effectId=query['id'], error='unknown'), now)
                    for known_absent in (False, True):
                        before_refresh = len(result['state']['outbox'])
                        for _ in range(20):
                            result = transition(store, result, 'source_restore', now_ms=now)
                            result = transition(store, result, 'source_prepare_effect', now_ms=now)
                            assert result['effect'] is None and len(result['state']['outbox']) == before_refresh
                            assert result['view']['canRetry'] and (root / 'owned-original.blob').exists()
                        result = transition(store, result, 'source_advance', dict(type='retry'), now)
                        result = transition(store, result, 'source_prepare_effect', now_ms=now)
                        if not known_absent:
                            assert result['effect']['kind'] == 'query_receipt'
                            result = transition(store, result, 'source_advance', store.execute(result['effect']), now)
                    assert result['effect']['kind'] == 'apply_index'
                    result = transition(store, result, 'source_advance', store.execute(result['effect']), now)
                    assert result['view']['purged'] and not result['view']['recoveryRequired']
                    assert result['view']['phase'] == {'none': 'complete', 'cancel': 'cancelled', 'deadline': 'expired'}[stop]
                    assert not (root / 'owned-original.blob').exists()
                    assert store.cache.execute('SELECT count(*) FROM search').fetchone()[0] == 0
                finally:
                    store.close()
    print(f'{calls} identical actual {proof_surfaces} decisions; SQLite TX+WAL/FTS+atomic file; commit ACK-loss/reopen/receipt-only recovery; correction/reindex; tombstone/purge/owned cleanup; real locked FTS failure, bounded explicit retry/reopen PASS. Synthetic local Store, no Firebase/OS protection certification.')


if __name__ == '__main__':
    run_and_close(run, close_owned_wasm)
