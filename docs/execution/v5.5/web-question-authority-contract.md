# Web 질문 권위 계약 (Chrome cloud, D-13)

2026-11-25 KST · 상태: **구현됨**(서버 #188, client #189, 2026-11-26 main). 서버 구현은 서버 담당 소유다. 서버가 이 계약과 다르게 정하면 이 문서를 먼저 고치고 client를 맞춘다.

근거: 사용자 결정 D-10·D-12·D-12a·D-13(결정 기준 문서 `docs/execution/v5.5/decisions.md`, 이 브랜치 기준 main에는 아직 없음) · Android 대칭 경로 `server/src/android-question.mjs`, `server/src/device-proof.mjs`, `server/src/provisioning.mjs`(`createAndroidDeviceEnrollment`), 배포 브랜치의 `server/src/android-receipt.mjs` · client `apps/companion/src/cloud/`

## 1. 범위

- 대상 표면은 Chrome cloud 페이지(`apps/companion`의 `/cloud/`)다. 기기 전용 Companion(`/`)의 `connect-src 'none'` no-cloud 가드는 바꾸지 않는다.
- 질문은 텍스트만 받는다(`text_goal`, task `plan`·`explain`). 음성(`ptt_goal`)·원본 매체·relay는 범위 밖이다.
- 모델 호출은 Firebase AI Logic의 Gemini Developer API(`GoogleAIBackend`)이고 mode는 `only_in_cloud`다. Core가 RunState를 소유하고 서버는 grant·lease·permit·claim·확인을 맡는다(Android와 같다).
- 측정 이벤트(`purpose_retrieval`·`usefulness`)는 확장이 기록한다(D-12a). cloud 페이지는 측정 이벤트를 기록하지 않는다.

## 2. Android와의 대칭 표

| 항목 | Android(`android_requester`) | Web(`web_requester`) |
|---|---|---|
| 확인 경로 | `POST /v0/android-question-verification` | `POST /v0/web-question-verification` |
| 제어 경로 | `POST /v0/authority` | `POST /v0/authority`(같다) |
| 기기 키 | Android Keystore P-256, Key Attestation | WebCrypto P-256, `extractable: false`, IndexedDB에 CryptoKey로 보관 |
| 등록 증거 | 하드웨어 인증서 체인(Google 루트) | 등록 nonce에 대한 키 소유 서명 + Google 로그인 ID 토큰 + reCAPTCHA Enterprise App Check(app_id 결속) |
| App Check 결속 | `verifyAndroidAppCheck(token,{ownerId, firebaseAppId})` | `verifyWebAppCheck(token,{ownerId, firebaseAppId})`: 토큰 `app_id`가 등록한 Web 앱 ID와 같아야 한다 |
| 등록 기록 | `androidDeviceSessions/{sessionId}` | `webDeviceSessions/{sessionId}` |
| grant·effect | `androidQuestionScopes`, `androidQuestionEffects` | `webQuestionScopes`, `webQuestionEffects` |
| 정책 표식 | `policy.androidQuestion === true` | `policy.webQuestion === true`, `workflow: text_goal`, task `plan`·`explain` 각 1개 |
| 영수증 | `memoed-android-question-receipt@1` | `memoed-web-question-receipt@2`(SDK 출처 추가, v1 수신 호환) |

**보안 한계(제출 자료에 공개).** WebCrypto의 non-extractable은 브라우저가 지키는 약속이다. 하드웨어 증명이 없으므로 서버는 키가 하드웨어에 있는지 확인할 수 없다. 서버가 확인하는 것은 Google 계정, 등록된 Web 앱의 App Check, 등록 때 쓴 같은 키의 소유다. Android와 같이 공급자 호출과 소비량을 서버가 독립 관측하지 않는다.

## 3. 공통 HTTP 규칙

- 요청: `Content-Type: application/json`, 본문 65,536바이트 이하, `ownerId` 필드 금지(서버 규칙 그대로).
- 헤더: `Authorization: Bearer <Firebase ID token>`, `X-Firebase-AppCheck: <App Check token>`, `X-Memoed-Requester-Proof: <기기 proof>`(owner 전용 연산은 proof 없음).
- 응답: 성공 `200 {"result": …}`, 실패 `4xx/5xx {"error": code}`. 오류 코드는 `/v0/authority`의 `publicErrors` 표를 그대로 쓴다.
- **CORS(신규, 서버 필수).** cloud 페이지 origin(`https://memoed-app-20261125.web.app`, 필요하면 `https://memoed-app-20261125.firebaseapp.com`)은 `https://api.memoed.app`과 다르다.
  - `OPTIONS /v0/authority`, `OPTIONS /v0/web-question-verification`에 `204`. 허용 origin 목록과 정확히 같은 `Origin`에만 `Access-Control-Allow-Origin: <그 origin>`, `Vary: Origin`.
  - `Access-Control-Allow-Methods: POST`, `Access-Control-Allow-Headers: authorization, content-type, x-firebase-appcheck, x-memoed-requester-proof`, `Access-Control-Max-Age: 600`.
  - `Access-Control-Allow-Credentials`는 보내지 않는다(client는 `credentials: 'omit'`).
  - 실제 POST 응답에도 같은 `Access-Control-Allow-Origin`과 `Vary: Origin`을 붙인다. 목록 밖 origin에는 CORS 헤더를 붙이지 않는다.
  - Android 요청(Origin 없음)의 동작은 바뀌지 않는다.
- client는 `mode: 'cors'`, `credentials: 'omit'`, `redirect: 'error'`, `cache: 'no-store'`, `referrerPolicy: 'no-referrer'`로 보낸다. Goal 밖 요청은 기존 4초 제한을 유지한다.
- Chrome 질문의 진행 요청은 기존 Goal 기한 안에서만 시작한다. 이미 전송한 요청은 서버 커밋 영수증을 잃지 않도록 중단 또는 기한 뒤 최대 4초 동안 응답을 받는다. 그 응답으로 기한 뒤 새 진행 요청이나 SDK 호출을 시작하지 않는다. `release`·`settle_question`과 각각의 challenge는 별도 4초 sender로 정리하며 기존 동의·계정·서명 검증을 유지한다. 재전송·nonce 연장·Goal 연장은 하지 않는다.

## 4. 기기 등록

### 4.1 등록 nonce (owner 전용, 신규)

```json
{"operation":"begin_web_enrollment","workspaceId":"<id>","sessionId":"<id>"}
```

결과 `{"nonce":"<43자 base64url, 32바이트>","issuedAtMs":n,"expiresAtMs":n}`. 수명은 30초 이하이고 한 번만 쓴다. 저장 경로 예: `webEnrollmentNonces/{sessionId}:{nonce}`.

### 4.2 등록 (owner 전용, 신규)

```json
{"operation":"register_web_device","selection":{
  "workspaceId":"<id>","sessionId":"<id>","firebaseAppId":"1:<번호>:web:<hex>",
  "publicKey":"<SPKI base64url>","enrollmentProof":"<base64url(JSON)>"}}
```

- `selection` 키는 정확히 다섯 개다. `firebaseAppId`는 `^1:[0-9]+:web:[0-9a-f]+$`이며 서버 허용 목록(`MEMOED_WEB_APPS`)에 있어야 한다.
- `publicKey`는 P-256 SPKI를 정규 base64url로 쓴다(서버가 import·export한 값과 같아야 한다).
- `enrollmentProof`는 다음 JSON을 UTF-8로 쓴 뒤 base64url로 감싼 값이다.

```json
{"ownerId":…, "workspaceId":…, "sessionId":…, "firebaseAppId":…, "publicKey":…,
 "nonce":…, "issuedAtMs":…, "expiresAtMs":…, "signature":"<64바이트 r‖s base64url>"}
```

- 서명 대상 바이트: `JSON.stringify(["memoed-web-enrollment@1", ownerId, workspaceId, sessionId, firebaseAppId, publicKey, nonce, issuedAtMs, expiresAtMs])`의 UTF-8, ECDSA P-256/SHA-256, raw r‖s(WebCrypto 기본 출력).
- 서버 확인: ID 토큰의 uid가 `ownerId`와 같다. 요청 App Check 토큰의 `app_id`가 `firebaseAppId`와 같다. nonce가 이 owner·workspace·session에 발급됐고 아직 쓰이지 않았으며 만료 전이다. 서명이 `publicKey`로 검증된다. `deviceKeys/{publicKey}`·`webDeviceSessions/{sessionId}`가 아직 없다.
- 기록(한 트랜잭션): `webDeviceSessions/{sessionId} = {publicKey, firebaseAppId, requesterId, generation: 1, revoked: false, enrolledAtMs}`, `deviceKeys/{publicKey} = {role:'web_requester', sessionId}`, `requesterPrincipals/{requesterId}`, nonce 사용 표시.
- 결과: `{"workspaceId","sessionId","firebaseAppId","requesterId","generation":1}`.

### 4.3 등록 정보의 client 보관

client는 IndexedDB `memoed-web-question-v1`에 `{ownerId, workspaceId, sessionId, requesterId, generation, firebaseAppId, authorityOrigin, publicKey, policies}`와 CryptoKeyPair(개인 키 non-extractable)를 둔다. 로그인 uid가 바뀌면 등록을 쓰지 않는다.

## 5. 기기 proof

`device-proof.mjs`의 `memoed-pair-proof@1`을 그대로 쓴다. 서버는 `roles`에 `web_requester`를 더하고, `loadSession`에서 `webDeviceSessions`를 읽는다(`keyId = sha256(JSON.stringify(publicKey))`). 인증된 actor는 `{role:'web_requester', requesterSessionId, generation, workspaceId, firebaseAppId}`다.

1. client가 owner 전용 `issue_device_challenge`를 `{"workspaceId","sessionId","role":"web_requester"}`로 부른다.
2. 받은 `nonce`·`keyId`·`generation`·`issuedAtMs`·`expiresAtMs`를 확인한다(`keyId`가 자기 키와 같고, 만료가 발급 뒤 30초 이내).
3. 11개 필드 `ownerId, workspaceId, role, sessionId, generation, keyId, nonce, bodySha256, issuedAtMs, expiresAtMs, explicitRequest`를 서명한다. `explicitRequest`는 `register_scope`·`acquire_lease`·`question_scope_ready`에서만 `true`다.
4. `{…11개 필드, signature}`의 JSON을 base64url로 `X-Memoed-Requester-Proof`에 싣는다.

`web_requester` actor의 App Check는 `verifyWebAppCheck`로 등록된 `firebaseAppId`에 결속한다.

## 6. 확인 경로 `/v0/web-question-verification`

필드 집합은 Android의 텍스트 경로와 같다. 키가 정확히 아래와 같아야 한다.

| 연산 | 필드 |
|---|---|
| `question_scope_ready` | `operation, workspaceId, scopeId, runId, scopeDigest, deadlineMs, textInputSha256, sourceVersions, policyIds` |
| `question_verify_measurement` | `operation, workspaceId, scopeId, runId, scopeDigest, effectId, effectSha256, receiptSha256, deviceReceipt` |
| `question_verify_invocation` | 위와 같다 |

- `scopeId === runId`(Chrome Goal ID, UUID v4). `textInputSha256 = sha256(UTF-8 질문 원문)` hex. `sourceVersions`는 Core `source_inference_snapshot`의 판으로 사용자가 넘긴 읽기 발췌 하나다. 서버는 Android와 같이 grant가 묶은 판을 현재 판으로 본다(기기 로컬 원본). `policyIds`는 `webQuestion` 정책 2개다.
- 성공 결과: `{"verified":true,"runId":…,"scopeDigest":…,"effectId":<확인 연산만>}`. 서버가 영수증 검증기를 쓰면 `grant`·`observation`(`{"evidence":"device_signed_receipt","providerUsageObservedByServer":false}`)을 더할 수 있고 client는 추가 필드를 무시한다.
- 확인 연산은 같은 `effectId`의 claim(§7)이 있어야 하고, `effectSha256`이 claim과 같아야 한다.

### 6.1 기기 영수증

`deviceReceipt`는 다음 JSON(UTF-8)의 base64url이다. `receiptSha256 = sha256(deviceReceipt 문자열)` hex.

```json
{"ownerId","workspaceId","requesterSessionId","generation","runId","scopeDigest",
 "effectId","effectSha256","kind","inputSha256","outcome","observedAtMs","inferenceSource","signature"}
```

- 서명 대상: `JSON.stringify(["memoed-web-question-receipt@2", …위 13개 필드 순서대로])`의 UTF-8, raw r‖s.
- `kind`는 `measure_input` 또는 `invoke_sdk`, `outcome`은 각각 `input_measured`·`sdk_returned`. 실패 outcome(`input_measurement_failed`·`sdk_failed`)은 확인 연산을 부르지 않는다.
- `inputSha256`은 grant의 `textInputSha256`, `observedAtMs`는 기기 시각(서버 허용 오차 ±30초).
- W6: `inferenceSource`는 측정이면null, 생성이면 실제 SDK event의 `on_device` 또는 `in_cloud`다. UNKNOWN은 성공 영수증으로 확인하지 않는다. 출처도 서명에 포함되며 조작·다른 kind의 출처는 거부한다. 서버는 검증된 Web 출처에 맞게 local1/cloud0 또는 local0/cloud1을 reconcile한다. Cloud allowance는 보수적으로 그대로 차감하며 이 정보로 환불·한도 확장을 하지 않는다.
- 기존 v1 열린 탭은 기존 cloud-only accounting으로 수신 호환하지만 SDK 출처를 만들어내지 않는다. iOS·Android 서명 형식은 불변이다.
- 기존 `claim` event에 검증된 `inferenceSource`·영수증 SHA·기록 시각을 결속한다. 기존 export/v1의 kind와 필수 필드는 유지하고 `inference_source`, `provenance_evidence=device_signed_receipt`, `receipt_sha256`, `source_recorded_at`을 선택 추가한다. 이는 **기기의 서명된 SDK 출처 주장**이고 서버의 독립 provider 관측이 아니다(`providerUsageObservedByServer=false`). 원문·prompt·응답·토큰·키는 넣지 않는다. 실제 생성·countTokens·preflight는 별도 network 기록과 대조한다.
- 서버 검증은 `android-receipt.mjs`와 같다(세션 현재성, grant 결속, 필드 일치, 서명). 하드웨어 수준 검사 대신 `webDeviceSessions`의 `revoked === false`와 `firebaseAppId` 허용 목록을 본다.

## 7. 제어 경로 `/v0/authority` (web_requester)

Android 텍스트 질문과 같은 순서와 필드다. 서버는 `android_requester`에만 허용한 분기(텍스트 입력 digest, 기기 grant 판, claim 기록)를 `web_requester`에도 연다.

| 순서 | 연산 | 핵심 필드 |
|---|---|---|
| 1 | `register_scope` | `scopeId, runId, scopeDigest, sourceRevision:1, sourceVersions, cloudAi:true, sync:false, share:false, policyIds, textInputSha256` |
| 2 | `acquire_lease` | `workflow:'text_goal', requestKey=goalId=runId, deadlineMs`(grant와 같음) |
| 3 | `snapshot` | 결과의 `observedAtMs`는 기기 시각 기준 30초 이내 |
| 4 | `reserve` | `coreReservationId, binding, policyId, sourceVersions, mediaSha256:null, textInputSha256, attempts, cloudAttempts, permitExpiresAtMs, idempotencyKey` |
| 5 | `claim_measurement` | `effectSha256, mediaSha256:null, textInputSha256, binding, sourceVersions, policyId, idempotencyKey` |
| 6 | `claim_dispatch` | `effectSha256, mediaSha256:null, textInputSha256, effectId, payloadSha256, policyDigest, reservationId, receiptId, idempotencyKey` |
| 7 | `release` | `reservationId, receiptId, disposition, idempotencyKey` |
| 8 | `settle_question` | `scopeDigest` |

- `binding`은 `M103VoiceHost.binding`과 같은 키를 쓴다: `workspaceId, scopeId, runId, requestKey, requesterId, effectId, stepIndex, leaseGeneration, scopeDigest, epoch, sourceRevision, serverSequence, payloadSha256, policyDigest, deadlineMs, queryDigest`.
- `idempotencyKey = sha256(effectId)` hex.
- claim은 `{dispatch:true, status:'claimed', expiresAtMs}`일 때만 SDK를 부른다. 만료 전인지 SDK 호출 직전에 다시 본다.
- 모델 prompt의 `UNTRUSTED_INPUT_JSON.query`의 SHA-256이 grant의 `textInputSha256`과 다르면 client가 claim 전에 거부한다(`FOREIGN_QUESTION_INPUT`).

## 8. 동의·철회·취소

- cloud 전송은 사용자가 확장 사이드 패널에서 cloud 경로를 고르고 동의 문구를 확인한 뒤, cloud 페이지에서 다시 "Send to Gemini"를 눌러야 시작한다(두 번의 user activation).
- 동의 철회(페이지의 **Withdraw consent**)나 Stop은 진행 중인 SDK signal을 끊고, 아직 claim하지 않은 dispatch를 막는다. 서버 철회 연산은 이 계약에 없다. Chrome은 철회가 기기 안에서 일어난다(route-acceptance의 Chrome REVOKE 규칙과 같다). 서버가 철회 기록을 더하면 이 절을 개정한다.
- 철회·취소 뒤 도착한 응답은 확장으로 돌려보내지 않는다.

## 9. 서버 쪽 해야 할 일(서버 담당, 구현됨)

1. `/v0/web-question-verification` 경로와 `createWebQuestionVerification`(role `web_requester`).
2. `begin_web_enrollment`·`register_web_device`(owner 전용)와 `webDeviceSessions`·nonce 기록.
3. `device-proof.mjs`의 role·session 적재에 `web_requester` 추가.
4. `verifyWebAppCheck`(app_id 결속)와 `MEMOED_WEB_APPS` 허용 목록.
5. authority의 텍스트 질문 분기와 claim 기록을 `web_requester`로 확장, `webQuestion` 정책 2개를 catalog에 추가.
6. `memoed-web-question-receipt@2` 영수증 검증기와 v1 수신 호환.
7. §3 CORS.
8. 권위 export(`memoed-authority-export/v1`)에 web run의 permit·claim·deny를 포함.

## 10. client 대역 시험

`apps/companion/tests/cloud-*.test.mjs`가 이 계약의 합성 서버 대역으로 client를 시험한다. 대역은 실제 WebCrypto로 proof·영수증·등록 서명을 검증한다. 실제 서버와의 교차 시험은 서버 구현 뒤 NOT_RUN에서 RUN으로 바꾼다.
