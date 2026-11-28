# Contributing

Start with the [build guide](docs/build/README.md) and [development history](docs/development-history.md). Keep changes focused on one product capability or verification result.

## Change workflow

1. State the behavior or decision being changed and the evidence needed to assess it.
2. Verify current official SDK/toolchain support and preserve exact locks for executable code.
3. Add or run meaningful checks appropriate to the change. Keep mock, device, network and user-study results separate.
4. Check local links, attribution and secrets before committing. For workflow changes, run `actionlint .github/workflows/docs-ci.yml` locally.
5. Open a focused pull request with the change, checks run and relevant limits.

Use `feat:`, `fix:`, `docs:`, `test:` or `ci:` commit subjects describing the result. Branches use `feat/`, `fix/` or `docs/` prefixes. Do not include unrelated changes.

Source files, synthetic fixtures and reviewed evidence belong in Git. Model weights, SDK/vendor binaries, local Firebase configuration, build caches and bulk screenshots do not. Experimental evidence must identify its real environment and coverage.
