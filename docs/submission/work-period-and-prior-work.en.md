# Work completed during the hackathon and prior work

Draft as of November 26, 2026. This text must be matched to the final submission build and its evidence before submission.

## What we built during the submission period

During the #BuildHybridAI 2026 submission period, we built Memoed's current shared execution core and its iOS, Android, Chrome web companion and Chrome extension integrations. The current implementation repository began on November 12, 2026, after the submission period opened on November 11 at 1:30 p.m. Pacific Time. Its initial commits also imported earlier code, research and specifications, disclosed below; those commit dates do not establish when the imported material was created.

The work includes:

- A Rust core that chooses permitted inference routes, limits attempts and validates model output against source revisions and the current consent scope.
- Protected local records and original-media anchors, with separate representations for original evidence, generated interpretations and user corrections.
- Mobile and Chrome journeys for capturing a record, asking a question, opening the cited original, preparing a next step and applying a correction.
- Firebase AI Logic integrations, App Check integration, and server-authorized cloud requests with device-bound receipts and cancellation and revocation controls.
- Preparation, briefing, source correction, optional synchronization and export flows, supported by synthetic fixtures and reproducible component and application tests.
- Work to replace Android's direct ML Kit generation with Firebase AI Logic and to add a consented Firebase web PREFER_ON_DEVICE route. Final device and browser results, model versions and any remaining limits belong in the submission manifest.

These implementation and test results do not establish completed formal participant studies or unrestricted production readiness. We will identify unrun device cases, formal human tasks, independent answer evaluation and formal performance or accessibility acceptance in the final evidence and limitations list. The final video and description will use only behavior demonstrated by the submitted build.

## Pre-existing work and third-party components

Memoed builds on earlier iOS Lab code and product exploration, including experimental apps, benchmark programs, source tools and measurement records. Some measurements date to November 10–11, before the submission period opened. The November 12 import also brought in earlier research, product specifications, architecture and validation documents. The date of an import does not establish when that material was created.

The earlier experiments informed the product. Their benchmark observations describe the hardware, software and input used at that time. The [development history](../development-history.md) traces the changes made during the submission period, and the [product verification records](../evidence/README.md) describe later device and browser runs.

The current application also uses third-party tools and libraries, including Firebase AI Logic, platform SDKs, Rust and its dependencies, and the Android and web build toolchains. Their versions and license observations are recorded in the dependency receipt; applicable licenses and notices must accompany the public submission package. AI coding assistants were used during development and review.

## Finalization

Before submission, replace this draft notice with the final build identifier and the work summary's cutoff date, reconcile the summary with the public source package and tested surfaces, and attach the explicit NOT_RUN and known-limitations list. Preparing this document does not create a public repository, upload a video or submit the project.

Requirement reference: [Official rules, submission requirements](https://firebasehybridaihackathon.devpost.com/rules).
