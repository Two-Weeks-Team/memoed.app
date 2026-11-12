# Security

Report a suspected credential exposure or security issue privately through the repository owner's GitHub profile. Include the affected component and a minimal synthetic reproduction. Do not open a public issue containing credentials or personal data.

Credentials, local Firebase settings, signing keys and device identifiers must stay outside Git. Logs and screenshots require a separate privacy check. API errors, permission revocation, cancellation and stale revisions must fail safely.

The documented data-control contracts distinguish local storage, cross-device synchronization, cloud analysis and external sharing. Device-only operation must be verified with real host/API behavior and network observations.
