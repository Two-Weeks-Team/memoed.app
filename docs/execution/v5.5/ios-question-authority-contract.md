# iOS 질문 권위 계약 v1

- 작성: 2026-11-25 KST, base main `fa0ea52`. 상태: **구현됨**(서버 #188·#194, iOS #193, 2026-11-26 main). 서버 구현은 서버 담당이 맡았다.
- 근거: 결정 D-13(iOS cloud 포함), 서버 `server/src/{android-question,android-receipt,device-proof,authority,auth,main}.mjs`(브랜치 `chore/server-docker-deploy`, `54377f8`), Android 클라이언트 `apps/android/.../{AndroidVoiceAuthority,M103QuestionAuthority,M103VoiceHost,AndroidVoiceProvisioning}.kt`.
- 클라이언트 구현: [`apps/ios/Memoed/IOSCloudQuestions.swift`](../../../apps/ios/Memoed/IOSCloudQuestions.swift), Firebase 부분은 [`adapters/swift/sdk/Sources/MemoedFirebase/MemoedFirebaseSession.swift`](../../../adapters/swift/sdk/Sources/MemoedFirebase/MemoedFirebaseSession.swift). 합성 서버 대역 시험은 [`apps/ios/MemoedTests/IOSCloudQuestionsTests.swift`](../../../apps/ios/MemoedTests/IOSCloudQuestionsTests.swift).
- 표기: **[대칭]**은 Android 경로와 같은 규칙, **[차이]**는 iOS에서 달라지는 규칙, **[서버 결정]**은 서버 담당이 확정한 항목이다(구현은 `server/src`).

## 1. 원칙

1. Android `/v0/android-question-verification` 경로와 같은 구조로 만든다. 제어 명령은 `/v0/authority`를 그대로 쓰고, 검증 명령만 iOS 전용 경로로 둔다. **[대칭]**
2. 흐름은 **grant → claim → SDK 호출 → 기기 서명 영수증 → 서버 확인**이다. 서버는 provider 호출을 직접 관측하지 않는다. 영수증은 기기의 서명 진술이며, 응답마다 그 한계를 `observation`에 적는다. **[대칭]**
3. 기기 키는 Secure Enclave P-256이다. Android Key Attestation 자리에는 **App Attest** 또는 **debug 단계**가 들어간다. 해커톤 범위는 debug 단계다. debug 단계 결과는 production 검증으로 승격하지 않는다. **[차이]**
4. iOS 질문은 원본을 읽지 않는다(`sources`·`sourceVersions`가 빈 배열). 텍스트 질문도 원본 없이 grant를 받는다. **[차이]**
5. 합성 자료만 cloud packet에 쓴다(ai-boundary §5.1).

## 2. 경로와 헤더

| 경로 | 명령 | 인증 |
|---|---|---|
| `POST /v0/authority` | 제어: `register_scope`, `acquire_lease`, `snapshot`, `register_ptt_query`, `claim_measurement`, `reserve`, `claim_dispatch`, `release`, `revoke`, `settle_question`, `completed_question_snapshot` | ID token + App Check + 기기 proof |
| `POST /v0/authority` (owner-only) | `issue_device_challenge`(role `ios_requester`), `issue_ios_enrollment_challenge`, `register_ios_device` | ID token + App Check |
| `POST /v0/ios-question-verification` | 검증: `question_scope_ready`, `question_verify_measurement`, `question_verify_invocation` | ID token + App Check + 기기 proof |

헤더 **[대칭]**

| 헤더 | 값 |
|---|---|
| `Authorization` | `Bearer <Firebase ID token>` |
| `X-Firebase-AppCheck` | iOS 앱의 App Check 토큰. DEBUG는 `AppCheckDebugProviderFactory`, production 후보는 App Attest |
| `X-Memoed-Requester-Proof` | `memoed-pair-proof@1` proof(base64url JSON). owner-only 명령에는 없다 |
| `Content-Type` | `application/json` |

- ID token **[차이]**: iOS는 Google 로그인을 보류했다(c5, Sync는 Android 범위). 해커톤 iOS 질문은 **Firebase 익명 인증**의 ID token을 쓴다. 서버 `authenticate`·`authenticateOwner`는 provider를 보지 않으므로 그대로 통과한다. `authenticateAccount`(Sync)는 `google.com`만 받으므로 iOS는 Sync에 들어오지 못한다. 콘솔에서 익명 provider를 켜야 한다. **[서버 결정]** iOS 질문을 익명 uid로 받을지, Google 계정만 받을지.
- App Check **[차이]**: role `ios_requester`의 요청은 App Check 토큰의 앱 ID가 등록된 세션의 `firebaseAppId`(`1:<n>:ios:<hex>`)와 같아야 한다. Android `verifyAndroidAppCheck`와 같은 자리에 `verifyIosAppCheck`를 둔다.
- 기기→서버 요청의 App Check 토큰은 일반(캐시) 토큰이다. **AI Logic 호출은 limited-use 토큰**을 쓴다(`FirebaseAI.firebaseAI(..., useLimitedUseAppCheckTokens: true)`). 콘솔 AI Logic App Check enforcement를 켜면 replay 보호가 붙는다.

## 3. 기기 등록

### 3.1 기기 키

- `SecureEnclave.P256.Signing.PrivateKey`. 키는 `accessControl`(`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, `.privateKeyUsage`)로 만들고, 키 blob은 Keychain(`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, 기기 이전 불가)에 둔다. 실기기에서 Secure Enclave를 쓸 수 없으면 route를 열지 않는다(오류).
- 공개 키는 SPKI DER을 base64url(패딩 없음)로 보낸다. 서버는 기존 `publicKey()`로 canonical SPKI인지 확인한다. **[대칭]**
- 서명은 ECDSA P-256 SHA-256, **raw r‖s 64바이트**다. CryptoKit `rawRepresentation` 그대로이고 WebCrypto `verify`와 맞다. **[대칭]**
- 시뮬레이터에는 Secure Enclave가 없다. 소프트웨어 키는 시뮬레이터 빌드(`targetEnvironment(simulator)`)에만 있고, 등록 기록 `keyStorage=software_simulator`로 표시한다. 이 키의 회차는 합성이다. 실기기 하네스 G1은 `keyStorage=secure_enclave`를 요구한다.
- 반납 정리: 앱 삭제만으로는 Keychain 항목이 남는다. DEBUG 실행 환경 `MEMOED_IOS_RETURN_CLEANUP=1`이 질문 키 blob(`SecItemDelete`), Firebase 익명 사용자(로컬 로그아웃), 등록 파일을 지운다.

### 3.2 등록 명령 **[차이]**

1. `issue_ios_enrollment_challenge` `{operation, workspaceId, sessionId}` → `{challenge, issuedAtMs, expiresAtMs}`. challenge는 32바이트 base64url이고 수명은 Android 등록 challenge와 같다.
2. `register_ios_device` `{operation, selection}`. `selection`은 정확히 다섯 필드다.

| 필드 | 값 |
|---|---|
| `workspaceId`, `sessionId` | `[A-Za-z0-9._:-]{1,128}` |
| `firebaseAppId` | `^1:[0-9]+:ios:[0-9a-fA-F]+$` |
| `publicKey` | SPKI base64url |
| `enrollmentProof` | base64url(JSON), 24,576자 이하 |

`enrollmentProof` JSON:

```json
{"stage":"debug","challenge":"<challenge>","keySignature":"<base64url raw r||s>"}
{"stage":"app_attest","challenge":"<challenge>","keySignature":"…","appAttestKeyId":"…","attestationObject":"<base64url CBOR>"}
```

- `keySignature`는 아래 바이트에 대한 기기 키 서명이다(소유 증명).

  ```
  JSON.stringify(["memoed-ios-enrollment@1", ownerId, workspaceId, sessionId, firebaseAppId, publicKey, challenge, stage])
  ```

- `stage=app_attest`(후속): `attestKey(keyId, clientDataHash)`의 `clientDataHash`는 위 바이트의 SHA-256이다. 서버는 Apple App Attest 루트로 인증서 체인을 확인하고, `nonce` 확장, App ID(`<TeamID>.co.2weeks.memoedagent`), `aaguid`(`appattestdevelop`/`appattest`)를 대조한다. 현재 entitlement `com.apple.developer.devicecheck.appattest-environment`가 없어 클라이언트는 이 단계를 보내지 않는다.
- `stage=debug`: 서버 설정 `allowDebugIosEnrollment=true`일 때만 받는다. 서명만 확인하고 키 저장 위치는 기기 주장으로 기록한다. 세션 `attestation = {stage:"debug"}`.
- 응답은 Android와 같은 `{workspaceId, sessionId, firebaseAppId, requesterId, generation}`이다. 서버가 `requesterId`를 정한다.
- 서버 기록: `iosDeviceSessions/{sessionId}` = `{publicKey, firebaseAppId, requesterId, generation:1, revoked:false, attestation}`, `deviceKeys/{spki}` = `{role:"ios_requester", sessionId}`. **[대칭]**

### 3.3 등록 파일(기기)

앱은 등록 응답과 운영자가 준 정책으로 `Application Support/memoed-ios-registration-v1.json`(백업 제외)을 쓴다. 필드는 Android schema v2와 같고 `keyTag`, `keyStorage`, `attestationStage`가 더해진다.

```json
{"schemaVersion":1,"authorityOrigin":"https://api.memoed.app","firebaseAppId":"1:…:ios:…",
 "ownerId":"<uid>","workspaceId":"…","requesterId":"device-…","sessionId":"…",
 "policies":{"ptt_asr":{"id":"…","digest":"<64hex>"},"plan":{…},"explain":{…}},
 "textPolicies":{"plan":{…},"explain":{…}},
 "keyTag":"co.2weeks.memoedagent.question.<sessionId>","keyStorage":"secure_enclave","attestationStage":"debug"}
```

- `authorityOrigin`은 HTTPS origin만 받는다(경로·질의·사용자 정보 없음). **[대칭]**
- 등록 진입점은 DEBUG 빌드의 실행 환경 변수다(`MEMOED_IOS_ENROLL_CONFIG`, base64url JSON `{authorityOrigin, workspaceId, sessionId, policies, textPolicies}`). 화면 변경 없이 `devicectl device process launch --environment-variables`로 넘긴다. Android의 debug 전용 `EnrollmentActivity`와 같은 역할이다.

## 4. 기기 proof **[대칭]**

`issue_device_challenge` `{operation, workspaceId, sessionId, role:"ios_requester"}` → `{nonce, keyId, generation, issuedAtMs, expiresAtMs}`. 앱은 아래 11개 필드와 서명으로 proof를 만든다.

```
JSON.stringify(["memoed-pair-proof@1", ownerId, workspaceId, "ios_requester", sessionId, generation,
                keyId, nonce, bodySha256, issuedAtMs, expiresAtMs, explicitRequest])
```

- `keyId` = SHA-256(`JSON.stringify(<SPKI base64url>)`), 즉 따옴표를 포함한 문자열의 해시다.
- `explicitRequest`는 `register_scope`, `acquire_lease`, `question_scope_ready`에서만 `true`다.
- 서버 `device-proof.mjs`의 `roles`와 `loadSession`에 `ios_requester` → `iosDeviceSessions`를 더한다. `auth.mjs authenticate`의 role 허용 목록에도 더한다.
- 클라이언트는 challenge 왕복 시간을 더한 서버 시각 상한으로 만료 전에만 보낸다. 서버 시각이 기기보다 5초 넘게 앞서면 거부한다.
- snapshot 재사용: Core가 권위 값을 다시 읽을 때(`authority()`) host는 마지막 서버 snapshot을 5초(`IOSQuestionRun.snapshotReuseMs`, 단조 시계) 동안 재사용한다. 이 run의 클라이언트가 상태를 바꾸는 명령(`snapshot`을 뺀 모든 proof 명령)을 시작하면 버린다. 로컬 동의 확인은 매번 하고, `reserve`·`claim_measurement`의 binding은 `serverSequence`·`epoch`를 묶으므로 늘 새 snapshot을 받는다.

## 5. 질문 흐름

텍스트 2단계(plan, explain), 음성 3단계(ptt_asr, plan, explain). 서버 `runId` = `scopeId` = Core `spec.runId`다. **[대칭]**

| 순서 | 경로·명령 | 본문(필드 정확히) | 응답에서 클라이언트가 확인하는 것 |
|---|---|---|---|
| 1 | verify `question_scope_ready` | 텍스트: `operation, workspaceId, scopeId, runId, scopeDigest, deadlineMs, textInputSha256, sourceVersions([]), policyIds(2)` / 음성: `… deadlineMs, pttAudioSha256, policyIds(3)` | `verified=true`, `runId`·`scopeDigest` 일치, `grant` 묘사 |
| 2 | `register_scope` | `operation, workspaceId, scopeId, runId, scopeDigest, sourceRevision:1, sourceVersions:[], cloudAi:true, sync:false, share:false, policyIds, textInputSha256`(텍스트) 또는 `pttAudio`(음성) | `ownerId`, `scopeDigest`, `cloudAi=true`, `deleted=false`, `sync=share=false`, `leaseGeneration=0`, `epoch>0`, `sourceRevision=1`, `serverSequence>0`, `observedAtMs` 30초 이내 |
| 3 | `acquire_lease` | `operation, workspaceId, scopeId, runId, workflow(text_goal/ptt_goal), requestKey=runId, goalId=runId, deadlineMs` | `runId`, `deadlineMs`, `generation`, `expiresAtMs` |
| 4 | `snapshot` | `operation, workspaceId, scopeId, runId` | 2와 같은 확인 + `leaseGeneration`, `epoch` 불변 |
| 5 | `reserve` (Core `reserve_attempts`) | Android `M103VoiceHost` `reserve`와 같다. `textInputSha256`(음성은 null) | `ownerId`, `reservationId`, binding digest, `expiresAtMs ≤ min(permit, lease)` |
| 6 | `claim_measurement` / `claim_dispatch` | Android와 같다 | `dispatch=true`, `status=claimed`, `expiresAtMs ≤ lease` |
| 7 | (SDK `countTokens` / `generateContent`) | AI Logic, limited-use App Check | — |
| 8 | verify `question_verify_measurement` / `question_verify_invocation` | `operation, workspaceId, scopeId, runId, scopeDigest, effectId, effectSha256, receiptSha256, deviceReceipt` | `verified=true`, `effectId` 일치, `observation` 한계 |
| 9 | `release` (Core `release_reservation`) | Android와 같다 | — |
| 10 | `settle_question` (텍스트) | `operation, workspaceId, scopeId, runId, scopeDigest` | `complete=true` |

- `scopeDigest` **[차이]**: iOS Core scope digest(`AppServices.QuestionIdentity.cloudScopeDigest`)다. owner·store generation·request key·kind·input SHA-256·bytes를 묶은 64자 hex다. 서버에는 불투명 값이다.
- 텍스트 질문의 빈 `sourceVersions` **[차이]**: Android는 텍스트 질문에 원본 1개 이상을 요구한다. iOS 텍스트 grant는 `sourceVersions=[]`를 받아야 한다. `textInputSha256`이 `register_scope`에 들어가는 조건(`actor.role === 'android_requester'`)에 `ios_requester`를 더한다.
- PTT 질의 등록 **[차이]**: Swift runtime에는 `registerPttQuery` 포트가 없다. iOS host는 plan 단계 binding에 `queryDigest`가 처음 나올 때 `register_ptt_query`(`runId, leaseGeneration, serverSequence, priorQueryDigest:null, queryDigest`)를 먼저 보낸 뒤 새 snapshot으로 binding을 만든다. 서버 규칙(`stale_query`)은 그대로다.
- 철회: 기기 동의(설정 앱 `Cloud AI questions`)가 꺼지면 host는 다음 서버 명령 전에 `revoke` `{operation, workspaceId, scopeId, runId, idempotencyKey}`를 보내고 그 run을 중단한다. 철회 뒤 claim·permit은 없어야 한다. **[서버 결정]** `revoke`의 `ios_requester` 필드 집합(Android 규칙과 맞춤).
- 앱 안 철회(D-18): cloud 질문이 진행 중일 때만 질문 화면에 **Withdraw cloud consent**(클라우드 동의 철회) 버튼이 보인다. 누르면 앱이 포그라운드에 있는 동안 (1) 설정 값을 끄고, (2) `revoke`를 바로 보내고(scope가 없으면 새 서버 명령을 보내지 않는다. 이미 보낸 `register_scope`가 있으면 그 응답 뒤에 `revoke`한다), (3) 질문 작업을 취소해 진행 중인 SDK 호출을 멈추고, (4) run을 `consent_withdrawn`으로 끝낸다. 그 뒤 도착한 응답은 표시하지 않는다. `revoke`는 run마다 한 번만 나가고, 질문 취소와 별개의 작업에서 보내므로 취소로 끊기지 않는다. 장부에는 누른 시각이 `consent_withdrawn` 이벤트로 남는다. `register_scope`는 질문 작업과 별개의 작업에서 보내므로 질문 취소나 철회가 응답을 끊지 않는다. 아직 보내지 않은 `register_scope`는 동의 확인과 취소 확인에서 멈춘다. 응답을 받으면 장부에 `scope_registered` 이벤트를 남기고, 철회 버튼의 접근성 값이 `scope_pending`에서 `scope_ready`로 바뀐다. 운영 자동화는 서버 철회를 검증할 때 `scope_ready`를 본 뒤 버튼을 누른다.
- Core가 보는 권위 값: `lease.generation`·`lease.expiresAtMs`는 `acquire_lease` 응답, `deadlineMs`는 grant 값이다(Android `cloudAuthority`와 같음). **[차이]** spec `ownerId`는 로컬 store owner(`device-local`)로 둔다. Swift Store가 journal을 이 owner에 묶기 때문이다. host는 서버 snapshot의 `ownerId`가 등록 uid와 같은지 확인한 뒤 Core에 로컬 owner로 넘긴다. 서버로 가는 명령·proof·영수증은 모두 uid를 쓴다.

## 6. 기기 서명 영수증 **[대칭]**

- 버전 `memoed-ios-question-receipt@1`. 필드 12개는 Android와 같은 순서다.

  ```
  ownerId, workspaceId, requesterSessionId, generation, runId, scopeDigest,
  effectId, effectSha256, kind, inputSha256, outcome, observedAtMs
  ```

- 서명 대상 바이트: `JSON.stringify(["memoed-ios-question-receipt@1", …12개 값])`.
- `deviceReceipt` = base64url(JSON `{12개 필드, signature}`), 4,096자 이하. `signature`는 raw r‖s 64바이트 base64url.
- `receiptSha256` = SHA-256(`deviceReceipt` 문자열). `effectSha256` = Core `firebaseWireDigest(effect)`.
- `outcome`: `measure_input` → `input_measured`, `invoke_sdk` → `sdk_returned`. 실패 결과(`input_measurement_failed`, `sdk_failed`)는 영수증을 보내지 않는다.
- `inputSha256`: 텍스트는 질문 UTF-8의 SHA-256, 음성은 grant의 `pttAudioSha256`(PTT 매니페스트 `firebaseWireDigest`).
- `observedAtMs`: 기기 시각. 서버는 `admittedAtMs - 30초` 이상, 서버 현재 + 30초 이하만 받는다.
- 서버 검증기 `createIosQuestionVerifier`: `android-receipt.mjs`와 같고, 세션은 `iosDeviceSessions`, grant는 `iosQuestionScopes`, `attested()`는 `stage`를 본다(`debug`는 `allowDebugIosEnrollment`일 때만).
- 응답 `observation`:

  ```json
  {"evidence":"device_signed_receipt","providerUsageObservedByServer":false,"deviceKeyAttestation":"debug"}
  ```

## 6.1 G1 운영자 프로브 (DEBUG)

`memoed-route-status.json`을 위한 App Check 교환·익명 로그인 프로브는 제품 경로가 아니라 실기기 하네스 G1의 운영자 게이트다. 실행 환경 `MEMOED_ROUTE_PROBE=1`이 있을 때만 돈다. case 실행에는 이 변수를 넣지 않으므로, 동의가 꺼진 상태의 앱 실행은 Firebase 요청을 보내지 않는다. G1 트래픽은 case의 네트워크 관측 창 밖에 둔다. App Check 자동 갱신도 꺼 둔다(`FirebaseAppCheckTokenAutoRefreshEnabled=false`).

## 7. 오류 코드와 클라이언트 처리

기존 `publicErrors`를 그대로 쓴다. 클라이언트는 자동 재시도하지 않는다. 오류 원문은 회차 장부(`app-ledger.json`)에 남긴다.

| 코드 | 상황 | 클라이언트 |
|---|---|---|
| `authentication_required` 401 | ID token 없음·만료 | route 없음(질문 보류), 오류 기록 |
| `authority_denied` 403 | App Check 실패, 세션 불일치, 철회된 scope | route 없음 또는 run 중단 |
| `explicit_request_required` 403 | 사용자 요청이 아닌 grant | run 중단 |
| `expired` 409 | permit·grant·lease 만료 | run 중단, 늦은 응답 미사용 |
| `question_observation_unverified` 403 | 영수증 거부 | run 중단 |
| `rate_limited` 429 | 한도 | run 중단, 자동 재시도 0 |

## 8. 서버 구현 항목(서버 담당, 구현됨)

1. `main.mjs`: `iosQuestionPath = '/v0/ios-question-verification'` 라우트, `loggedPaths` 추가.
2. `ios-question.mjs`: `android-question.mjs`와 같은 필드 검사. role `ios_requester`. 텍스트 grant의 빈 `sourceVersions` 허용.
3. `ios-receipt.mjs`: 6절 검증기.
4. `ios-enrollment.mjs`: 3.2절 challenge·등록. `stage=debug`는 설정 플래그로만. App Attest 검증은 후속.
5. `device-proof.mjs`·`auth.mjs`: `ios_requester` role, `iosDeviceSessions` 조회, `verifyIosAppCheck`.
6. `authority.mjs`: `approveIosQuestionScope`, `verifyIosQuestionOutcome`(Android 함수의 role·컬렉션 일반화), `requireIosQuestion`, `register_scope`의 `textInputSha256` role 조건.
7. 운영 export: `memoed-authority-export/v1`(route-acceptance)에 iOS run의 `permit`·`claim`·`revoke`·`deny`·`reject`를 `run_id`로 낸다.
8. 시험: 이 문서의 바이트 정의로 iOS 합성 서버 대역 시험과 같은 벡터를 교차 확인한다(아래 9절).

## 9. 교차 시험 벡터

`IOSCloudQuestionsTests`는 소프트웨어 P-256 키로 proof·영수증을 만들고, 대역 서버가 CryptoKit으로 바이트를 다시 만들어 서명을 검증한다. 서버 쪽은 같은 입력으로 `receiptBytes`·`proofBytes`를 만들어 `crypto.subtle.verify`가 통과하는지 확인한다. 고정 벡터는 서버 구현 시작 시 시험 파일에서 뽑아 공유한다.

## 10. 범위 밖

- App Attest 실제 검증(entitlement·App ID capability 필요, U-7).
- Google 로그인과 Sync(c5 보류).
- 원본을 읽는 iOS 질문(`read_tool`).
- HY-01 Apple local(정책상 비대상).
