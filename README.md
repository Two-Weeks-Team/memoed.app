<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/hero-banner-light.svg" />
  <img alt="Memoed — Say it once. Prove it later. Powered by Firebase AI Logic" src="docs/assets/readme/hero-banner-light.svg" width="100%" />
</picture>

<br />

<p>
  <a href="#powered-by-firebase-ai-logic"><img src="docs/assets/badges/firebase-ai-logic.svg" height="24" alt="Powered by Firebase AI Logic" /></a>
  <a href="https://firebasehybridaihackathon.devpost.com/rules"><img src="docs/assets/badges/build-hybrid-ai.svg" height="24" alt="#BuildHybridAI 2026" /></a>
  <a href="#platform-hybrid-matrix"><img src="docs/assets/badges/on-device-first.svg" height="24" alt="On-Device: Gemini Nano + Apple FM" /></a>
  <a href="#one-shared-rust-core-memoed-core-mit"><img src="docs/assets/badges/rust-core.svg" height="24" alt="Rust Core: 514 tests" /></a>
  <a href="https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0"><img src="docs/assets/badges/v0.1.0-preview.svg" height="24" alt="Release v0.1.0" /></a>
  <a href="LICENSE"><img src="docs/assets/badges/mit-license.svg" height="24" alt="MIT License" /></a>
</p>

<p>
  <strong>Memoed keeps what you lived apart from what you only read — proving every answer against your original.</strong><br />
  Built for <strong>#BuildHybridAI 2026</strong> across Android, iOS, Chrome, and Web.
</p>

<p>
  <a href="https://youtu.be/QgEnE1_rjAY"><strong>▶ Watch 2:50 4K Demo</strong></a> &nbsp;·&nbsp;
  <a href="https://memoed.app/"><strong>memoed.app</strong></a> &nbsp;·&nbsp;
  <a href="https://memoed.app/workspace/?view=capture"><strong>Preview</strong></a> &nbsp;·&nbsp;
  <a href="https://memoed.app/for-judge/"><strong>For Judges</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0"><strong>v0.1.0 Releases</strong></a>
</p>

<p>
  <sub>
    <a href="https://firebasehybridaihackathon.devpost.com/rules">Official rules</a> ·
    <a href="docs/submission/work-period-and-prior-work.en.md">Work period &amp; prior work</a> ·
    <a href="#try-it-now">Install &amp; build</a> ·
    <a href="docs/evidence/README.md">Verification evidence</a>
  </sub>
</p>

</div>

---

## Official 2:50 4K Demo Film

<div align="center">
  <a href="https://youtu.be/QgEnE1_rjAY">
    <img src="docs/assets/readme/hero-film-card.webp" width="100%" alt="Watch the 2:50 4K Memoed demo film on YouTube — built on Firebase AI Logic to prove every answer." />
  </a>
  <p><sub>Every app screen in the film is real, working code across Android, iOS, Chrome Extension, and Web. <a href="https://youtu.be/QgEnE1_rjAY">Watch on YouTube (4K) ↗</a></sub></p>
</div>

---

## Powered by Firebase AI Logic

Memoed uses **Firebase AI Logic** to keep private personal memories on-device by default while offering an explicit, attested cloud fallback only when you ask for it:

