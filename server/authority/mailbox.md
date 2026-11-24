# M2-05 Windows mailbox

The Windows requester and same-device Chrome document use the M1-03 confirmation flow, a paired P-256 device proof over the exact HTTP body, and a server-signed v2 capability. The authority service accepts `POST /v0/authority` with Auth, App Check, and device proof headers. Pairing, key confirmation and signed-token fields follow the [M1-03 authority contract](README.md).

The requester generates a fresh 256-bit AES key for each handoff and gives it to the paired Chrome session locally. AES-256-GCM uses a fresh 12-byte IV per sealed request/result and a 16-byte tag appended to ciphertext. Additional data is UTF-8 JSON of this ordered array.

```text
["memoed-windows-mailbox@1", direction, ownerId, workspaceId, requesterId,
 requesterSessionId, origin, companionOrigin, companionSessionId, runId,
 effectId, effectSha256, payloadSha256, nonce]
```

The server accepts the envelope `{ "version": 1, "iv": "…", "ciphertext": "…" }` with canonical unpadded base64url and at most 44 KiB including the tag. The authenticated metadata includes the signed capability and absolute expiration. The relay handles opaque ciphertext and the clients verify its authentication tag. The data path uses a fixed route with no query string and no request body logging. Credentials stay in headers. The encryption key stays outside the relay protocol.

| Operation | Role | Transaction effect |
|---|---|---|
| `mailbox_post` | Requester | Accepts one current signed Windows capability and sealed effect for the bound companion. The nonce records publication and prevents replay. |
| `mailbox_peek` | Companion | Reads the queued ciphertext and capability while admission remains available. |
| `mailbox_admit` | Companion | Consumes the original M1-03 nonce, checks the current scope and reservation/measurement, and removes request ciphertext in the same transaction. |
| `mailbox_return` | Companion | Accepts one ciphertext result from the admitted session while the scope and mailbox are current. |
| `mailbox_watch` / `mailbox_poll` | Companion / Requester | Returns current state only so the local host can suppress or collect a result. |
| `mailbox_accept` | Requester | Returns the sealed result to one consumer and deletes its Firestore document in the same transaction. Lost response leaves an unresolved result. |
| `mailbox_cancel` | Requester | Deletes the matching slot and tombstones the issued nonce, including when cancellation arrives before upload. |

The published slot expires at the earlier of five minutes, the run deadline and authority expiry. A queued request also needs the shorter signed dispatch permit. Access checks and deletion use the transaction clock. Pair, signer and scope revocation withhold results. The expiry sweep rechecks expiration inside each deletion transaction, so a concurrent replacement survives. Firestore Rules reject direct client access. `relayMailbox.expiresAtMs` requires a collection-group index for a deployed sweep. The demo proves Firestore document deletion. Backup retention and production physical purge belong to service acceptance.

Publication retains the slot deadline in the nonce's control record. After one successful admission, an invocation's result may be accepted and independently settled before that deadline even if the original dispatch permit has expired. The accept transaction deletes the ciphertext and retains its acknowledgement time. [Windows question verification](windows-question.md)

Accept and cancel serialize. If accept commits first, cancellation cannot retract the bytes already handed to that requester. Windows checks its active cancellation and deadline again before presenting a decrypted result. If cancel commits first, later admission and return fail. A provider attempt already in flight can remain unresolved, and the transport issues no replacement capability or compensating refund.
