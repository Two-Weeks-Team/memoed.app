# Common Source search

`source_search` in `memoed-core` rechecks trusted current Source snapshots. The host supplies the authorized owner and requested source IDs. The default `spec.candidateMode` is `snapshot`. In `index` mode, only supplied hits for allowed sources with current row/content/access revisions and searchable text are considered. An empty or all-rejected hit list returns no candidates. Both modes recheck matches against the current body, with a correction taking precedence over the previous layer.

- Text matching uses Unicode compatibility decomposition, canonical recomposition, lowercase, word separation and a small list of Korean particles with a two-syllable minimum stem. Matching keeps the normalized surface form and allows at most one particle variant. Every distinct query term must match. The score sums occurrences capped at 128 per term. Equal scores sort by source ID, then the first card per original hash survives and at most eight are returned.
- `matchRange` is the first matching surface word's half-open range in the **unchanged matched body**, with UTF-8 bytes and UTF-16 code units. It can include the Korean particle on that word. The excerpt is at most 512 UTF-8 bytes and shows the first match, with a prefix of the match shown when the word exceeds that budget.
- `originalTextRange` is an absolute UTF-8 byte range in the original text, including the starting offset of a selected excerpt. It is null for extraction and correction matches. `originalAnchor` retains the stored text span, audio chunk, frame, photo region, video presentation time or ContextSet event selection. The card also carries the original hash, source kind/origin, purpose, availability and correction revision.
- `sourcesWithoutText` counts eligible supplied snapshots with no text before time or index candidate filtering. It does not measure coverage within a media file. `unknownTimeCount` counts text candidates excluded by a requested filter because their declared time is unavailable.

The golden cases are synthetic. Particle suffixes can also occur inside nouns, so a query such as “고양” can match “고양이”. Korean compound variants, broader morphology, aliases and typo recovery are outside this matcher. The protected Store retains its encrypted projection format. Its FTS adapters use the common matcher's keys for candidate selection. Actual asset verification, seeking and checking access again at original open belong to the resolver and its host integration.

## Android protected Store

`ProtectedStore.searchSources` in the Android host bridge uses
`ProjectionIndex.search` and the existing Core JNI entry point. The Store
holds one transaction across scoped Source reads, authenticated current
projection checks, candidate retrieval and final Core validation. A correction
or revocation from a second Store connection is ordered before or after that
read. The host search adds `originalAccess` with the owner and work generation
from the same transaction. Pass that snapshot and the chosen text card to
`openTextOriginal(access, card)`.

The text opener rechecks the active key, current Source and correction
revisions, tombstone, generation and original binding in one protected
transaction. It bounds the encrypted file read and verifies the original SHA
and byte length. The additive `MemoedCore.processOriginal` JNI call sends
metadata and raw bytes in separate 4 MiB buffers through
`memoed_process_original_v1`. A verified note or web excerpt returns its
verbatim quote and half-open UTF-8 byte and UTF-16 ranges. The ordinary JSON
JNI and the existing `ProjectionIndex.search` signature remain available.

The adapter opens a query-local framework SQLite FTS4 database in memory with
`temp_store=MEMORY` and closes it before returning. Reopen and recovery use the
existing encrypted projection cache and its durable outbox. The additive
`source_search_terms` Core operation supplies fixed-width keys for each surface
word and its optional particle variant. The adapter binds each key separately,
unions alternatives for a word and intersects the different words. Core owns
the final ordering, source lineage deduplication and original-text offsets.
Search scopes can contain up to 128 sources. The adapter sends groups of up to
eight through JNI, checks each serialized UTF-8 request size, then uses
`source_search_merge` to apply one global ranking, lineage and limit. The
merge only aggregates results from the current protected Store transaction.
Recovery verifies a rebuild attempt in each phase before changing the cache or
publishing readiness. An engine error is surfaced as `SEARCH_ENGINE_FAILED`.

Android's Store library compiles with minSdk 26. The isolated API 26 and 36
arm64 fixtures use the real JNI library, Android Keystore and framework SQLite
3.18.2 and 3.44.3 respectively. The installed Android build must provide FTS4
with `unicode61`. Run
`scripts/core/build_android.sh` and `scripts/store/prepare_vectors.py` before
assembling the Store's instrumentation APK. Android physical devices and
other platform adapters have separate verification.

## Apple protected Store

`ProtectedStore.searchSources` in the Swift host bridge calls the existing
native Core ABI. It holds the Store transaction across scoped reads,
authenticated projection revision and generation checks, FTS candidate
selection, and final Core validation. A separate Store read checks access
again when opening the original.

