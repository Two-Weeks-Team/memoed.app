# Memoed

A personal memory agent connecting lived experiences and saved knowledge to evidence-based preparation.

Memoed separates what you experienced from what you read, links answers to their original media, and updates preparation when you correct a memory.

**#BuildHybridAI 2026 scope.** The hackathon submission covers iOS, Android, the Chrome web app (Companion) and the Chrome extension. Every AI inference goes through Firebase AI Logic: Gemini Nano 4 on device for Android and Chrome, Apple Foundation Models on device for iOS 27+, and cloud Gemini through Firebase AI Logic with user consent and App Check. macOS and Windows workspaces are post-hackathon (go-to-market) work and are not part of the submission.

## Explore the project

| Read in this order | Purpose |
|---|---|
| [Research](docs/research/README.md) | User problem, platform capabilities, official sources and model/cost choices |
| [Product](docs/product/README.md) | Memory capture, questions, original evidence and preparation |
| [Architecture](docs/architecture/README.md) | Sources, ContextSets, goals, permissions and corrections |
| [Decisions](docs/decisions/README.md) | Alternatives, selected contracts and open questions |
| [Rust common core](docs/rust-core/README.md) | Reusable decision engine, five-platform adapters, API contracts and executable fixtures |
| [Implementation](docs/implementation/README.md) | Schemas, modules, reproducible builds and integration boundaries |
| [Experiments](ios-lab/README.md) | Synthetic device studies, observed results and limitations |
| [Firebase workflows](scripts/firebase-live/README.md) | Guarded real SDK calls, persistence/correction workflows and Sprint 1 evidence |
| [Validation](docs/validation/README.md) | Counterexamples, evaluation protocols and reproducible checks |
| [Submission](docs/submission/README.md) | Requirements, English materials and judge access |

## Execution status

This repository contains research, design contracts and reproducible experiments. Experimental observations identify their actual SDK, model, device and input. Synthetic checks and planned acceptance targets are distinct from working product integrations.

The [product plan](docs/product/plan.md) and [73-page PDF](output/pdf/Memoed_Product_Plan.pdf) define the cross-platform experience, current technology contracts and acceptance gates. [Requirements coverage](docs/validation/product-coverage.md) and [UX acceptance](docs/validation/product-ux.md) distinguish documented designs from product execution. The interactive preview remains a separate deliverable; complete native applications for all target platforms are not yet verified.

[Sprint 1 Firebase results](docs/validation/firebase-live/2026-11-13/README.md) record real cloud calls and synthetic data flowing through Authentication, App Check, Storage, Firestore and Remote Config. The same report preserves failed English place recognition and the unusable local response on Aside Chromium, alongside successful on-device calls in Google Chrome; these results do not establish full product or platform readiness.

## Local validation

```bash
python3 -m unittest discover -s scripts/tests -v
python3 scripts/check_repository.py
```

Experiment setup and additional checks are described in [ios-lab](ios-lab/README.md). No credentials or paid model calls are required by documentation CI.

## Rights and security

Project-authored code and documentation are provided under [MIT](LICENSE). Third-party dependencies and media retain their own terms; see [notices](THIRD_PARTY_NOTICES.md). Never commit Firebase settings, tokens, signing material or personal records. See [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