- **On-device first.** A ready local model answers directly from your saved passage. Chrome's `ONLY_ON_DEVICE` and ready `PREFER_ON_DEVICE` paths keep both the question and passage on your device (`cloudRequests: 0`).
- **Cloud only with explicit consent.** On an eligible Chrome hybrid route, Firebase AI Logic can fall back to Gemini in the cloud. Memoed displays the exact question and saved passage before asking permission for cloud token counting or generation. ([Recorded Firebase AI Logic runs](docs/evidence/README.md#recorded-firebase-hybrid-runs))

### Live SDK Proof — On-Device (`cloudRequests: 0`) & Consented Cloud Escalation

<a href="docs/assets/readme/proof-nano-sdk.webp">
  <img src="docs/assets/readme/proof-nano-sdk.webp" width="100%" alt="Real Chrome Built-in AI and Firebase AI Logic SDK harness proof showing prefer_on_device routing, on_device Gemini Nano inferenceSource, and cloudRequests: 0." />
</a>

<sub><em>Real Chrome 158 harness output (<code>bc3653b8</code>): Firebase AI Logic <code>PREFER_ON_DEVICE</code> resolves locally on Gemini Nano with <code>inferenceSource: "on_device"</code> and <code>cloudRequests: 0</code>.</em> <a href="docs/evidence/README.md#chrome">Chrome run evidence</a></sub>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/assets/product/chrome-cloud-preview-consent.png">
        <img src="docs/assets/product/chrome-cloud-preview-consent.png" width="100%" alt="Chrome Cloud preview consent screen showing the Carmel Beach question, saved reading passage, and explicit two-checkbox consent before sending to Gemini." />
      </a>
      <br />
      <sub><strong>1. Explicit 2-step consent.</strong> Shows the exact question and saved Carmel passage before cloud token counting or generation. <a href="docs/user/getting-started.md#chrome-cloud-preview">Cloud preview access</a></sub>
    </td>
    <td width="50%" valign="top">
      <a href="docs/assets/readme/proof-cloud-gemini.webp">
        <img src="docs/assets/readme/proof-cloud-gemini.webp" width="100%" alt="Live Firebase AI Logic cloud escalation trace with reCAPTCHA Enterprise App Check, Gemini 3.5 Flash-Lite provenance, and grounded Side Panel answer." />
      </a>
      <br />
      <sub><strong>2. App Check + grounded Gemini answer.</strong> Live trace showing <code>prefer_on_device</code> fallback, reCAPTCHA Enterprise App Check, and verified citations in the Side Panel. <a href="docs/evidence/README.md#recorded-firebase-hybrid-runs">Recorded hybrid runs</a></sub>
    </td>
  </tr>
</table>

### Platform Hybrid Matrix

| Platform | On-Device / Cloud Model | SDK & Recorded Route |
| --- | --- | --- |
| **Android** | Gemini Nano 4 / configured Gemini cloud | Firebase AI Logic `18.2.0` + on-device `16.0.0-beta08`. **`PREFER_ON_DEVICE`**, **local 1 / cloud 0**. |
| **iOS** | Apple Foundation Models (`iOS 27+`) / Gemini 3.5 Flash-Lite | Firebase Apple SDK `13.2.0` for cloud. Separate **local-only** device and **cloud-only** Debug runs. |
| **Chrome** | Chrome-managed Gemini Nano / Gemini 3.5 Flash-Lite | Firebase Web `13.3.0` + AI Logic `3.1.0`. **`PREFER_ON_DEVICE`**, **local 0 / cloud 1** (forced API absence rehearsal) + **local-only** ZIP run. |
| **Web** | Chrome Built-in AI (`Prompt API`) · Local WASM Core | Client-side Rust/WASM workspace at [`memoed.app/workspace/`](https://memoed.app/workspace/?view=capture) with on-device Q&A when the English model is ready. |

### Five Firebase Products Working Together

| Firebase Product | Role in Memoed | Implementation |
| --- | --- | --- |
| **Firebase AI Logic** | Executes configured on-device / cloud Gemini requests and reports inference provenance (`on_device` vs `in_cloud`). | [Web SDK call & receipt](adapters/web/firebase-port.mjs#L211-L235) |
| **Firebase App Check** | Attests the client application; Memoed Authority verifies the token before admitting any cloud request. | [Authority token check](server/src/auth.mjs#L69-L86) |
| **Firebase Authentication** | Signs eligible users into the Cloud Companion with Google. | [Cloud sign-in](apps/companion/src/cloud-main.ts#L150-L169) |
| **Cloud Firestore** | Persists Authority state, including scope flags and attempt ledger records, inside atomic transactions. | [Authority store](server/src/firestore-store.mjs#L52-L75) |
| **Firebase Hosting** | Serves the separate local (`ONLY_ON_DEVICE`) and cloud Companion documents with distinct response/CSP policies. | [Hosting configuration](apps/companion/firebase.json#L2-L28) |

### Hybrid Routing Flow & Production SDK Port

The configured Chrome Cloud Companion displays the question and saved passage before sending. A hybrid question requires explicit consent and the on-device preference; sign-in, App Check, enrollment, and Authority permission still apply. The separate on-device Companion for the public ZIP runs `ONLY_ON_DEVICE` under a [no-cloud document policy](apps/companion/firebase.json#L15-L19). **Find evidence** and **Open original** always work independently of model access. ([Consent control](apps/companion/src/cloud-main.ts#L239-L257) · [Chrome local route](apps/companion/src/chrome-goal-run.ts#L97-L107))

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontFamily": "-apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif", "fontSize": "15px", "primaryColor": "#ffffff", "primaryBorderColor": "#D0D7DE", "primaryTextColor": "#1F2328", "lineColor": "#6E7781", "edgeLabelBackground": "#ffffff", "clusterBkg": "#F6F8FA", "clusterBorder": "#D0D7DE"}, "flowchart": {"curve": "stepAfter", "nodeSpacing": 70, "rankSpacing": 45, "padding": 18}}}%%
flowchart TD
    subgraph card[" "]
        A("<b>Consented Chrome hybrid question</b>") --> B("Sign-in, App Check, enrollment")
        B --> C("Authority scope and lease")
        C --> D{"<b>Core selects mode</b>"}
        D -->|"Ready or API absent, if eligible"| E("PREFER_ON_DEVICE")
        D -->|"Other cloud-eligible requests"| F("ONLY_IN_CLOUD")
        E --> G("Valid reservation and SDK claim → Firebase AI Logic")
        F --> G
        G --> H("<b>Verify provenance and return a checked answer</b>")
    end
    classDef step fill:#ffffff,stroke:#D0D7DE,stroke-width:1.5px,color:#1F2328
    classDef decide fill:#ffffff,stroke:#8C959F,stroke-width:1.5px,color:#1F2328
    classDef device fill:#EDF6EE,stroke:#2F6B3F,stroke-width:2px,color:#2F5D3A,font-family:ui-monospace,SFMono-Regular,Menlo,monospace,font-weight:bold
    classDef cloud fill:#FBF3E4,stroke:#C07A2C,stroke-width:2px,color:#8A4B10,font-family:ui-monospace,SFMono-Regular,Menlo,monospace,font-weight:bold
    classDef answer fill:#1B2420,stroke:#2F6B3F,stroke-width:2px,color:#ffffff
    class A,B,C,G step
    class D decide
    class E device
    class F cloud
    class H answer
    style card fill:#F6F8FA,stroke:#D0D7DE,stroke-width:1px
    linkStyle 0,1,2,5,6,7 stroke:#6E7781,stroke-width:1.5px
    linkStyle 3 stroke:#2F6B3F,stroke-width:2px
    linkStyle 4 stroke:#C07A2C,stroke-width:2px
```

If the local Prompt API is absent and the request meets fallback rules, Core keeps `PREFER_ON_DEVICE` so the pinned Web SDK takes its cloud branch. When the API exists but the model is unready or input is ineligible for the device, Core selects `ONLY_IN_CLOUD` if cloud checks pass. ([Core mode selection](crates/memoed-core/src/runtime/policy.rs#L435-L488) · [SDK fallback eligibility](crates/memoed-core/src/runtime/policy.rs#L340-L352) · [Scope & lease](apps/companion/src/cloud/cloud-goal-run.ts#L181-L204) · [Reservation & claim](apps/companion/src/cloud/cloud-goal-run.ts#L223-L260) · [Result verification](apps/companion/src/cloud/cloud-goal-run.ts#L262-L275))

Production excerpt from the Web SDK port ([`adapters/web/firebase-port.mjs#L165-L168`](adapters/web/firebase-port.mjs#L165-L168)) — Core supplies the mode and the port binds on-device and cloud parameters to Firebase AI Logic:

```js
    return model=firebaseAi.getGenerativeModel(ai,{
     mode,inCloudParams:{model:r.modelProfile.cloudModel??(r.mode==='only_on_device'?'memoed-unused-local-only':null),generationConfig:config},
     onDeviceParams:{createOptions,promptOptions:{responseConstraint:content.schema,signal:bounded}}
    });
```

Android uses the SDK's typed plan path ([`QuestionTextSdk.kt`](apps/android/app/src/main/kotlin/co/twoweeks/memoed/QuestionTextSdk.kt#L179-L220)). iOS uses Apple Foundation Models on-device and Firebase's Gemini adapter for cloud ([`NativeAppleModels.swift`](adapters/swift/sdk/Sources/MemoedFirebase/NativeAppleModels.swift#L50-L81) · [iPhone run scope](docs/evidence/README.md#ios)).

<details>
<summary><strong>Recorded run scope &amp; honest cloud / device verification limits</strong></summary>

<br />

- **Android & Chrome `PREFER_ON_DEVICE` counts:** The configured Android Debug APK ran a Gemini Nano 4 typed plan (`local 1 / cloud 0`), and Memoed assembled the displayed answer from verified originals. The enrolled Chrome rehearsal used a private App Check debug provider with forced Prompt API absence (`--disable-features=AIPromptAPI`) (`local 0 / cloud 1`); its returned cloud model SKU was not independently verified. ([Recorded hybrid runs](docs/evidence/README.md#recorded-firebase-hybrid-runs))
- **iPhone separate paths:** iPhone verification exercised `ONLY_ON_DEVICE` (Apple Foundation Models on iOS 27+) and `ONLY_IN_CLOUD` (Firebase Apple SDK 13.2.0 Debug) separately. ([Separate iPhone runs](docs/evidence/README.md#ios))
- **Prepared Gemma-4 Chrome ZIP run:** Made one local prompt without Google sign-in and reopened the exact highlighted passage. The returned model version and raw SDK response were not recorded, and the post-answer Broker read reused the original page without a reload, so freshness was not independently verified. The separate public web demo also returned a local answer and reopened its own original. ([Chrome run evidence & limits](docs/evidence/README.md#chrome))
- **Public distribution & cloud onboarding bounds:** The public Android preview APK ships without Firebase (AI requires a separately configured Debug build). iOS is provided as source requiring your own development signing (no downloadable IPA). The Chrome on-device ZIP requires supported desktop Chrome with a ready English model. New Chrome Cloud-user sign-in and cloud generation remain unverified for external accounts. ([Setup & support](docs/user/getting-started.md))
- **Data boundary precision:** In Chrome's `ONLY_ON_DEVICE` route, the saved passage stays on-device during generation. Consented media extraction is separate from answering a question about saved reading, and iOS Debug requires a separate opt-in for matching original text. ([Media & question runs](docs/evidence/README.md#what-ran) · [iOS Debug setup](apps/ios/README.md#cloud-question-route-debug-only))

</details>

---

## How Memoed Works Across 4 Surfaces

### Chrome MV3 Extension & Side Panel

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/assets/readme/chrome-save-clean.webp">
        <img src="docs/assets/readme/chrome-save-clean.webp" width="100%" alt="Chrome context menu saving a highlighted passage from the Carmel Beach Guide directly to Memoed." />
      </a>
      <br />
      <sub><strong>1. Right-click "Save to Memoed".</strong> Clips the selected Carmel Beach Guide passage with its exact highlight anchor intact.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="docs/assets/readme/chrome-sidepanel-clean.webp">
        <img src="docs/assets/readme/chrome-sidepanel-clean.webp" width="100%" alt="Memoed Chrome Side Panel storing the Carmel Beach Guide clip explicitly under Saved reading, separate from confirmed visits." />
      </a>
      <br />
      <sub><strong>2. Separate "Saved reading" provenance.</strong> Reading clips stay strictly separate from lived visits (<em>Your record</em>), with one-click <strong>Open original</strong> and <strong>Locate passage</strong>.</sub>
    </td>
  </tr>
</table>

### iPhone & Android Real-Device Captures

<a href="docs/assets/readme/mobile-devices-showcase.webp">
  <img src="docs/assets/readme/mobile-devices-showcase.webp" width="100%" alt="Side-by-side real-device captures of iPhone iOS 27+ and Android Offline running Memoed on the Carmel this weekend preparation plan, showing selective Needs review flagging after a dawn note correction." />
</a>

<sub><em>Left: iPhone (iOS 27+, Swift native, Apple Foundation Models + Firebase AI Logic). Right: Android Offline (Kotlin + JNI, Gemini Nano 4) showing selective <code>Needs review</code> on only the corrected dawn note while the original wording and parking choice stay untouched.</em> <a href="docs/evidence/README.md#what-ran">Device run notes</a> · <a href="docs/demo/README.md#check-what-a-correction-changes">Correction walkthrough</a></sub>

### The 3-Step Workflow

1. **Save.** Capture a photo, voice recording, or note on mobile, or clip a highlighted web passage in Chrome. Memoed stores the unmodified original first.
2. **Check the source.** Verify at a glance whether an answer comes from a lived personal note (`Your record`) or clipped web text (`Saved reading`), then reopen the exact original.
3. **Prepare & correct.** Assemble notes into a trip plan (**Carmel this weekend**). Refining *"try the south end"* to *"past the tide pools"* flags only the dawn selection for review while keeping the earlier wording and parking choice intact.

> **A Carmel question you can verify:** In a v0.1.0 Chrome trial without Google sign-in, we asked *"What does the saved Carmel Beach guide say about morning walks?"* The on-device model replied:
>
> *"Reference with no confirmed visit: Carmel Beach is a scenic white-sand cove along Scenic Road, known for morning walks."*
>
> **Open original** reopened the saved guide and highlighted the exact paragraph. ([Original guide](https://memoed.app/samples/carmel-guide) · [Release receipt](https://github.com/Two-Weeks-Team/memoed.app/releases/download/v0.1.0/source-preview-manifest.json) · [Observation & code](docs/evidence/README.md#chrome))

---

## One Shared Rust Core (`memoed-core`, MIT)

<a href="docs/assets/readme/proof-rust-arch.webp">
  <img src="docs/assets/readme/proof-rust-arch.webp" width="100%" alt="Memoed Core system architecture diagram connecting iOS Swift, Android Kotlin JNI, Chrome Extension MV3 WASM, and Web Demo to the shared Rust engine and Firebase AI Logic hybrid router." />
</a>

<sub><em>One deterministic Rust core compiled for Swift C ABI, Android JNI, and WebAssembly. Budgets and crash recovery govern app execution; provider charges follow the provider's terms.</em></sub>

- **One engine, native bindings.** Android calls Rust via JNI, iOS via Swift native bindings, and Chrome/Web via WebAssembly. Each host owns its native UI and SDK calls. ([Android JNI](apps/android/app/build.gradle.kts#L39-L65) · [Swift native binding](adapters/swift/MemoedNative.swift#L1-L13) · [Chrome Core binding](apps/companion/src/chrome-goal-run.ts#L74-L96))
- **Validate citations and visit claims.** Core verifies the exact source revisions and citations read by a question. The current source record decides whether a visit is confirmed; conflicting sources stay visible to inspect. ([Answer validation](crates/memoed-core/src/runtime/answers.rs#L31-L122) · [Conflicting sources](crates/memoed-core/src/runtime/workflow.rs#L2591-L2624))
- **Return only checked explanations.** Core checks explanation text and evidence IDs against allowed source-backed lines before returning to the UI. On Android, Nano 4 produces a typed plan and Memoed assembles the displayed answer. ([Explanation validation](crates/memoed-core/src/runtime/explain.rs#L1518-L1538) · [Chrome return](apps/companion/src/chrome-goal-run.ts#L133-L148) · [Android run](docs/evidence/README.md#android-chose-its-on-device-model))
- **Share task contracts and fail-closed policy.** Rust defines prompts, schemas, validation, and separate `cloud_ai`, `sync`, and `share` scope flags. Any cloud call without `cloud_ai` consent is recorded as a policy violation, never as success. ([Scope flags](crates/memoed-core/src/runtime/types.rs#L26-L37) · [Task contracts](crates/memoed-core/src/runtime/request.rs#L1-L45) · [Route policy](crates/memoed-core/src/runtime/policy.rs#L435-L488))
- **Bound attempts and recover from crashes.** Core tracks reserved attempts in an idempotent attempt ledger. If an SDK claim lacks a recorded outcome after a restart, Companion records an unknown outcome instead of blindly reissuing the call. ([Attempt ledger](crates/memoed-core/src/runtime/ledger.rs#L30-L96) · [Journal recovery](apps/companion/src/local-run.ts#L123-L167))
- **Track exactly what a correction affects.** Preparation selections pin their source revisions so a dawn correction flags only that choice while preserving the original wording and unrelated selections. ([Preparation dependency](crates/memoed-core/src/runtime/prepare.rs#L85-L102) · [Android review UI](apps/android/app/src/main/kotlin/co/twoweeks/memoed/PreparationView.kt#L735-L751) · [Observed correction](docs/evidence/demo.md#search-and-original-access))

The tracked Rust files under [`crates/`](crates/) comprise **~42,000 physical lines** (including comments, blank lines, and tests) with **514 `#[test]`** declarations. Verify locally from the repo root:

```bash
cargo test --workspace --locked
```

See [Core checks and platform build instructions](docs/build/README.md#core-checks).

---

## Try It Now

> **Judge Access (`#BuildHybridAI 2026`)** — Open the [For Judges guide (`memoed.app/for-judge/`)](https://memoed.app/for-judge/) or enter through the private Devpost link and install the supplied Chrome extension. The live [Preview workspace](https://memoed.app/workspace/?view=capture) supports on-device questions when Chrome's English model is ready; cloud comparison in that workspace is pending. ([Judge setup](docs/user/getting-started.md#judge-access) · [Live verification status](docs/evidence/judge-access.md#live-verification))

| Surface | Quick Start | What You Can Try |
| --- | --- | --- |
| **Android APK** | [Android APK setup](docs/user/getting-started.md#android) · [v0.1.0 Release](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) | Local capture, search, preparation, and original lookup in the ARM64 preview APK (ships without Firebase; AI requires a configured Debug build). Verified on Android 16 emulator + device. ([Evidence](docs/evidence/README.md#android)) |
| **iOS Source** | [iOS simulator & device build](apps/ios/README.md#build-for-an-ios-simulator) · [`apps/ios/`](apps/ios/README.md) | Build the Swift native library and preparation flow from source with your own development signing (no downloadable IPA). ([Simulator & iPhone runs](docs/evidence/README.md#ios)) |
| **Chrome On-Device ZIP** | [Public ZIP walkthrough](docs/demo/README.md#public-chrome-zip-walkthrough) · [Model setup](docs/user/getting-started.md#chrome-extension-and-companion) | Save reading and reopen its highlighted original. On-device answers require supported desktop Chrome + a ready English model (verified in a fresh Chrome 158 profile without Google sign-in). ([Evidence](docs/evidence/README.md#chrome)) |
| **Chrome Cloud Preview & Web** | [Cloud preview setup](docs/user/getting-started.md#chrome-cloud-preview) · [Web Preview](https://memoed.app/workspace/?view=capture) | Inspect the 2-step consent screen in the separate Cloud ZIP or explore the local WASM web workspace. Cloud execution requires eligible sign-in, App Check, enrollment, and consent (new-user sign-in & generation remain unverified). |

**Guided walkthroughs:** [Chrome Carmel walkthrough](docs/demo/README.md#public-chrome-zip-walkthrough) · [Mobile correction walkthrough](docs/demo/README.md#check-what-a-correction-changes) · [Build from source](docs/build/README.md)

---

## Built With

| Technology | Role |
| --- | --- |
| **Rust & WebAssembly** | Shared source store, hybrid routing policy, citation & output validation across all hosts |
| **Swift & Kotlin** | Native capture, library, preparation UI, JNI / C ABI bridges, and platform AI SDK integration |
| **TypeScript & Manifest V3** | Chrome extension, Side Panel, and isolated local / cloud Companion documents |
| **Firebase AI Logic & App Check** | On-device & consented cloud Gemini inference paths, token attestation, Auth, Firestore, and Hosting |
| **Node.js & Docker** | Packaging and running the Memoed Authority service |

---

## Engineering Notes, Research & Evidence

<details>
<summary><strong>What we learned &amp; engineering challenges</strong></summary>

<br />

### Key Lessons

- **Check readiness for the question's language.** A supported browser can still require a model download or lack support for the requested input/output language. The local Chrome port rechecks availability with identical language options immediately before generation. ([Local availability guard](adapters/web/firebase-port.mjs#L193-L208))
- **Ask consent for token counting as well as generation.** In the configured Chrome hybrid route, Core keeps `PREFER_ON_DEVICE` for a ready local path or eligible missing API, and narrows other cloud-eligible requests to `ONLY_IN_CLOUD`. Firebase can count tokens in the cloud even when the answer is generated on-device — so Memoed discloses and requests consent for both. ([Core policy](crates/memoed-core/src/runtime/policy.rs#L475-L488) · [Token measurement](adapters/web/firebase-port.mjs#L180-L188) · [Consent copy](apps/companion/cloud.html#L29-L43))
- **Share a session interface while keeping provider paths explicit.** iOS uses a unified session interface across Apple Foundation Models and Firebase's Gemini adapter, while separate device runs cleanly distinguish local availability from cloud authorization. ([Apple model port](adapters/swift/sdk/Sources/MemoedFirebase/NativeAppleModels.swift#L59-L94) · [iPhone evidence](docs/evidence/README.md#ios))
- **Keep corrections traceable to their source.** Separating the unmodified original, its interpretation, and user corrections keeps history intact. Pinning preparation choices to source revisions lets a dawn edit flag only the affected choice while leaving the parking selection untouched. ([Preparation dependency](crates/memoed-core/src/runtime/prepare.rs#L85-L102) · [Observed correction](docs/evidence/demo.md#search-and-original-access))

### Engineering Challenges

- **Preserving what a correction changes.** Editing a transcription can stale an earlier preparation choice even though the source recording stays valid. Memoed stores corrections separately and tracks the source revision each selection relied on.
- **Keeping conflicting evidence visible.** When saved records disagree, secondary sources outside the primary answer still matter. Core retains every read source participating in a disagreement so the UI can surface why records differ.
- **Keeping search useful without a model.** Model availability varies by host and download state. Memoed keeps deterministic evidence retrieval (**Find evidence** and **Open original**) completely independent from AI generation.

</details>

<details>
<summary><strong>Why we built it — research background &amp; Carmel walkthrough</strong></summary>

<br />

Memoed is built for people who travel repeatedly and draw on both their own lived records and saved reading when planning a return.

- **Keeping Found Things Found (CIKM 2001):** In an observational study of web saving behavior, participants scattered notes across tools and browser bookmarks gave little context or reminder of why a page mattered. ([Jones, Bruce & Dumais, CIKM 2001](https://faculty.washington.edu/williamj/publications.htm))
- **Stuff I've Seen (SIGIR 2003):** Unifying previously seen personal information into a single searchable index showed that time and personal context dramatically aid retrieval. ([Dumais et al., SIGIR 2003](https://cutrell.org/papers/SISCore-SIGIR2003.pdf))

When returning to Carmel to choose a dawn walk and a place to stay, a travel guide, a dawn voice note, and a parking note can blur together. Checking each source changes your preparation:

| Decision | Before → After Checking the Source |
| --- | --- |
| **Beach stop** | A guide sounds like a lived visit → Open the guide and keep the beach explicitly tagged as a *Saved reading* suggestion. |
| **Dawn route** | *"Try the south end"* → Adding *"past the tide pools"* flags only the dawn selection **Needs review**. Reopen the original for the earlier wording. |
| **Where to stay** | Avoid the inn's parking → The parking selection stays valid in the plan while you review dawn. |

<p>
  <a href="docs/assets/product/android-preparation-needs-review.webp">
    <img src="docs/assets/product/android-preparation-needs-review.webp" width="640" alt="Android v0.1.0 preview showing the corrected Carmel dawn note marked Needs review with Review and update and View original actions." />
  </a>
</p>

<sub><em>Android v0.1.0 on an emulator: editing the dawn note marks only that selection <strong>Needs review</strong>. <strong>View original</strong> reopens the earlier wording while the parking selection remains active.</em> <a href="docs/demo/README.md#public-chrome-zip-walkthrough">Carmel guide question</a> · <a href="docs/demo/README.md#check-what-a-correction-changes">Mobile correction walkthrough</a></sub>

</details>

<details>
<summary><strong>Full evidence index, limits &amp; roadmap</strong></summary>

<br />

### Recorded Verification Receipts

- **20-task keyword retrieval & correction check:** All 20 keyword retrieval tasks in local Wrangler candidate `2e58dce` with Chrome 158 returned the expected originals, omitted the listed wrong sources, and matched saved file hashes. The dawn correction flagged only the linked preparation choice. ([Local search, original access & correction checks](docs/evidence/demo.md#search-and-original-access))
- **Coastal journeys browser verification:** Documents an earlier browser run of search across 170 records, reopening originals, and applying corrections. Repeat locally via [Run Coastal journeys in your browser](docs/demo/README.md#run-coastal-journeys-in-your-browser). ([Coastal journeys verification](docs/evidence/demo.md))
- **iOS original access:** Verified reopening photo and imported video originals via the native iOS Original sheet. ([iOS original access observations](docs/evidence/README.md#ios))

### What's Next

- Verify the Cloud path end-to-end for a brand-new external visitor (Google sign-in, production App Check, enrollment, and live generation). ([Cloud preview conditions](docs/user/getting-started.md#chrome-cloud-preview))
- Record returned cloud model versions whenever exposed by the SDK and independently reload the post-answer Broker view in future Chrome verification runs. ([Current Chrome evidence limits](docs/evidence/README.md#chrome))
- Evaluate a streamlined iOS distribution path beyond source builds with personal development signing. ([iOS setup](docs/user/getting-started.md#ios))
- Observe new visitors completing the Carmel task to confirm they can reopen originals when a model is unavailable and locate affected choices after a correction. ([Carmel browser walkthrough](docs/demo/README.md#browser-walkthrough))

### Documentation Index

- [Release Evidence Index](docs/evidence/README.md) · [Judge Access Live Verification](docs/evidence/judge-access.md#live-verification)
- [Demo Walkthroughs](docs/demo/README.md) · [Getting Started Guide](docs/user/getting-started.md)
- [Build & Core Checks](docs/build/README.md) · [Development History](docs/development-history.md)
- [Work Period & Prior Work Disclosure](docs/submission/work-period-and-prior-work.en.md)

</details>

---

## License

[MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)
