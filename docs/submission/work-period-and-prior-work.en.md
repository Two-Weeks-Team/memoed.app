# Work completed during the hackathon and prior work

This disclosure covers the Memoed product source frozen on November 28, 2026, Korea Standard Time. The implementation repository began on November 12 KST, after the submission period opened on November 11 at 1:30 p.m. Pacific Time. [Official rules](https://firebasehybridaihackathon.devpost.com/rules)

## What we built during the submission period

- We built the shared Rust Core to validate answers against source revisions, enforce consent and bound inference attempts. Mobile records keep original media, extracted interpretations and user corrections separate. A correction flags the affected preparation selections for review.
- We implemented capture, retrieval and preparation in the iOS and Android apps. The Chrome extension saves and searches reading passages, reopens their originals and can hand a question to a configured Companion.
- We integrated Firebase AI Logic for supported Android and Chrome model paths, and for cloud questions on configured iOS Debug builds. The iOS on-device path uses Apple Foundation Models. Configured cloud paths use App Check, server authorization and explicit purpose consent.

## Pre-existing work and third-party components

The November 12 import into the original development repository included earlier iOS Lab experimental apps, benchmark programs, source tools, research, specifications and measurement records. The measurements include runs dated November 10–11, before the submission period opened. The import date records when the material entered the repository. The earlier experiments informed the current product, and their measurements apply to the hardware, software and inputs used at the time. The [development history](../development-history.md) covers the work retained in this source repository.

The project uses third-party libraries and tools, including Firebase AI Logic, platform SDKs, Rust crates and the Android and web build toolchains. The tracked lockfiles record dependency versions. External components retain their applicable license terms. We used AI coding assistants during development and review. [Third-party notices](../../THIRD_PARTY_NOTICES.md) · [Project license](../../LICENSE)

## Source, verification and limits

The original integration run passed nine jobs and timed out in the macOS job before iOS unit tests started. Later iOS UI checks did not run. A separate iOS diagnostic run passed 101 unit tests. The earlier Chrome source preview loaded and reopened a saved passage in an isolated Chromium profile. Other recorded AI results came from separately configured device and browser runs. The v0.1.0 on-device Chrome ZIP later answered the Carmel question in a fresh Google Chrome profile without sign-in and reopened the highlighted passage. The signed Android preview was installed on an ARM64 Android 16 emulator. Android physical installation of that APK, updates over earlier installations, and iOS distribution remain unverified. [Product verification records](../evidence/README.md#match-the-build-you-install) · [Platform and installation requirements](../user/getting-started.md)

The release manifest and checksums identify the source commit, package files and verification scope for each prepared archive. Build requirements and commands are documented by platform. [Release manifests and checksums](https://github.com/Two-Weeks-Team/memoed.app/releases) · [Build from source](../build/README.md)