`ProtectedStore.searchSources(spec:)` includes an `originalAccess` snapshot
with the owner and work generation. Pass it and the chosen search card to
`openTextOriginal(access:card:)`. The Store rechecks the active key, current
Source and correction revisions, tombstone and original binding in one
snapshot. The additive native `memoed_process_original_v1` ABI sends metadata
and actual original bytes in separate 4 MiB buffers. A verified text result
contains the same verbatim quote and half-open UTF-8 byte and UTF-16 ranges as
the common Core. A correction selects the existing original evidence span.

`openPhotoOriginal(access:card:)` reuses that snapshot and the Core photo
anchor. It requires a single JPEG with its end marker, up to 8,192 pixels
per edge and 50 million pixels in total. The Store checks the rectangle
against the full oriented dimensions before a decode sample of at most
512 pixels per edge. On success it returns the `photo` target in original
pixel coordinates and the protected original bytes in memory. Incomplete,
unreadable or unsupported images and out-of-bounds selections have no
target or original bytes.

The adapter uses framework SQLite FTS5 with the ASCII tokenizer. It binds an
AND of OR groups built from the common Core's fixed-width keys. User text
never enters the FTS grammar. The database and SQLite temporary storage are
query-local memory. Reopen and recovery rebuild from the protected Store's
encrypted projection seeds or outbox, and each phase verifies that its
recovery attempt still owns the rebuild. SQLite errors surface to the caller.

The scope is limited to 128 sources. Core requests contain up to eight
sources with a 4 MiB serialized input bound. Core merges the batches to
preserve global ranking, lineage, coverage and original-text offsets. The
Store package targets macOS 26 and iOS 26.

## Windows protected Store

`SearchSources` in the Windows Store bridge calls the existing Rust Core
P/Invoke entry point. A single Store transaction covers scoped reads, the
active DPAPI key check, current encrypted projection validation, candidate
selection and the final Core result. Recovery checks ownership of its
attempt before purge, cache reset, refill and publishing readiness.

Candidates use system `winsqlite3.dll` with FTS4 and the `simple` tokenizer in
a query-local memory database. Temporary storage is memory only. One bound
Core key retrieves postings at a time. The Store unions a word's alternatives
and intersects different words, so the user's text never enters MATCH syntax.
Windows sends up to eight sources per Core request with a 4 MiB serialized
bound and uses Core to merge ranking, lineage, coverage and original offsets
across scopes of up to 128 sources.

The product minimum is Windows 11 build 26100 x64. The Store's native fixture
is run by the existing Windows CI with the pinned .NET 11.0.100 SDK.

## Protected Web Store

`createProtectedSourceSearch({store, wasm})` connects an open IndexedDB
Store to the initialized WebAssembly Core. The Store holds its database Web
Lock through scoped reads, encrypted projection authentication, candidate
selection and final Core evaluation. This orders the search against Store
recovery, mutations and purge across cooperating browser contexts.

A query-local inverted index records postings for the common Core's query
keys. It unions variants within a word and intersects different words. The
Store reads only requested Source descriptors and projection keys and keeps
the existing encrypted records and cache. Search postings are never stored.

The Web adapter applies the same limits of 128 sources and 4 MiB serialized
Core input, with up to eight sources per request. Core merges final ranking,
lineage, coverage, revision and original offsets. The host requires a secure
context with IndexedDB, WebCrypto, Web Locks and WebAssembly.

### Open an original from a protected search

A successful Web search envelope includes `originalAccess` with the Store
owner and work generation read under the search lock. Pass it and the chosen
`result.cards` entry to `createProtectedOriginalResolver({store, wasm})` from
`adapters/web/store/protected-store.mjs`. Each open acquires the Store lock
again. It checks the active key, tombstone, Source owner and revision stamps,
correction revision, original SHA-256 and canonical anchor before opening the
original. The same lock covers authenticated decryption and Core evaluation.
The envelope and card identify a selection and cannot grant access.

`source_original_resolve` checks a trusted current Source snapshot. For local
text it verifies the complete original digest and matches the stored excerpt
against the original UTF-8 bytes. A `local` text target contains a verbatim
quote and half-open byte and UTF-16 bounds in the original. It uses the
original evidence span after a text correction. Only the selected text is
returned. The Web host passes the JSON metadata and actual original UTF-8
bytes to the same Core policy in separate buffers with a 4 MiB bound each.
The general JSON limit also applies to the metadata buffer.

`other_device`, `missing`, `denied`, `stale` and `unverified_anchor` contain no
target. Shared originals need current per-Source entitlement, which this local
Store cannot establish. Corruption, anchor mismatch and failed Store recovery
surface as errors. A local result describes the device's reconciled Store
snapshot. Remote freshness and offline labeling belong to the caller.

### Acquired ContextSet audio

