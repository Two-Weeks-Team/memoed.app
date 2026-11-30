# Memoed

## On-device and in the cloud with Firebase AI Logic

Memoed helps you plan your next trip using your photos, voice notes, and saved reading. Ask a question and reopen the source that supports the answer.

- **On-device.** A ready local model can answer from the saved passage. Chrome's `ONLY_ON_DEVICE` route keeps the question and passage on the device.
- **In the cloud, with consent.** On an eligible Chrome hybrid route, Firebase AI Logic can fall back to Gemini in the cloud. Memoed shows the question and passage before asking permission for cloud token counting or generation. [Recorded Firebase AI Logic runs](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/evidence#recorded-firebase-hybrid-runs)

[![Firebase AI Logic](docs/assets/badges/firebase-ai-logic.svg)](#firebase-ai-logic-and-hybrid-inference) [![MIT license](docs/assets/badges/mit-license.svg)](LICENSE) [![v0.1.0 preview](docs/assets/badges/v0.1.0-preview.svg)](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0)

Built for **#BuildHybridAI 2026** across Android, iOS, and Chrome. [Official rules](https://firebasehybridaihackathon.devpost.com/rules) · [Work period and prior work](docs/submission/work-period-and-prior-work.en.md)

[**Open Preview**](https://memoed.app/workspace/?view=capture) · [**For judge**](https://memoed.app/for-judge/) · [Hybrid routes](#firebase-ai-logic-hybrid-at-a-glance) · [Install and build](#try-it-now)

Judges enter through the private Devpost link and install the supplied Chrome extension. The live workspace supports on-device questions when the English model is ready. Cloud comparison in that workspace is pending. [Judge setup](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/user/getting-started.md#judge-access) · [Live status](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/evidence/judge-access.md#live-verification)

<a href="docs/assets/product/chrome-cloud-preview-consent.png"><img src="docs/assets/product/chrome-cloud-preview-consent.png" width="560" alt="The Chrome Cloud preview shows the saved Carmel Beach passage, the question, and the choice to consent to cloud use."></a>

*Chrome Cloud preview consent for the Carmel reading.* The recorded on-device run answered from that passage and reopened the original. [On-device run and reopened source](docs/evidence/README.md#chrome) · [Cloud preview and access](docs/user/getting-started.md#chrome-cloud-preview)

## How it works in 30 seconds

<p>
  <a href="docs/assets/product/android-carmel-search.webp"><img src="docs/assets/product/android-carmel-search.webp" align="top" width="31%" alt="Android search results with View original and Add to preparation."></a>
  <a href="docs/assets/product/ios-add-to-preparation.webp"><img src="docs/assets/product/ios-add-to-preparation.webp" align="top" width="31%" alt="iOS preparation with selected Carmel trip notes."></a>
  <a href="docs/assets/product/chrome-save-coastal-reading.webp"><img src="docs/assets/product/chrome-save-coastal-reading.webp" align="top" width="31%" alt="Chrome saves a highlighted Gyeongpo passage as reading."></a>
</p>

[Android preview](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) · [iOS source and build](https://github.com/Two-Weeks-Team/memoed.app/tree/main/apps/ios) · [Chrome walkthrough](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/demo#public-chrome-zip-walkthrough)

1. **Save.** Capture a photo, recording, or note on mobile, or save a selected passage as reading in Chrome. Memoed stores the original first.
2. **Check the source.** Check whether a result comes from a personal note or saved reading, then open the source that supports it.
3. **Prepare and correct.** Select the notes for **Carmel this weekend**. Refining “try the south end” to “past the tide pools” flags the dawn selection for review. The original and the parking selection stay available.

<img src="docs/assets/product/android-demo-scene.webp" width="560" alt="The presenter sits next to the Android demo, where Memoed finds a saved Carmel note about parking and shows the original and preparation actions.">

*01:14 · Android demo. A search for sunrise finds the saved Carmel note and shows how to reopen its source.* [Android run notes](docs/evidence/README.md#what-ran)

## Firebase AI Logic hybrid at a glance

| Platform | Device / cloud | SDK and route |
| --- | --- | --- |
| **Android** | Gemini Nano 4 / configured Gemini cloud | AI Logic 18.2.0 + on-device 16.0.0-beta08. **Prefer on-device**, **local 1 / cloud 0**. |
| **iOS** | Apple Foundation Models (iOS 27+) / Gemini 3.5 Flash-Lite | Firebase Apple SDK 13.2.0 for cloud. Separate **local-only** device and **cloud-only** Debug runs. |
| **Chrome** | Chrome-managed Gemini Nano / Gemini 3.5 Flash-Lite | Firebase Web 13.3.0 + AI Logic 3.1.0. **Prefer on-device**, **local 0 / cloud 1**. |

The Android and Chrome counts come from recorded `PREFER_ON_DEVICE` runs. The configured Android APK used a Nano 4 typed plan, and Memoed assembled the answer from verified originals. The enrolled Chrome rehearsal used a private App Check debug provider and forced Prompt API absence (`--disable-features=AIPromptAPI`). Its returned cloud model SKU was not verified. The iPhone runs used `ONLY_ON_DEVICE` and `ONLY_IN_CLOUD` separately. [Recorded hybrid runs](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/evidence#recorded-firebase-hybrid-runs) · [Separate iPhone runs](docs/evidence/README.md#ios).

The public Android APK ships without Firebase. iOS is source with your own signing, with no IPA. The Chrome on-device ZIP needs a ready English model. New Chrome Cloud-user sign-in and generation remain unverified. [Setup and support](docs/user/getting-started.md).

## Firebase AI Logic and hybrid inference

The configured Chrome Cloud Companion shows the question and passage before sending. A hybrid question requires consent and the on-device preference. Sign-in, App Check, enrollment and Authority permission still apply. The separate on-device Companion for the public ZIP runs `ONLY_ON_DEVICE` with a [no-cloud document policy](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/firebase.json#L15-L19). **Find evidence** and **Open original** work independently of model access. [Consent control](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/src/cloud-main.ts#L239-L257) · [Chrome local route](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/src/chrome-goal-run.ts#L97-L107).

```mermaid
flowchart TD
    A["Consented Chrome hybrid question"] --> B["Sign-in, App Check, enrollment"]
    B --> C["Authority scope and lease"]
    C --> D{"Core selects mode"}
    D -->|"Ready or API absent, if eligible"| E["PREFER_ON_DEVICE"]
    D -->|"Other cloud-eligible requests"| F["ONLY_IN_CLOUD"]
    E --> G["Valid reservation and SDK claim"]
    F --> G
    G --> H["Firebase AI Logic generation"]
    H --> I["Verify provenance and return a checked answer"]
```

If the local API is absent and the request meets the fallback rules, Core keeps `PREFER_ON_DEVICE` and the pinned Web SDK can take its cloud branch. When the API exists but the model is unready or the input is ineligible for the device, Core can select `ONLY_IN_CLOUD` if cloud checks pass. The chart shows admitted requests. [Core mode selection](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/policy.rs#L435-L488) · [SDK fallback eligibility](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/policy.rs#L340-L352) · [Scope and lease](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/src/cloud/cloud-goal-run.ts#L181-L204) · [Reservation and claim](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/src/cloud/cloud-goal-run.ts#L223-L260) · [Result verification](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/src/cloud/cloud-goal-run.ts#L262-L275).

Production excerpt from the Web SDK port. Core supplies the mode. The port passes the on-device and cloud parameters to Firebase AI Logic. [Source](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/adapters/web/firebase-port.mjs#L165-L168).

```js
    return model=firebaseAi.getGenerativeModel(ai,{
     mode,inCloudParams:{model:r.modelProfile.cloudModel??(r.mode==='only_on_device'?'memoed-unused-local-only':null),generationConfig:config},
     onDeviceParams:{createOptions,promptOptions:{responseConstraint:content.schema,signal:bounded}}
    });
```

The Android port uses the SDK’s typed plan path. iOS uses Apple Foundation Models on-device and Firebase’s Gemini adapter for the cloud path. [Apple model port](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/adapters/swift/sdk/Sources/MemoedFirebase/NativeAppleModels.swift#L50-L81). The iPhone tests exercised those paths separately. [Android typed plan code](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/android/app/src/main/kotlin/co/twoweeks/memoed/QuestionTextSdk.kt#L179-L220) · [iPhone run scope](docs/evidence/README.md#ios).

| Firebase product | Role in Memoed | Code |
| --- | --- | --- |
| AI Logic | Runs the configured Gemini request and reports its inference source. | [Web SDK call and receipt](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/adapters/web/firebase-port.mjs#L211-L235) |
| App Check | Attests the app. Authority verifies the token before admitting a cloud request. | [Authority token check](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/server/src/auth.mjs#L69-L86) |
| Authentication | Signs users into the Cloud Companion with Google. | [Cloud sign-in](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/src/cloud-main.ts#L150-L169) |
| Firestore | Persists Authority state, including scope and attempt records, in transactions. | [Authority store](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/server/src/firestore-store.mjs#L52-L75) |
| Hosting | Serves the separate local and cloud Companion documents with their response policies. | [Hosting configuration](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/firebase.json#L2-L28) |

The prepared-Gemma-4 ZIP run made one local prompt and reopened the same passage. The returned model version and raw SDK response were not recorded. The post-answer Broker read reused the original page without a reload, so freshness was not independently verified. The separate public web demo also returned a local answer and reopened its own original. [Chrome run evidence and limits](docs/evidence/README.md#chrome).

In the Chrome `ONLY_ON_DEVICE` path, the saved passage stays on-device during generation. Consented media extraction is separate from answering a question about reading, and iOS Debug requires a separate opt-in for matching original text. [Media and question runs](docs/evidence/README.md#what-ran) · [iOS Debug setup](apps/ios/README.md#cloud-question-route-debug-only).

## Why a shared Rust Core

- **One engine, platform bindings.** Android calls Rust through JNI, iOS through the Swift native binding, and Chrome through WebAssembly. Each host owns its interface and SDK calls. [Android JNI](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/android/app/build.gradle.kts#L39-L65) · [Swift native binding](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/adapters/swift/MemoedNative.swift#L1-L13) · [Chrome Core binding](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/src/chrome-goal-run.ts#L74-L96)
- **Validate citations and visit claims.** Core checks the source revisions and citations that a question actually read. The current source record determines whether a visit is confirmed. When read records conflict, Core keeps the relevant originals available to check. [Answer validation](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/answers.rs#L31-L122) · [Conflicting sources](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/workflow.rs#L2591-L2624)
- **Return checked explanations.** Core checks explanation text and evidence IDs against the allowed source-backed lines. The Chrome Companion returns only checked explanations to the extension. In the recorded Android hybrid run, Nano 4 produced a typed plan and Memoed assembled the displayed answer. [Explanation validation](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/explain.rs#L1518-L1538) · [Chrome return](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/src/chrome-goal-run.ts#L133-L148) · [Android run](docs/evidence/README.md#android-chose-its-on-device-model)
- **Share task contracts and route policy.** Rust defines task instructions, schemas, and validation. SDK adapters bind them for the platform, including a distinct prompt version for Android typed plans. Consent, readiness, and input eligibility govern the modes each host can use. Cloud AI, sync and share are separate scope flags, and a run that uses the cloud without the Cloud AI flag is recorded as a violation, never as success. [Scope flags](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/types.rs#L26-L37) · [Task contracts](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/request.rs#L1-L45) · [Route policy](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/policy.rs#L435-L488)
- **Bound attempts and recover from interruptions.** Core accounts for reserved attempts. The web runtime applies stored outcomes. If an SDK claim has no recorded outcome and its owner’s lock is free, Companion records an unknown outcome and avoids reissuing that effect. [Attempt ledger](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/ledger.rs#L30-L96) · [Journal recovery](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/src/local-run.ts#L123-L167)
- **Track the choices a correction affects.** Preparation selections hold their source revisions. The Android review UI exposes affected choices, and the Carmel walkthrough shows one marked dawn choice with the original wording and parking choice preserved. [Preparation dependency](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/prepare.rs#L85-L102) · [Android review](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/android/app/src/main/kotlin/co/twoweeks/memoed/PreparationView.kt#L735-L751) · [Observed correction](docs/evidence/demo.md#search-and-original-access)

The [tracked Rust files under `crates/`](https://github.com/Two-Weeks-Team/memoed.app/tree/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates) comprise about 42,000 physical lines, including comments, blank lines, and tests, with 514 `#[test]` declarations. Run them from the repository root with `cargo test --workspace --locked`. [Core checks and platform tests](docs/build/README.md#core-checks)

<a href="docs/assets/product/shared-core-video-diagram.webp"><img src="docs/assets/product/shared-core-video-diagram.webp" alt="Presentation diagram connecting Android, iOS and Chrome to the shared Rust Core, with on-device and opt-in cloud routes below it."></a>

*01:55 · Presentation diagram of the shared Core and its local and cloud routes.* The budgets and crash recovery rules govern app execution. Provider charges follow the provider’s terms. [Full-size diagram](docs/assets/product/shared-core-video-diagram.webp)

## Try it now

| Start here | What you can try |
| --- | --- |
| **Android** [APK setup](docs/user/getting-started.md#android) | Local capture and original lookup in the ARM64 preview APK. The APK ships without Firebase. AI requires a separately configured Debug build. Installation and first launch were checked on an Android 16 emulator. [Device runs and SDK code](docs/evidence/README.md#android) |
| **iOS** [Source and simulator build](apps/ios/README.md#build-for-an-ios-simulator) | Build the local library and preparation flow from source. Sign with your own development provisioning for an iPhone. There is no downloadable IPA. [Simulator and configured iPhone runs](docs/evidence/README.md#ios) |
| **Chrome on-device** [Public ZIP walkthrough](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/demo#public-chrome-zip-walkthrough) | Save reading and reopen its highlighted original. Answers need supported desktop Chrome and a ready English model. The ZIP answered in a fresh Chrome 158 profile without Google sign-in. [Model and run evidence](docs/evidence/README.md#chrome) |
| **Chrome Cloud preview** [Setup and access conditions](docs/user/getting-started.md#chrome-cloud-preview) | The separate ZIP opens the consent screen. Cloud access depends on eligible sign-in, App Check, enrollment and consent. New-user sign-in and Cloud generation were unverified. |

The [Coastal journeys verification](docs/evidence/demo.md) documents an earlier browser run of search across 170 records, reopening originals, and corrections. Use the [local setup](docs/demo/README.md#run-coastal-journeys-in-your-browser) to repeat that room workflow.

Start with the [Chrome Carmel walkthrough](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/demo#public-chrome-zip-walkthrough) or the [mobile preparation and correction walkthrough](docs/demo/README.md#check-what-a-correction-changes). For model access, follow the [Android configured Debug](docs/user/getting-started.md#android), [iOS source and signing](docs/user/getting-started.md#ios), or [Chrome model setup](docs/user/getting-started.md#chrome-extension-and-companion). [Chrome Cloud preview and access requirements](docs/user/getting-started.md#chrome-cloud-preview). The [v0.1.0 release](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) provides the Android APK and Chrome ZIPs. [Build from source](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/build).

## What we learned

- **Check readiness for the question’s language.** A supported browser can still need a model download or lack support for that input and output language. The local Chrome port rechecks availability with the same language options immediately before generation. [Local availability guard](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/adapters/web/firebase-port.mjs#L193-L208)
- **Ask consent for token counting as well as generation.** In the configured Chrome hybrid route, Core keeps `PREFER_ON_DEVICE` for a ready, eligible local path or an eligible missing API. It can narrow other cloud-eligible requests to `ONLY_IN_CLOUD`. Firebase can count tokens in the cloud even when the answer is generated on-device. [Core policy](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/policy.rs#L475-L488) · [Token measurement](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/adapters/web/firebase-port.mjs#L180-L188) · [Consent copy](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/apps/companion/cloud.html#L29-L43)
- **Share a session interface while keeping provider paths explicit.** iOS uses the same session interface for the Apple model and Firebase’s Gemini adapter. Separate device runs distinguish local availability from cloud authorization. [Apple model port](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/adapters/swift/sdk/Sources/MemoedFirebase/NativeAppleModels.swift#L59-L94) · [iPhone evidence](docs/evidence/README.md#ios)
- **Keep corrections traceable to their source.** Separating the original, its interpretation, and the correction keeps the source available. Binding choices to source revisions lets a dawn correction flag only the affected choice and leaves the parking choice in place. [Preparation dependency](https://github.com/Two-Weeks-Team/memoed.app/blob/7e59fc55d83ffe0fe81db4ee4f9b9353c57e5ea1/crates/memoed-core/src/runtime/prepare.rs#L85-L102) · [Observed correction](docs/evidence/demo.md#search-and-original-access)

## Why we built it

Memoed is for people who travel often and draw on their own records and saved reading when planning a return.

In a 2001 observational study of how people saved web information, participants used several tools, and many participants' browser bookmarks gave them little context or reminder of why a page mattered. [Jones, Bruce and Dumais, CIKM 2001, in the author’s bibliography](https://faculty.washington.edu/williamj/publications.htm)

A 2003 study brought previously seen personal information into one search index and found that time and people helped users retrieve it. [Dumais et al., SIGIR 2003](https://cutrell.org/papers/SISCore-SIGIR2003.pdf)

For the next trip, Memoed distinguishes personal notes from saved reading and takes you back to the source. A correction flags the affected preparation choice. Supported, configured builds can answer eligible questions on-device.

You’re returning to Carmel and choosing where to walk at dawn and where to stay. A guide, a dawn note, and a parking note can all sound like trip memories when they turn up together. Here’s how checking the sources changes your preparation.

| Decision | Before → after checking |
| --- | --- |
| Beach stop | A guide sounds like a visit → Open the guide and keep the beach as a reading suggestion. |
| Dawn route | “Try the south end” → Adding “past the tide pools” flags the selection for review. Reopen the original for the earlier wording. |
| Where to stay | Avoid the inn’s parking → The parking selection stays in the plan while you review dawn. |

[Carmel guide question](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/demo#public-chrome-zip-walkthrough) · [Mobile correction walkthrough](docs/demo/README.md#check-what-a-correction-changes)

## Challenges

**Preserving what a correction changes.** Editing a transcription can make a previous preparation selection stale even though the source recording remains valid. The app stores the correction separately and tracks the revision each selection used. A user can review the affected selection while keeping access to the source.

**Keeping conflicting evidence visible.** A question about records that disagree can have useful sources outside the answer's primary focus. The Core was updated to retain sources it actually read when they form part of that disagreement. The app can show why the records differ and let the user inspect them.

**Keeping search useful when a model is unavailable.** Model access depends on the host and the model's readiness. The Chrome extension can still return a scoped extract and open its source when the Companion cannot generate. The interface keeps evidence retrieval separate from an AI answer.

## What's next

- Verify the Cloud path for a new visitor, including Google sign-in, production App Check, enrollment, and generation. [Cloud preview conditions](docs/user/getting-started.md#chrome-cloud-preview)
- In future model runs, record the response model version when exposed by the SDK and independently refresh the post-answer Broker view. [Current Chrome evidence limits](docs/evidence/README.md#chrome)
- Evaluate an iOS distribution path. The current preview uses source and your own development signing. [iOS setup](docs/user/getting-started.md#ios)
- Observe new visitors doing the same Carmel task. Check whether they can reopen the source when a model is unavailable and find the affected choice after a correction. [Carmel browser walkthrough](docs/demo/README.md#browser-walkthrough)

## Built with

| Technology | Role |
| --- | --- |
| Rust and WebAssembly | Shared source, policy and output validation across hosts |
| Swift and Kotlin | Native capture, library, preparation and platform integration |
| TypeScript and Manifest V3 | Chrome extension and document Companion |
| Firebase AI Logic and App Check | Supported Gemini inference paths and cloud request verification |
| Node.js and Docker | Packaging and running the Memoed authority |

## Evidence and limits

All 20 keyword retrieval tasks in local Wrangler candidate `2e58dce` with Chrome 158 returned the expected originals, omitted the listed wrong sources and matched saved file hashes. The dawn correction flagged only the linked preparation choice. [Local search, original access and correction checks](docs/evidence/demo.md#search-and-original-access).

[Demo walkthrough](docs/demo/README.md) · [Release evidence](docs/evidence/README.md) · [Development history](docs/development-history.md)

### A Carmel question you can verify

In a separate v0.1.0 Chrome trial without Google sign-in, we asked “What does the saved Carmel Beach guide say about morning walks?” The on-device model returned this answer.

> Reference with no confirmed visit: Carmel Beach is a scenic white-sand cove along Scenic Road, known for morning walks.

**Open original** reopened the saved guide and highlighted the same paragraph. You can check the wording yourself and see where the recommendation came from. [Original guide](https://memoed.app/samples/carmel-guide) · [Release receipt](https://github.com/Two-Weeks-Team/memoed.app/releases/download/v0.1.0/source-preview-manifest.json) · [Observation and source code](docs/evidence/README.md#chrome)

**Video scenes in the screenshots above.** *00:24* Chrome saves the Gyeongpo article as reading with a link to its highlighted source ([save and reopen the Carmel sample](https://github.com/Two-Weeks-Team/memoed.app/tree/main/docs/demo#public-chrome-zip-walkthrough)). *01:14* Android search offers View original and Add to preparation ([reopened Fold8 recording](docs/evidence/README.md#product-screens)). *00:47* iOS selects trip notes to bring along ([preparation walkthrough](docs/demo/README.md#check-what-a-correction-changes)).

<p>
  <img src="docs/assets/product/video-question-source-choices.webp" align="top" width="370" alt="Presentation illustration alongside the question: a roadside photo, your own Carmel words, and a saved article are shown as three distinct kinds of evidence.">
  <img src="docs/assets/product/ios-video-original-sheet.webp" align="top" width="370" alt="The iOS Original sheet for an imported video offers Open video.">
</p>

*00:37 · Presentation illustration. A roadside photo, your words, and saved reading carry different evidence. 00:43 · The iOS Original sheet offers Open video for the imported clip.* [iOS original access observations](docs/evidence/README.md#ios)

<img src="docs/assets/product/android-preparation-needs-review.webp" width="710" alt="On an Android emulator running the English v0.1.0 preview, the corrected dawn note shows Needs review, Review &amp; update, and View original.">

*Android v0.1.0 on an emulator. Correcting the dawn note marks only that selection **Needs review**. **View original** reopens the earlier wording, and the parking selection stays in the plan.* [Correction walkthrough](docs/demo/README.md#check-what-a-correction-changes)

## License

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Working with the source](CONTRIBUTING.md) · [Security](SECURITY.md)
