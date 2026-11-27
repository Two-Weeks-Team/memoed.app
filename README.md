<p align="center">
  <img src="docs/assets/readme/memoed-cover.png" alt="Photos, recordings and notes connected to a preparation bookmark" width="100%">
</p>

# Memoed

**Find the memory. Check the original. Prepare for what comes next.**

Memoed is a personal memory agent for photos, voice recordings, notes and saved reading. It keeps your experiences distinct from reference material, links answers to original evidence, and marks affected preparation for review when you correct a memory.

[![Core CI](https://github.com/Two-Weeks-Team/memoed.app)](https://github.com/Two-Weeks-Team/memoed.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-58735d.svg)](LICENSE)
[![Firebase AI Logic](https://img.shields.io/badge/Firebase-AI%20Logic-dd8614?logo=firebase&logoColor=white)](adapters/)
[![Status: development preview](https://img.shields.io/badge/Status-development%20preview-64748b)](docs/execution/v5.5/roadmap-v2.md)

[Web preview](https://memoed-app-20261125.web.app/) · [Product](docs/product/README.md) · [Android](apps/android/README.md) · [iOS](apps/ios/README.md) · [Chrome](apps/chrome/README.md) · [Architecture](docs/architecture/README.md) · [Evidence](docs/execution/v5.5/reports/2026-11-28-video-physical-closeout.md) · [Judge access](docs/submission/README.md)

> **Development preview for #BuildHybridAI 2026.** Android, iOS, Chrome Companion and the Chrome extension are the hackathon surfaces. Builds, actual inference and full product acceptance are reported separately below. The CI badge tracks `main`; pending PRs have their own checks.

## From a saved moment to useful preparation

1. **Capture an original.** Record a thought, take or import a photo, write a note, or save a reading excerpt. The original is saved before analysis.
2. **Make supported media searchable.** After the first explicit automatic-media scope choice, allowed new recordings and photos use the existing bounded extraction workflow. The original, transcript or OCR, and your correction remain distinct.
3. **Ask and verify.** Retrieve relevant memories, distinguish personal records from references, and open the original. Audio positions come from verified recording chunks.
4. **Prepare, then correct.** Collect selected evidence into preparation. A correction preserves the original and marks dependent selections for review.

Automatic analysis can be turned off. A later enablement does not retroactively upload originals saved while it was off. Question text, matching original text, raw-media analysis, Sync and Share have distinct consent boundaries.

## Actual product screens

Unedited Fold8 captures using synthetic test material show one recording's transcript and one photo's OCR after automatic analysis and reopening the original.

<table>
  <tr>
    <td align="center"><strong>Recording → original + transcript</strong></td>
    <td align="center"><strong>Photo → original + extracted text</strong></td>
  </tr>
  <tr>
    <td><a href="docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-fold8/automatic-drive-reopened-original.png"><img src="docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-fold8/automatic-drive-reopened-original.png" width="340" alt="Actual Fold8 recording original with automatically extracted transcript"></a></td>
    <td><a href="docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-fold8/automatic-host-reopened-original.png"><img src="docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-fold8/automatic-host-reopened-original.png" width="340" alt="Actual Fold8 synthetic host-message photo and extracted text"></a></td>
  </tr>
</table>

[Consent screens, source/APK hashes and actual SDK records](docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-fold8/README.md) accompany these captures. The cover is a [generated brand illustration](docs/assets/readme/README.md), with its prompt recorded separately.

The iPhone also completed one new photo and one new microphone recording automatically. These are unedited normal-app captures; the original extraction, including speech-recognition errors, is preserved.

<table>
  <tr>
    <td align="center"><strong>iPhone photo + OCR</strong></td>
    <td align="center"><strong>iPhone recording + extraction</strong></td>
  </tr>
  <tr>
    <td><a href="docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-iphone/host-original-and-ocr.png"><img src="docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-iphone/host-original-and-ocr.png" width="300" alt="Actual iPhone synthetic host photo with its automatically extracted text"></a></td>
    <td><a href="docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-iphone/new-audio-original-and-extraction.png"><img src="docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-iphone/new-audio-original-and-extraction.png" width="300" alt="Actual iPhone microphone original and extracted text, with recognition errors preserved"></a></td>
  </tr>
</table>

[iPhone run, package and independent server evidence](docs/execution/v5.5/reports/assets/physical-2026-11-27/automatic-media-iphone/README.md) and [Chrome's three production questions, answers and reopened originals](tools/chrome/reports/v4-production-recovery-20261127.md) provide the corresponding records.

The latest shared-Core check retains conflicting read originals in the answer. The iPhone's separate Firebase cloud batch completed three questions and three original reopens, with three independently reconciled server runs. UI interruptions and the helper source-binding correction remain recorded in the [dated physical report](docs/execution/v5.5/reports/2026-11-28-video-physical-closeout.md).

<table>
  <tr><td align="center"><strong>Fold8: four linked originals</strong></td><td align="center"><strong>iPhone: actual cloud receipt retrieval</strong></td></tr>
  <tr>
    <td><a href="docs/execution/v5.5/reports/assets/physical-2026-11-28/android-core-conflict/q2-answer.png"><img src="docs/execution/v5.5/reports/assets/physical-2026-11-28/android-core-conflict/q2-answer.png" width="300" alt="Actual Fold8 answer retaining all four conflicting read originals"></a></td>
    <td><a href="docs/execution/v5.5/reports/assets/physical-2026-11-28/iphone-cloud-v3/05-q3-answer.png"><img src="docs/execution/v5.5/reports/assets/physical-2026-11-28/iphone-cloud-v3/05-q3-answer.png" width="300" alt="Actual iPhone Firebase cloud answer retrieving historical synthetic receipt facts"></a></td>
  </tr>
</table>

## What is verified today

Recorded on **2026-11-28**, including shared Core `8df36c4`. [PR #212](https://github.com/Two-Weeks-Team/memoed.app) and [follow-up #214](https://github.com/Two-Weeks-Team/memoed.app) track integration separately from these observations.

| Surface | Current evidence | Remaining boundary |
| --- | --- | --- |
| **Android / Fold8** | Automatic recording/photo **2/2**, manual Analyse taps **0**. `02ff793`: **3/3 actual Nano local questions**, originals and one affected-preparation refresh. Automatic-analysis correction: **93/93 JVM tests** and SDK0 consent check. `8df36c4`: one actual STABLE Nano Q2 impact check, local1/cloud0 and Host original. | [Latest actual build and three captures](docs/execution/v5.5/reports/assets/physical-2026-11-28/android-core-conflict/README.md). Integration/final CI remain separate. Earlier failures are retained. Preparation organized evidence; generated parking advice was not provided. |
| **Android recovery** | **3/3 physical interrupted-question trials**, duplicate SDK starts and late answers 0; uncertain consumption stays UNKNOWN. | Client recovery evidence does not establish provider billing. |
| **iOS / iPhone16** | Automatic photo/recording **2/2**, manual Analyse taps **0**, with three cloud extraction generations. Prior Q1/preparation/correction retained; `8df36c4` remaining Q2/Q3 local checks completed. Separate Firebase cloud batch: **3 questions / 3 originals**, cloud3/local0, all three server runs reconciled. | [Cloud batch and six unedited captures](docs/execution/v5.5/reports/assets/physical-2026-11-28/iphone-cloud-v3/README.md). UI interruptions and helper source-binding correction are retained; this is not an uninterrupted UI stability run. All used consents OFF. Integration/final CI and transcription quality remain separate. |
| **Chrome Companion + extension** | New production batch **3/3**: grounded answer, original reopening, actual cloud call and matching server receipt each time. Production App Check, debug **false**. | Local availability was `downloadable`; these three runs used cloud. Initial original-tab failure is preserved separately. The earlier 403's internal reason remains unverified. |

The official roadmap remains **20/27 accepted**, including **20/23 through M4**. Implementation commits and these observations do not close M4 automatically. See the [roadmap](docs/execution/v5.5/roadmap-v2.md) and [task contracts](docs/execution/v5.5/task-contracts.json).

## How it works

```mermaid
flowchart LR
  A[Photos · audio · notes · reading] --> B[Protected local originals]
  B --> C[Rust workflow core]
  P[Purpose consent · source revision · budget] --> C
  C --> D[Official model SDK ports]
  D --> E[Checked extracted text and evidence]
  E --> F[Questions · original access · preparation]
  G[Your correction] --> H[Review affected preparation]
  B --> F
  H --> F
```

The Rust core owns bounded workflow decisions, provenance and consumption state. Native and web hosts supply UI, OS permissions, protected storage and SDK ports. Model availability varies by device, OS, language and provider configuration; unsupported or unrun paths are reported explicitly.

| Area | Source |
| --- | --- |
| Workflow core and contracts | [crates](crates/) · [core guide](docs/rust-core/README.md) |
| Native apps | [Android](apps/android/) · [iOS](apps/ios/) |
| Browser product | [extension](apps/chrome/) · [Companion](apps/companion/) |
| Model and host adapters | [adapters](adapters/) |
| Original storage, indexing and Sync | [packages](packages/) |
| Authority service | [server](server/) · [deployment contract](deploy/server/README.md) |

macOS and Windows source is retained for post-hackathon work, outside the current submission scope.

## Build and check

Start with the platform guide. The local note path needs no cloud account. Real inference requires documented device support, local configuration, purpose consent and authority setup.

| Target | Guide |
| --- | --- |
| Android | [Toolchain, strict Gradle build and device checks](apps/android/README.md) |
| iOS | [Xcode, Rust archive, simulator and signing](apps/ios/README.md) |
| Chrome extension + Companion | [WASM, extension build and Companion setup](apps/chrome/README.md) |
| Shared Rust core | [API, fixtures and platform consumers](docs/rust-core/README.md) |

Documentation and repository checks require no credentials or model calls:

```bash
python3 -m unittest discover -s scripts/tests -v
python3 scripts/check_repository.py
```

Use checked-in toolchains and lockfiles. On this project's macOS build host, run new Cargo/Xcode jobs through `external-build` after checking `external-build path`; keep artifacts on its configured external volume. Platform CI and physical-device results remain separate checks.

## Project map

| Read next | Purpose |
| --- | --- |
| [Product](docs/product/README.md) | Current experience and canonical behavior |
| [Architecture](docs/architecture/README.md) | Sources, contexts, permissions and corrections |
| [Research](docs/research/README.md) | User problem, official sources and platform choices |
| [Decisions](docs/decisions/README.md) | Selected contracts and tradeoffs |
| [Implementation](docs/implementation/README.md) | Schemas, modules and reproducible integration |
| [Validation](docs/validation/README.md) | Protocols, counterexamples and evidence limits |
| [Open-issue triage](docs/execution/v5.5/reports/github-open-issue-triage-2026-11-27.md) | Hackathon blocker, follow-up priorities and verified closure |
| [Chrome production recovery](tools/chrome/reports/v4-production-recovery-20261127.md) | Three actual questions, originals and reconciled server receipts; earlier failures retained |
| [Submission](docs/submission/README.md) | English materials, access and submission requirements |
| [Historical experiments](ios-lab/README.md) | Earlier studies with original SDK, device and failure records |

## License, privacy and contribution

Project-authored code and documentation are [MIT licensed](LICENSE). Dependencies and media retain their own terms; see [third-party notices](THIRD_PARTY_NOTICES.md).

Use synthetic data for contributions and tests. Keep Firebase settings, tokens, signing material, personal records and raw private device logs out of commits. See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).