On the Web, use the Collection runtime with
`store.collectionJournal(contextId, generation)` and
`createProtectedCollectionStorePorts`. The Store accepts the exact
`StoreContext` effect from the current protected claim. It saves the exact
manifest, captured bytes and encrypted provenance in the same database.
`store.contextOriginal(contextId)` supplies the saved original descriptor to
the Source runtime. A regular imported manifest does not acquire this proof.
Captured image members use the ContextSet image budget verified by Core.
After reopening a Collection run, the host can reconcile a durable
`StoreContext` completion through the RecoveryEffect list.

Open the resulting search card through the same protected original resolver.
It matches the entire admitted audio interval on the ContextSet clock, then
checks the corresponding protected member and the actual mono 16-bit 16 kHz
WAV sample extent under the same lock. The selected bytes accompany the local
target in memory. Gap, partial, unsupported and unverified ranges have no open
target. ContextSet deletion purges the manifest, originals and Collection
journal under the Source scope.

Apple `MemoedCollectionStorePorts` uses the protected `collectionJournal`
for the same current claim. Existing encrypted Media files hold the exact
manifest and members. Core-admitted captured images share a 100 MiB limit.
The ordinary Store limit remains 64 MiB per payload. SQLite
publishes their registrations, the provenance descriptor, and the successful
`StoreContext` outcome in one transaction. Recovery removes unregistered
files and reconciles a committed outcome without repeating acquisition. The
same runtime can reconcile after a failure while acknowledging that outcome.
`contextOriginal(contextID:)` provides the authenticated descriptor for
Source ingestion. The Apple search-to-WAV opener is a separate adapter step.

### Acquired ContextSet screen regions

Original opening matches the current frame fingerprint to one admitted and
verified acquisition. The returned target preserves its clock interval,
monitor target and selection coordinate space. The Web adapter decodes the
matched captured file and reports its actual pixel range, starting at the
crop's own origin. Screen selection coordinates and image pixels can use
different units. A derived time or a different captured hash has no target.

### Acquired ContextSet input events

An `observed_input` capture uses a `context_event` anchor. The selection
retains the event ID, target, coordinate space, raw and mapped clock domains,
and the observation interval relative to the active ContextSet. The Store
authenticates the same claimed manifest and its current Source before Core
matches the exact admitted event. A byte-identical imported manifest lacks
the stored Collection provenance.

Core requires the canonical observation label `입력 이벤트` for this method.
User-supplied descriptions can enter the separate correction layer and are
identified as user correction matches in search.

The `context_event` target carries the original input observation, including
raw ticks, mapped bounds, admission revision and coordinates. The returned
interval describes the clock mapping's uncertainty. The observation can be
opened in an event-only ContextSet. The target describes the saved input
event and carries no media payload.

### Standalone photo originals

A `photo_region` anchor stores a rectangle in the displayed original's
oriented image pixels. Its origin is the displayed raster's top-left. The
range is half-open on both axes, with positive width and height. A legacy
photo frame at zero whose frame digest equals the original digest identifies
the complete raster.

Web opens an authenticated local JPEG under the same Store lock and asks the
browser decoder to apply the file's orientation. The `photo` target reports
the oriented raster width and height and the exact validated `pixelRange`.
It returns the original JPEG bytes in memory. Unsupported formats, failed
decodes and rectangles outside the displayed raster return
`unverified_anchor`.

### Standalone video originals

A `video_presentation` anchor records a host-observed presentation time in
whole milliseconds on the original video's media timeline. The source content
binds that time to the original SHA-256.

Apple `openVideoOriginal(access:card:)` authenticates the original in a
protected Store snapshot. AVFoundation reads it in memory with all external
media references forbidden. The adapter recognizes the MP4 major or a compatible
brand in the file type header. It supports a single H.264 video track in an
ISO MP4 up to 16 MiB and 120 seconds, with coded dimensions up to
4,096 pixels per edge and 4,096 × 2,160 pixels in total. It requests a decode
sample at the stored time, compares the returned presentation timestamp as
rational time, and requires that time to precede the exclusive media end.
The decoded sample is bounded to 512 pixels per edge. Before returning the
`video` target and original bytes, a fresh Store snapshot rechecks the key,
tombstone, generation, Source revision and original. The read bounds the
sealed envelope and verifies its ciphertext length before decrypting it.
Closure or cancellation can block an in-flight open. Unsupported or inexact
samples yield `unverified_anchor`.

The Web Store authenticates the current asset, then checks the actual seek position and the browser's
reported presentation timestamp on the same WebM bytes. The time is inside
the half-open interval from zero to the media duration. Opening returns the
authenticated asset and a `video` target containing `atMs` and `durationMs`.

The adapter uses WebM with browser frame-presentation reporting. The fixture
exercises VP9 WebM in Chromium and Chrome. An inter-frame time, unavailable
frame reporting and unsupported input yield `unverified_anchor`. A legacy
frame fingerprint without independently verifiable frame bytes remains
unverified. A successful seek covers that presentation sample only.
