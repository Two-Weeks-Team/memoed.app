# Common Source search

`source_search` in `memoed-core` rechecks trusted current Source snapshots. The host supplies the authorized owner and requested source IDs. The default `spec.candidateMode` is `snapshot`. In `index` mode, only supplied hits for allowed sources with current row/content/access revisions and searchable text are considered. An empty or all-rejected hit list returns no candidates. Both modes recheck matches against the current body, with a correction taking precedence over the previous layer.

- Text matching uses Unicode compatibility decomposition, canonical recomposition, lowercase, word separation and a small list of Korean particles with a two-syllable minimum stem. Matching keeps the normalized surface form and allows at most one particle variant. Every distinct query term must match. The score sums occurrences capped at 128 per term. Equal scores sort by source ID, then the first card per original hash survives and at most eight are returned.
- `matchRange` is the first matching surface word's half-open range in the **unchanged matched body**, with UTF-8 bytes and UTF-16 code units. It can include the Korean particle on that word. The excerpt is at most 512 UTF-8 bytes and shows the first match, with a prefix of the match shown when the word exceeds that budget.
- `originalTextRange` is an absolute UTF-8 byte range in the original text, including the starting offset of a selected excerpt. It is null for extraction and correction matches. `originalAnchor` stays the stored text span, audio chunk or frame. The card also carries the original hash, source kind/origin, purpose, availability and correction revision.
- `sourcesWithoutText` counts eligible supplied snapshots with no text before time or index candidate filtering. It does not measure coverage within a media file. `unknownTimeCount` counts text candidates excluded by a requested filter because their declared time is unavailable.

The golden cases are synthetic. Particle suffixes can also occur inside nouns, so a query such as “고양” can match “고양이”. Korean compound variants, broader morphology, aliases and typo recovery are outside this matcher. The protected Store projection remains on its existing search key; later native and Web engine work must align indexed candidates with the common matcher. Actual asset verification, seeking and checking access again at original open belong to the resolver and its host integration.

## Android protected Store

`ProtectedStore.searchSources` in the Android host bridge uses
`ProjectionIndex.search` and the existing Core JNI entry point. The Store
holds one transaction across scoped Source reads, authenticated current
projection checks, candidate retrieval and final Core validation. A correction
or revocation from a second Store connection is ordered before or after that
read. Opening an original still calls the Store separately.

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
