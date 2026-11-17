# Protected Source Store

M1-01 implements the host I/O boundary for the existing Rust Source engine. The
canonical product plan (chapter 11) and M0-03 platform contract govern this
package. Schema or in-memory tests do not establish OS protection or recovery.

## Data and transaction boundary

Original bytes, extracted interpretation, and user correction remain separate
encrypted objects. A Source snapshot is the current revisioned view; a correction
does not replace original bytes or the extraction. Native hosts use system
SQLite `main.sqlite` for canonical records, journal, receipts and outbox in one
transaction, and `cache.sqlite` for rebuildable encrypted projections. Media is
encrypted before temporary-file publication and atomic rename. Restart reclaims
unregistered temporary/media files. File publication and the canonical transaction
are separate durability boundaries. Web uses strict IndexedDB transactions and
encrypted blobs instead of filesystem rename or SQLite.

Every effect binds its exact UTF-8 JSON bytes and SHA-256, opaque owner/source,
input version and work generation. An idempotency key returns its original
receipt only for the same effect payload; a different payload is a conflict.
Claims survive restart. A claimed effect with no receipt remains uncertain and
is reconciled by Core rather than silently reissued. Runtime outcomes and journal
snapshots are encrypted and associated with their Source. Purge removes sensitive snapshots, claims, outcomes and receipts; exact non-sensitive deletion receipts/outcomes referenced by a safe tombstone journal survive repeated recovery until reconciliation. Claims are retained only when their exact effect occurs in that same control journal.

All writers share a durable coordinator. Source checking through projection
commit is serialized against deletion. Reads recheck current Source version and
generation. Deleted/revoked sources accept no late writes. Typed Tombstone control records are separate from SourceDescriptor records. Unknown deleted IDs produce only a control record. Startup runs pending
purges before clearing/rebuilding cache and opens search only after explicit
authority validation. Server sequence, Source epoch, row/content revision, journal
revision and work generation are independent counters. A local synthetic authority
fixture is not fresh server acceptance.

## Protection and recovery

AES-256-GCM authenticates envelope version, key version, owner, object kind, ID,
revision and generation. Sensitive payloads and projections never enter persistent
plaintext FTS, logs or temporary files. Only opaque control metadata stays clear.
Once a key is published, nonce allocation uses random 96-bit IVs and a durable unique reservation before encryption; failed main transactions do not release them. The nonce ledger is required when decrypting existing records. Missing/locked keys, unknown
schema/policy, authentication failures and failed cleanup fail closed; ciphertext
left without its key must never cause a fresh key or empty-store success.

For a new Web owner, the fresh nonextractable key and sentinel ciphertext are
prepared before publication. One strict IndexedDB transaction publishes the
identity, key, first nonce reservation and sentinel together. An aborted initial
publication discards its never-published key; it does not release a reservation
for any existing key. Owner records, cache, keys or nonce history without metadata
reject initialization. A missing or corrupt sentinel in an established Store is
never repaired by reseeding its identity or key. Browser tests cover encryption
and storage failure, transaction abort, concurrent open, and a new browser process
after shutdown during initialization; they do not establish power-loss durability.

Apple keys use Keychain ThisDeviceOnly; Android uses Android Keystore; Windows
uses DPAPI CurrentUser and user-only file ACLs; Web uses nonextractable WebCrypto
CryptoKeys scoped to its origin/profile. These have different threat boundaries.
Same-user malware, origin XSS, flash physical erasure and old external backups are
not claimed to be prevented. Main/media backup permission and cache/sidecar
exclusion are distinct from usable key recovery. A restored backup requires
schema/policy/tombstone/authority validation before derived access.

## Implementation and verification ownership

| Host | Implementation and entrypoint | Verification |
|---|---|---|
| Apple | `adapters/swift/store/Package.swift`; `Sources/MemoedStore/{ProtectedStore,KeyStore,SourceJournal,ProjectionIndex}.swift` | Swift package tests; separate signed iOS/macOS fixture host for actual Keychain/file/backup policy |
| Android | `adapters/android/store/{settings.gradle.kts,build.gradle.kts}`; `src/main/kotlin/co/twoweeks/memoed/store/{ProtectedStore,KeyStore,SourceJournal,ProjectionIndex}.kt` | locked Android library build, unit tests, instrumented owned fixture tests |
| Windows | `adapters/windows/store/Memoed.Store.csproj`; `{ProtectedStore,KeyStore,SourceJournal,ProjectionIndex}.cs` | actual Windows system SQLite/DPAPI test executable; consumer recursive compile boundary |
| Web | `adapters/web/store/{package.json,protected-store.mjs,key-store.mjs,source-journal.mjs,projection-index.mjs}` | `node scripts/store/web-test.mjs`; actual isolated browser IndexedDB/WebCrypto and new documents |
| Shared | `contract.schema.json`, `tests/recovery-cases.json`, `scripts/store/` | exact Core effect/receipt vectors; C01–C23 matrix and independent persistent readers |

No runtime, device, signing, server, billing, deployment or submission gate is
released by this file. Actual evidence and unrun cells belong in
`docs/execution/v5.5/reports/M1-01.md`.


The recovery authority API takes schemaVersion1, policyVersion1, ownerId,
confirmed, sequence and a tombstones list. A trusted Shell supplies confirmed
only after its server/offline policy verification; Store performs no network
request. It persists the highest in-progress sequence and a canonical snapshot
hash before any purge. An older sequence or a different snapshot at the same
sequence cannot complete an interrupted recovery.
Required control fields keep their JSON types: booleans are not numbers and
`confirmed` must be a boolean. An omitted tombstone `rowRevision` defaults to 1;
an explicit null or invalid revision is rejected before recovery metadata or
stored data changes. Web captures a detached authority snapshot before its first
asynchronous wait, then hashes and applies that same snapshot even if the caller
later mutates its input.
Web `execute` also captures the nested effect and copies any supplied original
view before waiting for its lock. The thin Source port captures the effect before
calling the asynchronous loader and copies the returned bytes immediately;
direct `putOriginal` copies its input at entry. Caller buffer reuse therefore
cannot change the bytes between integrity hashing, encryption and the durable
receipt. These copies preserve each view's byte offset and length.
Journal operations capture their input before lock/await as well, so caller
changes cannot replace a validated effect/event or a pending commit snapshot
before serialization. Source/run/generation scopes and journal CAS still apply.

`source`/`original`, `journal(runID, sourceID, generation)`, `execute`, `pending`,
`recover`, `tombstone`, `authority`, `projections`, `rotateKey` and `deleteAll`
form the host boundary (native naming conventions differ). Every new connection
starts with derived reads closed. `ProjectionIndex.current` returns current
snapshots only after recovery. M1-02 must revalidate Source/version/generation
when consuming a copied snapshot; Store does not publish a live FTS index.

Full erase first commits a higher work generation and a persistent pending flag.
Late operations from the old generation fail. Physical cleanup requires an
exclusive maintenance lease, checkpoints and vacuums native databases, closes
handles, removes owned sidecars/cache and reopens before clearing pending.
Cleanup errors retain the pending flag. This fences Store writes; cancellation
of an ongoing OS capture/provider task remains its Shell's responsibility.
Minimal opaque tombstones remain to prevent a late old ID from returning.

A cache database may be recreated only after canonical main schema, owner, key
and authenticated sentinel validation. Main corruption and key/nonce-ledger
loss never trigger cache-style deletion. Recovery rebuilds encrypted projections
from durable accepted Core projections/outboxes; Source, extraction and correction
remain encrypted in canonical records. Unsupported Store schemas fail closed;
there is no earlier shipped schema to migrate automatically.

`tests/recovery-cases.json` preserves every C01–C23 boundary and identifies the
executable checks and remaining gaps. It is deliberately an execution matrix,
not a statement that every host/fault combination passed. Current standalone
fixtures are not the later product Shells, physical devices or real backup
restoration. `scripts/store/local_ci.py` runs a staged snapshot in a disposable
clone; actual hosted Windows system SQLite/DPAPI checks remain a separate job.


Receipt lookup binds Source, idempotency key and an accepted attempt ID. A
same-payload retry registers its new attempt ID without repeating I/O. A staged
original handle is immutable: conflicting bytes reject before writing a success
receipt. Host ports check per-call cancellation before and after awaiting the
original loader; work generation still fences late Store effects.

The first independent review reproduced deletion ACK-loss receipt removal and a
Web original-handle false receipt in the initial candidate. The corresponding
regressions now use exact Core-generated restore/query/advance fixtures for
commit/index × delete/revoke × missing/present outcome, plus a new browser process
reopen. Final acceptance still requires the reviewed source and host/CI receipts.
