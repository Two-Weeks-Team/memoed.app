# 서버 권위 Docker 배포 준비

대상은 운영 서버의 Docker와 Cloudflare `memoed.app` 영역이다. 이 디렉터리는 이미지, compose, 호스트 nginx 설정, 정책 파일 예시와 배포 순서를 담는다. 2026-11-25에 작성했다. 2026-11-25~26에 실제로 배포했다: `https://api.memoed.app`(`/healthz` 200), 이미지 `memoed-authority:<git sha 12자>`(2026-11-26 기준 `b824e2b03ec9`, main의 `server/`와 같음), Firebase 프로젝트 `memoed-app-20261125`(Spark, 결제 미연결), Hosting `memoed-app-20261125.web.app`. iOS debug 등록은 대여 기간에만 열고 닫는다(`MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT=0`).

## 현재 판정: 해커톤 경로 구현, 운영 검증은 NOT_RUN

[서버 권위](../../server/authority/README.md)의 운영 진입점 `server/src/serve.mjs`는 운영 Firebase 프로젝트로 기동한다. 2026-11-25에 정한 결정을 반영했다: Android 등록은 Key Attestation, Android 클라우드 질문은 기기 서명 영수증, relay는 닫음, 동기화는 계정 기반, 정책 내용은 저장소 provisioning 값. 시험은 합성 체인·합성 자격·emulator로 했다. 실제 기기 체인과 운영 Firebase 호출은 하지 않았다.

| 경로 | 운영 진입점의 상태 |
|---|---|
| Firebase ID token | `verifyIdToken(token, true)`로 서명·만료·폐기를 확인하고 `aud`가 설정한 프로젝트인지 다시 본다. |
| App Check | `firebase-admin/app-check`의 `verifyToken`과 허용 앱 ID 목록. Android 기기 역할은 등록된 Android 앱 ID와 같아야 한다. 재사용 방지(`consume`)는 쓰지 않는다. |
| Android 등록 (`issue_android_enrollment_challenge` → `register_android_device`) | Key Attestation. 아래 "Android 등록" 참고 |
| 기기 증명 (`issue_device_challenge` → `/v0/authority` 명령) | 등록된 Android 세션의 P-256 키로 요청 본문마다 단발 증명(기존 `createPairProofStore`) |
| `/v0/android-question-verification` | 서버 grant 발급과 기기 서명 영수증 확인. 아래 "Android 클라우드 질문" 참고 |
| `/v0/ios-question-verification` | `MEMOED_IOS_APPS`를 설정했을 때만 연다(없으면 404). debug 단계 등록과 기기 서명 영수증. 아래 "iOS 클라우드 질문" 참고 |
| `/v0/web-question-verification` | `MEMOED_WEB_APPS`·`MEMOED_WEB_ORIGINS`를 설정했을 때만 연다(없으면 404). WebCrypto 키 등록, 영수증, CORS. 아래 "Web 클라우드 질문" 참고 |
| `/v0/sync`, `/v0/sync-original` | Google 계정 기반 동기화와 원본 파일 저장. 아래 "동기화" 참고 |
| 정책 목록 | SHA-256으로 고정한 파일. 내용은 [config/policies.example.json](config/policies.example.json) |
| relay(`begin/confirm_provisioning`, capability, mailbox) | **닫힘**(라우트 없음, `invalid_request` 400). 해커톤 범위 밖 |
| `/v0/windows-question-verification` | **라우트 없음**(404). GTM 단계. 코드와 시험은 유지한다. |

## 진입점 계약

`node src/serve.mjs`는 환경 변수만 읽는다. 값이 빠지거나, 형식이 틀리거나, 모르는 `MEMOED_*` 키가 있으면 시작하지 않는다. 이때 exit 78로 끝나고 `{"event":"authority_refused","error":…,"field":…}` 한 줄을 stderr에 쓴다. 오류에는 변수 이름만 들어가고 값은 들어가지 않는다.

| 변수 | 필수 | 검사 |
|---|---|---|
| `MEMOED_AUTHORITY_HOST` | 예 | IP 리터럴(`127.0.0.1`, `0.0.0.0`, `::1` 등). 호스트 이름은 거부한다. |
| `MEMOED_AUTHORITY_PORT` | 예 | 1–65535 십진수. 앞자리 0과 공백은 거부한다. |
| `MEMOED_FIREBASE_PROJECT_ID` | 예 | GCP 프로젝트 ID 형식, `demo-*` 거부. `GOOGLE_CLOUD_PROJECT`·`GCLOUD_PROJECT`가 있으면 같은 값이어야 한다. |
| `GOOGLE_APPLICATION_CREDENTIALS` | 예 | 절대 경로의 서비스 계정 JSON(≤16 KiB). `type: service_account`, `project_id`가 위 프로젝트와 같고 개인 키를 읽을 수 있어야 한다. ADC나 메타데이터 서버로 넘어가지 않는다. |
| `MEMOED_APP_CHECK_APP_IDS` | 예 | 쉼표로 구분한 Firebase 앱 ID(공백·중복 없음, 1–32개). `1:<번호>:android/ios/web:<hex>` 형식이고 모두 같은 프로젝트 번호여야 한다. |
| `MEMOED_ANDROID_APPS` | 예 | `package=firebaseAppId=signingCertSha256`을 쉼표로 구분한다. 기본은 `co.twoweeks.memoedagent`만 허용한다. `co.twoweeks.memoedagent.debug`는 `MEMOED_ALLOW_DEBUG_ANDROID_APP=1`일 때만 허용한다. 앱 ID는 Android 앱이고 App Check 목록에 있어야 한다. 서명 인증서 SHA-256은 소문자 hex 64자다. |
| `MEMOED_ALLOW_DEBUG_ANDROID_APP` | 아니오 | `0`(기본) 또는 `1`. `1`이면 debug 패키지를 허용하고 시작할 때마다 `authority_warning`(`debug_android_app_allowed`)을 남긴다. |
| `MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT` | 아니오 | `0`(기본) 또는 `1`. `1`이면 bootloader 잠금 해제·self-signed·unverified boot를 허용하고 시작할 때마다 `authority_warning`(`android_unverified_boot_allowed`)을 남긴다. Failed와 rootOfTrust 누락은 항상 거부한다. |
| `MEMOED_SYNC_MIN_FREE_BYTES` | 아니오 | 원본 파일시스템에 남겨 둘 여유 공간. 기본 2 GiB |
| `MEMOED_SYNC_MAX_UPLOAD_BYTES` | 아니오 | 원본 하나의 업로드 상한. 기본 99,000,000(Cloudflare 요청 본문 100 MB 아래), 최대 100 MiB |
| `MEMOED_SYNC_MAX_CONCURRENT_UPLOADS` | 아니오 | 서버 전체 동시 업로드 수. 기본 4. 본문 첫 바이트가 온 뒤에야 슬롯을 잡는다. 넘으면 기다리지 않고 429 |
| `MEMOED_SYNC_ACCOUNT_MAX_BYTES` | 아니오 | 계정별 원본 총량. 기본 1 GiB |
| `MEMOED_SYNC_ACCOUNT_MAX_SCOPES` | 아니오 | 계정별 동기화 scope 수. 기본 32 |
| `MEMOED_SYNC_ACCOUNT_MAX_DEVICES` | 아니오 | 계정별 동기화 기기 수. 기본 8 |
| `MEMOED_SYNC_ACCOUNT_MAX_SOURCES` | 아니오 | 계정별로 기록할 수 있는 소스 수(누계). tombstone한 소스도 문서가 남으므로 계속 센다. 기본 200 |
| `MEMOED_SYNC_UPLOAD_FIRST_BYTE_MS`, `MEMOED_SYNC_UPLOAD_IDLE_MS`, `MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND`, `MEMOED_SYNC_UPLOAD_FAILURE_COOLDOWN_MS` | 아니오 | 업로드 속도 기준. 기본 5,000 ms, 30,000 ms, 262,144 B/s, 60,000 ms(아래 "업로드 속도 기준") |
| `MEMOED_IOS_APPS` | 아니오 | 쉼표로 구분한 iOS Firebase 앱 ID(최대 8개). 각각 `MEMOED_APP_CHECK_APP_IDS`에 있어야 한다. 비어 있거나 없으면 iOS 경로를 열지 않는다. |
| `MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT` | 아니오 | `0`(기본) 또는 `1`. `MEMOED_IOS_APPS` 없이 `1`이면 거부한다. `1`이면 debug 단계 등록과 그 세션의 질문을 받고, 시작할 때마다 `authority_warning`(`debug_ios_enrollment_allowed`)을 남긴다. `0`으로 돌리면 이미 등록한 debug 세션도 grant·영수증이 거부된다. |
| `MEMOED_IOS_DEBUG_ALLOWED_UIDS` | 아니오 | 쉼표로 구분한 Firebase UID(최대 64개). 비어 있으면 모든 계정이 iOS debug 등록을 할 수 있다. 값이 있으면 이 계정만 challenge와 등록을 받는다(`owner_not_allowed`). 시연 기간에는 시연 기기의 익명 UID만 넣는다. `MEMOED_IOS_APPS` 없이 값이 있으면 거부한다. 이미 등록한 세션에는 소급하지 않는다(필요하면 아래 세션 폐기 도구). |
| `MEMOED_WEB_APPS`, `MEMOED_WEB_ORIGINS` | 아니오 | 둘 다 있거나 둘 다 없어야 한다. 앱 ID는 web 플랫폼이고 App Check 목록에 있어야 한다. origin은 `https://host[:port]` 정확한 값(경로·와일드카드·중복 없음, 최대 4개)이다. |
| `MEMOED_DEVICE_CHALLENGE_PER_MINUTE`, `MEMOED_DEVICE_CHALLENGE_PER_DAY` | 아니오 | `issue_device_challenge`의 owner별 상한. 기본 분당 60회, 24시간 3,000회 |
| `MEMOED_SYNC_ORIGINALS_DIR` | 예 | 절대 경로의 기존 디렉터리. 읽기·쓰기가 가능해야 하고 group/other 쓰기 권한은 거부한다. |
| `MEMOED_POLICY_CATALOG_FILE` | 예 | 절대 경로, ≤256 KiB |
| `MEMOED_POLICY_CATALOG_SHA256` | 예 | 파일 바이트의 SHA-256(소문자 hex). 다르면 거부한다. |
| `MEMOED_RELAY_SIGNING_KEY_FILE`, `MEMOED_RELAY_SIGNER_KEY_ID` | 아니오 | 둘 다 있거나 둘 다 없어야 한다. 있으면 키 형식만 확인한다. relay는 닫혀 있고 compose는 넘기지 않는다. |
| emulator 변수 6개 | 금지 | `FIREBASE_AUTH_EMULATOR_HOST`, `FIRESTORE_EMULATOR_HOST`, `FIREBASE_EMULATOR_HUB`, `FIREBASE_STORAGE_EMULATOR_HOST`, `FIREBASE_DATABASE_EMULATOR_HOST`, `STORAGE_EMULATOR_HOST`. 빈 값이어도 시작을 거부하고, 운영 포트는 요청마다 다시 확인한다. Auth SDK는 `FIREBASE_AUTH_EMULATOR_HOST`가 있으면 ID token 서명을 검사하지 않는다. |

동작:

- 시작하면 stdout에 `authority_listening` 한 줄을 쓴다. 프로젝트 ID, 허용 앱 수, Android 패키지, 정책 파일 SHA-256, 열린 라우트, 닫힌 경로, 관측 한계, 완화 설정(`warnings`), 동기화 상한이 들어간다. 비밀값과 키 내용은 쓰지 않는다.
- 로그는 한 줄짜리 JSON이고 모두 `at`(ISO 시각)을 가진다. 요청마다 `{"event":"request","method","path","status","error","durationMs"}`를 남긴다. path는 알려진 경로만 쓰고 나머지는 `unrouted`로 쓴다. 헤더, 토큰, 본문, IP는 남기지 않는다. 500은 `internal_error`에 오류 코드만 남긴다. 그 밖에 `startup_cleanup`, `maintenance`, `retention_sweep_failed`, `sync_reconcile_failed`, `attestation_status_refresh_failed`가 있다.
- `GET|HEAD /healthz`는 항상 `200 {"status":"ok"}`이다. 상태·버전·Firebase 연결 여부를 담지 않고 Firebase를 호출하지 않는다.
- SIGTERM·SIGINT를 받으면 새 연결을 받지 않고, 진행 중 요청을 마치고, Firestore와 Admin 앱을 닫은 뒤 exit 0으로 끝난다. 15초를 넘기거나 신호를 두 번 받으면 exit 1이다.
- HTTP 요청 전체 수신 상한은 원본 업로드 때문에 600초다. JSON 경로는 본문 수신을 따로 15초로 제한한다. 헤더 상한은 5초다.
- demo 포트(`createDemoFirebasePorts`)의 `demo-*`·`127.0.0.1` emulator 제한은 그대로다. 두 포트는 Admin 앱, 환경 검사, 진입점을 공유하지 않는다.

## Android 등록 (Key Attestation)

1. 앱이 owner 전용 경로(ID token과 App Check)로 `{"operation":"issue_android_enrollment_challenge","workspaceId","sessionId"}`를 보낸다. 서버는 32바이트 challenge를 Firestore에 120초 동안 기록하고 돌려준다.
2. 앱이 그 challenge로 Android Keystore에 EC P-256 서명 키를 만든다(`setAttestationChallenge`). 그 키의 인증서 체인을 `register_android_device`의 `selection.enrollmentProof`에 넣는다. 형식은 leaf부터 각 DER을 패딩 없는 base64url로 바꿔 `.`로 이은 문자열이다. 앱 쪽 구현은 이번 범위가 아니다.
3. 서버(`server/src/android-attestation.mjs`)가 확인한다.
   - **체인 구조**: 서명 확인 전에 구조부터 본다. leaf는 CA가 아니어야 한다. attestation 확장은 leaf에만, 한 번만 있어야 한다. 중간 인증서와 루트는 basicConstraints CA이고, keyUsage가 있으면 keyCertSign을 포함해야 한다. pathLen이 있으면 그 아래 CA 수를 넘지 않아야 한다.
   - **체인 서명**: 각 인증서가 다음 인증서로 서명됐는지(`checkIssued`와 `verify`), 마지막이 자기 서명된 Google 하드웨어 attestation 루트인지 본다. 루트는 공개 키 SHA-256으로 고정했다. 값과 출처(<https://android.googleapis.com/attestation/root>, <https://developer.android.com/privacy-and-security/security-key-attestation#root_certificate>, 2026-11-25 조회)는 [android-attestation-roots.mjs](../../server/src/android-attestation-roots.mjs)에 있다.
   - **폐기**: <https://android.googleapis.com/attestation/status>를 `Cache-Control: max-age`(최대 1일)에 맞춰 받아 체인의 모든 serial과 대조한다. 첫 등록 때 처음 받는다. 받은 목록이 없거나 7일보다 오래되면 등록을 거부한다(fail-closed).
   - **키**: leaf 공개 키가 `selection.publicKey`와 같아야 한다. attestation 버전은 3 이상, attestation과 KeyMint 보안 수준은 TEE 또는 StrongBox여야 한다. 하드웨어 강제 목록에 용도 SIGN(VERIFY만 추가 허용), 알고리즘 EC, 곡선 P-256, 출처 GENERATED가 있어야 한다.
   - **challenge**: 이 owner·workspace·session에 발급했고 만료되지 않은 challenge여야 한다. 등록 트랜잭션이 challenge별 evidence 문서를 만들므로 한 번만 쓸 수 있다.
   - **부팅 상태**: 하드웨어 강제 `rootOfTrust`가 있어야 하고 `deviceLocked=true`, `verifiedBootState=Verified`여야 한다. `MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT=1`일 때만 잠금 해제·SelfSigned·Unverified를 허용하며, 이때도 Failed는 거부한다.
   - **앱**: attestation application ID의 패키지가 정확히 하나이고 `selection.firebaseAppId`에 설정한 패키지와 같아야 한다. 서명 인증서 digest도 모두 설정값과 같아야 한다. debug 패키지는 `MEMOED_ALLOW_DEBUG_ANDROID_APP=1`일 때만 설정할 수 있다.
   - **속도**: `issue_android_enrollment_challenge`는 owner별로 분당 5회, 24시간 20회까지다. `issue_device_challenge`는 증명이 필요한 명령마다 한 번 부른다. Android 클라이언트(`AndroidVoiceAuthority.kt`)를 보면 음성 질문 하나에 약 25–30회(범위·lease·snapshot·질의, 그리고 단계마다 측정 claim·검증·예약·dispatch·검증), 텍스트 질문 하나에 약 20회다. 그래서 기본값을 분당 60회(분당 질문 2개), 24시간 3,000회(질문 약 100개)로 두었다. 둘 다 환경변수로 바꿀 수 있다. 넘으면 429다.
4. 통과하면 세션 문서에 `attestation: {securityLevel, packageName, attestationVersion, deviceLocked, verifiedBootState}`을 함께 기록한다.

질문 검증기도 같은 기준을 매번 다시 적용한다. 완화가 꺼져 있으면 등록 기록에 `deviceLocked=true`와 `verifiedBootState=verified`가 있는 세션만 grant와 영수증을 받는다. 그래서 완화를 켠 동안 등록한 세션도 완화를 끄면 바로 멈춘다. 부팅 상태를 기록하기 전에 등록된 세션도 같이 멈춘다.

인증서 유효 기간은 강제하지 않는다. Google 문서는 2021년 이전 기기의 만료된 공장 attestation 키도 폐기 목록에 없으면 신뢰하라고 안내한다. 또 2016년 RSA 루트 인증서는 2026-05-24에 만료됐지만 같은 키가 현재 루트에서도 쓰인다.

### 시연 뒤 debug 항목 폐기

[ai-boundary.md §8](../../docs/architecture/ai-boundary.md)은 시연 기기 debug 토큰을 심사 종료(2026-12-17) 뒤 폐기한다고 정한다. 서버는 App Check 토큰이 debug provider에서 나왔는지 구분하지 못하므로 아래를 모두 한다.

1. 호스트 `.env`에서 `MEMOED_ALLOW_DEBUG_ANDROID_APP=0`으로 바꾸고 `MEMOED_ANDROID_APPS`에서 `.debug` 항목을 지운다. debug 앱 ID를 `MEMOED_APP_CHECK_APP_IDS`에서도 지운 뒤 `docker compose up -d --wait`를 실행한다. 다시 시작하면 `authority_listening`의 `warnings`가 빈 배열이어야 한다.
2. Firebase 콘솔 → App Check → 각 앱 → Manage debug tokens에서 시연 기기 debug 토큰을 모두 삭제한다.
3. 이미 등록된 debug 패키지 세션은 다음 질문 grant부터 거부된다(`android-receipt.mjs`가 패키지와 앱 ID 대응을 확인한다). 남은 세션 문서는 Firestore에서 지운다.
4. 부팅 완화(`MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT=1`)를 켰다면 같이 `0`으로 돌린다.

## Android 클라우드 질문 (기기 서명 영수증)

- **`question_scope_ready`**: 권위가 grant를 만든다. grant는 범위 digest, 입력 해시(텍스트 `textInputSha256` 또는 음성 `pttAudioSha256`), 기한(≤50초), 정책 ID와 digest에 결속된다. 운영 검증기(`server/src/android-receipt.mjs`)는 세션이 Key Attestation(TEE·StrongBox)으로 등록됐고 패키지가 Firebase 앱 ID와 맞을 때만 승인한다. 응답에는 `grant: {runId, scopeDigest, inputSha256, deadlineMs, policyIds, policyDigests}`가 붙는다.
- **`question_verify_measurement` / `question_verify_invocation`**: 명령에 `deviceReceipt`를 추가로 보낸다. `receiptSha256`은 `deviceReceipt` 문자열(UTF-8)의 SHA-256이다. `deviceReceipt`는 다음 JSON을 base64url로 인코딩한 값이다.

  ```text
  {"ownerId","workspaceId","requesterSessionId","generation","runId","scopeDigest","effectId","effectSha256",
   "kind":"measure_input|invoke_sdk","inputSha256","outcome":"input_measured|sdk_returned","observedAtMs","signature"}
  ```

  `signature`는 등록된 기기 키로 만든 ECDSA P-256/SHA-256 서명이다. 서명 대상은 `JSON.stringify(["memoed-android-question-receipt@1", <위 12개 값을 이 순서로>])`의 UTF-8 바이트다. 기존 기기 증명과 같이 64바이트 raw(r‖s)를 base64url로 넣는다.
- **서버 확인**:
  - 영수증 해시와 서명
  - grant의 입력 해시
  - effect 결속: run, effect, effect digest, 종류, 결과
  - 세션: 폐기 여부, 세대, attestation
  - `observedAtMs`가 허용 시각 ±30초 안인지

  요청 자체는 ID token, 등록 앱 ID에 묶인 Android App Check, 단발 기기 증명을 이미 통과한 상태다. 권위가 영수증을 단발 evidence로 기록하고 effect를 확정하므로, 같은 영수증이나 같은 effect를 다시 확정할 수 없다.
- **한계**: 영수증은 기기가 서명한 진술이다. 서버는 공급자 호출과 소비량을 독립적으로 관측하지 않는다. 그래서 모든 확정 응답에 `observation: {"evidence":"device_signed_receipt","providerUsageObservedByServer":false}`를 붙이고 시작 로그에도 같은 내용을 쓴다. 권위에 기록되는 `observedAtMs`는 서버가 영수증을 받은 시각이다.
- Android 앱(`feat/m4-01-android-host`, `88a205e`)은 확정 명령마다 `deviceReceipt`를 보내고, `receiptSha256`을 그 문자열의 SHA-256으로 계산한다. 바이트 호환은 Android 쪽 Kotlin 벡터 시험(`apps/android/tests/question-receipt-vector.test.mjs`)이 이 서버의 `android-receipt.mjs`로 확인한다. `deviceReceipt`가 없거나 검증되지 않은 확정은 계속 `question_observation_unverified`로 거부한다.

## iOS 클라우드 질문 (debug 단계 등록)

계약: iOS 작업트리 `docs/execution/v5.5/ios-question-authority-contract.md`. 구조는 Android와 같다. 제어 명령은 `/v0/authority`, 확인 명령은 `/v0/ios-question-verification`, 기기 역할은 `ios_requester`다.

- **ID token**: iOS는 Firebase 익명 인증의 ID token을 쓴다. `authenticate`·`authenticateOwner`는 provider를 보지 않으므로 받는다. 동기화(`authenticateAccount`)는 `google.com`만 받으므로 iOS는 동기화에 들어오지 못한다.
- **등록**: owner 전용 `issue_ios_enrollment_challenge` `{operation, workspaceId, sessionId}` → `{challenge, issuedAtMs, expiresAtMs}`(32바이트, 120초, Android 등록 challenge와 같은 owner 한도 분당 5회·하루 20회). 이어 `register_ios_device` `{operation, selection}`. `selection`은 다섯 필드(`workspaceId`, `sessionId`, `firebaseAppId`, `publicKey`, `enrollmentProof`)다. `enrollmentProof`는 base64url(JSON `{"stage":"debug","challenge","keySignature"}`)이고, `keySignature`는 `JSON.stringify(["memoed-ios-enrollment@1", ownerId, workspaceId, sessionId, firebaseAppId, publicKey, challenge, "debug"])`에 대한 raw r‖s 서명이다.
- **서버 확인**: 앱 ID가 `MEMOED_IOS_APPS`에 있고, 요청 App Check 토큰의 앱이 그 앱 ID와 같고, challenge가 이 owner·workspace·session에 발급된 만료 전 값이고, 서명이 맞아야 한다. `MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT=1`일 때만 받는다. `stage: "app_attest"`는 검증을 구현하지 않았으므로 거부한다(`app_attest_unsupported`). challenge 하나는 한 번만 등록한다. 계정당 iOS 세션은 8개까지다(`device_quota_exceeded` 409).
- **기록**: `iosDeviceSessions/{sessionId}` = `{publicKey, firebaseAppId, requesterId, generation: 1, revoked: false, attestation: {stage: "debug"}, enrolledAtMs}`, `deviceKeys/{publicKey}` = `{role: "ios_requester", sessionId}`.
- **질문**: Android와 같은 grant·scope·lease·claim·영수증 순서다. 차이: 텍스트 질문은 원본을 읽지 않으므로 `sourceVersions`가 빈 배열이어야 하고(원본을 보내면 `invalid_request`), 빈 원본으로도 `settle_question`과 완료 snapshot이 된다. 정책은 `iosQuestion: true`인 항목만 쓴다. 기한은 50초 이내다.
- **영수증**: 서명 대상은 `JSON.stringify(["memoed-ios-question-receipt@1", <Android와 같은 12개 값>])`이다. 응답 `observation`은 `{"evidence":"device_signed_receipt","providerUsageObservedByServer":false,"deviceKeyAttestation":"debug"}`이다.
- **debug 단계 상한**: 익명 계정은 만드는 비용이 없으므로 계정별 한도만으로는 debug 등록을 묶지 못한다. 그래서 서버 전체 한도를 함께 둔다.
  - 프로세스 전체로 challenge·등록이 각각 분당 30회.
  - 하루(UTC) 등록 challenge 300개. Firestore 문서(`deviceEnrollmentBudget`)에 세므로 재시작해도 유지되고, 이틀 뒤 스윕이 지운다. 넘으면 `rate_limited` 429.
  - 계정별 challenge·등록 한도(분당 5회·하루 20회, Android 등록 challenge와 같은 버킷)와, 계정당 살아 있는 iOS 세션 8개.
  - `MEMOED_IOS_DEBUG_ALLOWED_UIDS`가 있으면 그 계정만 받는다.
- **세션 수명**: debug 세션은 등록 뒤 14일에 끝난다. 세션, `deviceKeys`, `requesterPrincipals` 기록에 `expiresAtMs`·`deleteAfterMs`를 넣는다. 만료 뒤에는 기기 proof, grant, 영수증이 거부되고, 그 세션은 계정 상한에서 빠진다. 기기는 다시 등록한다. grant 기록에는 원래부터 `deleteAfterMs`(기한 + 1일)가 있다.
- **debug 단계 끄기**: `MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT=0`으로 다시 시작하면 challenge 발급부터 거부한다(`debug_stage_disabled`). 이미 등록한 debug 세션은 새 grant와 영수증 확인이 바로 거부된다. 남는 것은 끄기 전에 받은 grant의 꼬리다. 그 기한(최대 50초) 안에는 scope·lease·claim 명령이 통과할 수 있지만, 확정(`question_verify_*`)은 거부되므로 결과가 확정되지 않는다.
- **세션 폐기와 상한 초기화** (운영자, 서버 호스트):

  ```bash
  docker compose exec authority node src/device-sessions.mjs --owner <uid> --workspace <workspaceId> --lane ios --session <sessionId>
  docker compose exec authority node src/device-sessions.mjs --owner <uid> --lane ios --reset-quota
  ```

  첫 줄은 세션을 `revoked: true`로 바꿔 proof·grant·영수증을 멈추고, 계정 상한에서 그 자리를 비운다. 둘째 줄은 그 계정의 경로별 세션 목록을 지운다(살아 있는 세션은 계속 동작하므로, 막으려면 먼저 폐기한다). `--lane`은 `ios`, `web`, `android`이고 결과는 JSON 한 줄이다.
- **한계**: debug 단계는 키가 Secure Enclave에 있는지 확인하지 않는다. 서버가 확인하는 것은 계정, 등록된 iOS 앱의 App Check, 등록 때 쓴 같은 키의 소유다. 하루 300개 challenge 예산은 서버 전체 것이라, 남용이 있으면 정상 시연 기기도 그날 등록하지 못할 수 있다. 시연 기간에는 허용 UID 목록으로 막는다.

## Web 클라우드 질문 (WebCrypto 키)

계약: Chrome 작업트리 `docs/execution/v5.5/web-question-authority-contract.md`. 확인 명령은 `/v0/web-question-verification`, 기기 역할은 `web_requester`다. 텍스트 질문만 받는다.

- **등록**: owner 전용 `begin_web_enrollment` `{operation, workspaceId, sessionId}` → `{nonce, issuedAtMs, expiresAtMs}`(32바이트, 30초, 한 번). `register_web_device`의 `enrollmentProof`는 base64url(JSON `{ownerId, workspaceId, sessionId, firebaseAppId, publicKey, nonce, issuedAtMs, expiresAtMs, signature}`)이고 서명 대상은 `JSON.stringify(["memoed-web-enrollment@1", <앞 8개 값>])`다. 두 명령 모두 Google 로그인 계정(`sign_in_provider: google.com`)만 받는다(`account_required` 403). 요청 App Check 토큰의 앱이 `firebaseAppId`와 같고 그 앱이 `MEMOED_WEB_APPS`에 있어야 한다. 두 명령 모두 계정별 한도(분당 5회·하루 20회)를 받는다. 계정당 web 세션은 8개까지다(세션 폐기 도구로 자리를 비운다).
- **질문**: 텍스트 grant는 원본(읽기 발췌) 1개 이상을 묶는다. 정책은 `webQuestion: true`인 `text_goal` `plan`·`explain`만 쓴다. 기한은 95초 이내다(Chrome goal 90초 + 시계 허용).
- **영수증**: `memoed-web-question-receipt@1`, 필드는 Android와 같다. 하드웨어 수준 검사 대신 세션의 폐기 여부와 앱 허용 목록을 본다.
- **CORS**: `OPTIONS /v0/authority`, `OPTIONS /v0/web-question-verification`은 204다. `Origin`이 `MEMOED_WEB_ORIGINS`와 정확히 같을 때만 `Access-Control-Allow-Origin: <그 origin>`, `Vary: Origin`, `Access-Control-Allow-Methods: POST`, `Access-Control-Allow-Headers: authorization, content-type, x-firebase-appcheck, x-memoed-requester-proof`, `Access-Control-Max-Age: 600`을 붙인다. POST 응답에도 같은 `Access-Control-Allow-Origin`과 `Vary`를 붙인다. `Access-Control-Allow-Credentials`는 보내지 않는다. 목록 밖 origin과 `Origin` 없는 앱 요청에는 CORS 헤더가 없다. web 경로를 끄면 `OPTIONS`는 예전처럼 405다.
- **한계**: WebCrypto의 non-extractable은 브라우저가 지키는 약속이다. 서버는 키가 하드웨어에 있는지 확인할 수 없다.

## 권위 export (route-acceptance)

`memoed-authority-export/v1`(M4-01 `route-acceptance.md`)을 Android·iOS·web 기기 질문 run에 대해 낸다.

- 권위는 `permit`(reserve 승인, 시각은 permit 발급 시각), `claim`(claim_measurement·claim_dispatch의 dispatch 승인), `revoke`(scope 첫 철회)를 그 결정을 내린 트랜잭션 안에서 `authorities/<워크스페이스>/questionEvents`에 쓴다.
- HTTP 층은 run을 이름에 담은 요청이 거부되면 기록한다. ID token과 App Check는 통과했지만 기기 증명이나 기기 역할의 앱 결속에서 막히면 `reject`, 영수증이 거부되면(`question_observation_unverified`) `reject`, 그 밖의 권위 거부는 `deny`다. 확인된 계정 아래에만 쓰고, 계정당 분당 60건·하루 2,000건, 서버 전체 분당 600건·하루 50,000건을 넘으면 기록하지 않는다. 버린 수는 한도별로 1분에 한 번 `question_event_dropped`(`limit: account|all`, `dropped`)로 남긴다(계정은 남기지 않는다). ID token이나 App Check가 없는 요청과 run이 없는 요청(`issue_device_challenge` 등)은 기록하지 않는다. 그래서 App Check 자체가 실패한 회차의 거부는 export에 나오지 않는다.
- 문서는 30일 뒤 보존 스윕이 지운다(Spark에는 TTL이 없다). 운영자는 서버 호스트에서 읽기 전용으로 낸다.

  ```bash
  docker compose exec authority node src/export-authority.mjs --owner <uid> --workspace <workspaceId> \
    --packet <packet_id> --from 2026-11-25T00:00:00Z --to 2026-11-26T00:00:00Z > authority-export.json
  ```

  결과는 `{schema, packet_id, window_start, window_end, events: [{run_id, kind, at}]}`이다. 한 계정·워크스페이스만 내므로 다른 계정의 run은 섞이지 않는다.

## 동기화 (계정 기반)

- **인증**: Firebase ID token의 `firebase.sign_in_provider`가 `google.com`이어야 하고 App Check도 통과해야 한다. 아니면 `account_required` 403이다. Firestore 경로는 계정 UID로 정한다.
- **네임스페이스**: 동기화 문서는 `sync:<workspaceId>` workspace에 둔다. 클라이언트가 같은 workspaceId를 써도 Android 질문 권위의 workspace(소스, sequence)와 섞이지 않는다.
- **`deviceId`와 기기 secret**: `sync_register_device`가 처음 등록할 때 32바이트 secret을 한 번만 돌려준다. 서버는 그 SHA-256만 저장한다. 이후 그 기기의 모든 요청(JSON·업로드·다운로드)에 `x-memoed-device-secret`이 있어야 하고, 서버는 constant-time으로 비교한다. 이미 등록된 deviceId를 다시 등록하면 `device_exists` 409이고, secret을 잃으면 새 deviceId로 등록한다.
- **상한**: 계정별 기기 수·scope 수·소스 수·원본 총량, 서버 전체 동시 업로드 수, 여유 공간 하한이 있다(진입점 계약 표). 철회됐고 저장된 원본이 없는 scope는 scope 수에서 빠지고, 철회된 기기는 기기 수에서 빠진다. 계정별 요청 상한도 있다. 읽기(`sync_receive`, 다운로드)는 분당 240회·하루 20,000회, 쓰기(나머지 동작, 업로드)는 분당 60회·하루 3,000회다. 기기 등록은 따로 분당 5회·하루 20회다. 업로드는 계정당 동시에 1개이고, 전역 슬롯(기본 4)은 본문 첫 바이트가 도착한 뒤에야 잡는다. 그래서 헤더만 보내는 연결은 다른 계정의 업로드를 막지 못한다. 첫 바이트가 5초 안에 오지 않거나, 본문이 30초 넘게 멈추거나, 전체 평균이 기준보다 느리면 `upload_too_slow` 408로 끊고 임시 파일을 지운다. 느림이나 불일치로 실패한 계정은 60초 동안 업로드할 수 없다(429). 넘으면 `sync_quota_exceeded` 409, `rate_limited` 429, `sync_storage_unavailable` 507이다. 계정 수량은 Firestore `syncAccounts/<hash>`에 기록한다. 원본 총량은 디스크의 계정 디렉터리 합계로 계산한다. 같은 계정의 수량 검사는 프로세스 안에서 직렬화한다.
- **`POST /v0/sync`**: 본문을 읽기 전에 인증한다. 아래 동작을 받고, 필드는 정확히 일치해야 하며 본문은 384 KiB까지다.

  | operation | 연결 | 비고 |
  |---|---|---|
  | `sync_register_device` | 기기 문서, secret, 수량 슬롯을 한 트랜잭션에서 만든다 | secret은 이때 한 번만 돌려준다 |
  | `sync_rotate_device_secret` | 새 secret 발급, 기존 secret 폐기 | 기존 secret, 또는 5분 안의 Google 로그인(ID token `auth_time`). 현재보다 60초 넘게 미래인 `auth_time`은 인정하지 않는다 |
  | `sync_revoke_device` | secret을 먼저 지우고, 그 기기가 보내거나 받는 scope(발신·수신 기기 동등 조회 2회)를 철회해 파일을 지운 뒤, 기기 문서와 슬롯을 지운다. 감사 로그 `sync_device_revoked`(계정·기기는 해시 앞 16자) | 계정 Google token과 App Check만 있으면 된다(secret 불필요) |
  | `sync_record_source` | 권위 `recordSource` | 정정(revision 증가)·tombstone(`deleted: true`). 현재 버전이 아닌 원본 파일을 지우고, tombstone이면 그 소스의 모든 파일을 지운다. 기록된 적 없는 소스의 tombstone은 문서를 만들지 않고 400으로 거부한다. secret 확인과 수량 확인은 계정 잠금 안에서 한다. |
  | `sync_approve` | `approve` | `explicitRequest: true` 필수. 클라이언트의 주장이다. |
  | `sync_publish` / `sync_receive` | `publish` / `receive` | receive는 수신자만 |
  | `sync_activate_original` | `activateOriginal` | 업로드 후에만 |
  | `sync_stop_original` | `stopOriginal` → 파일 삭제 → `confirmPurge` | |
  | `sync_withdraw_excerpt` / `sync_revoke` | `withdrawExcerpt` / `revoke` → purge | |
  | `sync_purge_originals` | purging 상태 원본의 파일 삭제 → `confirmPurge` | 발신자만 |

  `recordUpload`와 `confirmPurge`는 클라이언트 동작이 아니다. 업로드 경로가 바이트를 저장하고 검증한 뒤에만, purge가 파일을 지운 뒤에만 서버가 호출한다.
- **`POST /v0/sync-original`**(업로드, 발신자만):
  - 헤더: `x-memoed-workspace`, `x-memoed-device`, `x-memoed-scope`, `x-memoed-source`, `x-memoed-sha256`, `content-type: application/octet-stream`, `content-length`
  - 본문을 읽기 전에 인증과 scope·원본 선언(크기·SHA-256·상태)을 확인한다.
  - 본문을 읽기 전에 계정 총량과 여유 공간 하한도 확인한다.
  - 본문은 `stream.pipeline`으로 스트리밍하면서 해시를 계산한다. 선언과 다르거나 업로드 상한을 넘거나 연결이 끊기면 임시 파일까지 지운다. 디스크의 파일 크기를 다시 확인한 뒤에만 이름을 바꿔 공개한다.
- **`GET /v0/sync-original`**(다운로드, 수신자만): 같은 헤더를 쓴다. 현재 게시본이고, 원본 상태가 `active`이고, 선언한 SHA-256이 맞을 때만 파일을 보낸다. 전송은 `stream.pipeline`으로 하므로 클라이언트가 끊으면 파일 스트림도 닫힌다. 다른 메서드는 405와 `Allow: GET, POST`다.
- **저장**(`server/src/original-store.mjs`):
  - 경로: `<root>/<owner>/<workspace>/<source>/<source version>/<scope>/<content sha256>`
  - 모든 경로 조각이 입력의 SHA-256이라 클라이언트 문자열이 경로에 들어가지 않는다. 경로가 root 밖으로 나가는지도 다시 검사한다.
  - 파일은 0600, 디렉터리는 0700이다.
  - Cloud Storage와 Blaze는 쓰지 않는다.

### 기기 secret 분실·폐기 복구

- **secret을 잃었지만 기기는 내 것**: 같은 기기에서 Google로 다시 로그인한 직후(5분 안) `sync_rotate_device_secret`을 보낸다. 새 secret을 받고 예전 secret은 즉시 무효가 된다.
- **기기를 잃었거나 버린다**: 다른 기기에서 같은 계정으로 `sync_revoke_device`(`deviceId` = 잃은 기기)를 보낸다. 그 기기가 보내거나 받던 scope가 철회되고 원본 파일이 지워지며, 기기 슬롯과 scope 슬롯이 반환된다. 같은 `deviceId`는 다시 등록할 수 있다.
- **계정 자체가 탈취됐다**: Admin SDK의 `revokeRefreshTokens(uid)`로 그 사용자의 refresh token을 폐기하거나, 콘솔 Authentication → Users에서 계정을 사용 중지한다(콘솔에는 토큰만 폐기하는 버튼이 없다). 서버는 `verifyIdToken(token, true)`로 폐기·사용 중지를 확인하므로, 폐기 시각 이전에 발급된 ID token은 거부된다. 그다음 기기를 모두 `sync_revoke_device`로 지운다.

### 동기화 위협 모델 (같은 계정 안)

계정 자격(Google 로그인 ID token과 App Check)을 가진 클라이언트는 서버에 같은 사용자로 보인다. 기기 secret으로 이미 등록된 다른 기기를 사칭하는 것은 막았지만, 다음은 남는다.

- **다른 기기 scope 파괴**: 계정 클라이언트는 새 기기를 등록할 수 있고(상한 안에서), 같은 workspace의 소스를 정정·tombstone할 수 있다. 그러면 다른 기기가 만든 scope의 원본이 `purging`으로 바뀌고 게시가 멈춘다. 다른 기기의 scope를 직접 철회하거나 그 원본을 지우는 것은 발신 기기 secret이 있어야 한다.
- **`explicitRequest` 미확인**: `sync_approve`의 `explicitRequest: true`는 클라이언트의 주장이다. 서버는 사용자가 실제로 승인 화면을 눌렀는지 확인하지 않는다.
- **위조 본문을 통한 간접 프롬프트 주입**: 등록된 기기라면 임의의 컬렉션·발췌 본문을 게시할 수 있다. 수신 기기는 그 본문을 같은 계정의 다른 기기가 보낸 데이터로만 다뤄야 한다.
- **수신 측 제약**: 수신 본문(컬렉션·발췌)을 원본의 근거로 쓰지 않는다. AI 프롬프트에는 신뢰하지 않는 데이터로 넣고 지시로 따르지 않는다. 근거 인용은 수신 기기가 다시 확인한 원본 파일(SHA-256 대조)로만 한다. 이 제약은 클라이언트 구현 범위이며 이번 서버 작업에서는 검증하지 않았다.

### 삭제 이행과 보존

- **수신 검증 순서**: `sync_receive`는 scopeId 형식, 기기 secret, scope 존재와 수신 기기 일치를 먼저 확인한다. 그다음에만 dirty 표시를 쓴다.
- **dirty 표시**: 파일을 남길 수 있는 변경(정정·tombstone, scope 철회·원본 중지·발췌 철회, 기기 철회, 수신)은 커밋 전에 Firestore `syncDirty/<요청별 무작위 키>`에 표시를 쓴다. 파일 삭제와 `confirmPurge`가 끝난 뒤 그 요청의 표시만 지운다. 수신은 `purging`이 생길지 미리 알 수 없으므로 매번 표시를 쓰고 지운다(수신 1회에 쓰기 2회 추가).
- **reconciler**: 시작 후 30초와 이후 10분마다 dirty 표시만 읽어 마무리한다. 5분이 안 된 표시는 아직 진행 중인 요청의 것일 수 있으므로 건너뛴다. 깨끗한 상태라면 문서를 읽지 않는다(목록 조회 1회). 전체 `selectedSync` 훑기는 하루 한 번이다. 한 실행 안에서 소스의 현재 버전은 파일 삭제에 성공한 뒤에만 캐시한다. 그래서 정정·tombstone·철회 커밋과 파일 삭제 사이에 프로세스가 죽어도 다음 실행에서 마무리된다. 철회됐고 원본이 없는 scope는 최소 철회 기록만 남긴다: `sync:false`, `sources: []`, payload·원본 제어·본문 없음, 30일 뒤 삭제(`deleteAfterMs`와 TTL). effect 바인딩(`selectedSyncEffects`)은 지우고 scope 수에서도 뺀다. 철회 기록으로 줄이는 것도 권위 변경이므로 workspace sequence를 1 올린다. 수신 기기는 다음 `sync_receive`에서 403이 아니라 `sync:false`를 받으므로, Core의 `scope_unavailable` 처리가 설치된 projection을 비운다(memoed-cli로 확인). 같은 scopeId는 기록이 남은 30일 동안 다시 승인할 수 없다(`scope_conflict`). 기록의 `payloadSha256`은 철회된 payload의 해시 대신 고정값(`sha256("memoed-sync-revoked@1")`)이다. Core가 이 필드에 올바른 SHA-256을 요구하므로 비울 수는 없다. reconciler와 기기 철회는 철회 기록을 건너뛴다.

  **30일 넘게 오프라인이던 수신 기기**: 기록이 지워진 뒤에 연결하면 `sync_receive`는 `sync:false` 대신 403(`authority_denied`)을 받는다. 서버는 그 scope가 철회됐는지 더 이상 알 수 없다. 클라이언트 지침: 이미 설치한 적 있는 scope에서 403을 받으면 철회된 것으로 보고 그 scope의 projection과 원본 사본을 지운다. 처음 보는 scope의 403은 권한 오류로 다룬다.
- **단계 분리**: 정비의 세 단계(임시 파일, 보존 스윕, reconciler)는 각각 실패를 기록하고(`maintenance_stage_failed`) 다음 단계로 넘어간다.
- **임시 파일**: 시작할 때 포트를 열기 전에, 그리고 주기 작업마다 1시간보다 오래된 `.upload-*`를 지운다. owner 해시 디렉터리(64자 hex)만 순회하고, 읽을 수 없거나 사라진 항목(EACCES·EPERM·ENOENT)은 건너뛴다. 시작 시 정리가 실패해도 로그(`startup_cleanup_failed`)만 남기고 기동을 계속한다.
- **보존 스윕 (Spark에서는 스윕이 필수)**: 같은 주기로 `deleteAfterMs`가 지난 문서를 지운다. 대상은 서버가 `deleteAfterMs`를 쓰는 모든 collection group(`server/src/maintenance.mjs`의 `retentionCollections`, 32개)이다. 철회 기록이 남은 `selectedSync`를 포함하고(살아 있는 scope에는 `deleteAfterMs`가 없다), 운영에서 라우팅하지 않는 Windows·relay 기록도 넣었다. `tests/security-review-7.test.mjs`가 소스에서 `deleteAfterMs`를 쓰는 모든 기록을 찾아 목록에 있는지 확인한다. 한 실행에서 collection마다 100개씩 반복해 지우고, 남은 것이 없거나 2,000개에 이르거나 한 배치가 아무것도 지우지 못하면 다음 collection으로 넘어간다. 10분마다 돌므로 collection 하나에서 하루 288,000개까지 지울 수 있다. 소유자 한도(기기 challenge 하루 3,000회 등)로 생기는 양보다 크다. 상한에 걸리면 `retention_sweep_capped`를 남긴다. 비용: 빈 collection도 쿼리마다 읽기 1회로 계산되므로 실행마다 최소 32회, 하루 약 4,600회 읽기다. 지운 문서마다 읽기 1회와 삭제 1회가 더 든다. relay sweep과는 별개로 돈다.
- **색인**: 스윕 쿼리(`deleteAfterMs <=`, collection group)는 collection group마다 `deleteAfterMs` 단일 필드 색인(COLLECTION_GROUP, 오름차순)이 있어야 한다. 정의는 [server/firestore.indexes.json](../../server/firestore.indexes.json)에 있다. collection 범위의 기본 색인 3종(오름차순·내림차순·array-contains)은 그대로 둔다. 운영 DB에는 처음 8개 collection group의 색인만 있으므로 나머지는 `firebase deploy --only firestore:indexes`로 추가한다(배포 순서 8). 색인이 없으면 그 collection만 `retention_sweep_failed`(`FAILED_PRECONDITION`)를 남기고 넘어간다.
- **Firestore TTL (결제 연결 시 선택)**: 서버는 `deleteAfterMs`가 있는 문서에 같은 시각의 Timestamp 필드 `deleteAt`을 함께 쓴다(읽을 때는 제거한다). TTL 정책은 결제가 연결된 프로젝트에서만 켤 수 있다. 운영 프로젝트(Spark)에서는 `403 has billing disabled`로 거부되었다(2026-11-25). 그래서 지금은 위 스윕이 유일한 삭제 경로다. 결제를 연결하면 TTL을 두 번째 경로로 켤 수 있다.

## 정책 파일

[config/policies.example.json](config/policies.example.json)은 저장소의 Android provisioning 등록 설정과 값이 같다. 기준은 `FirstValueJourneyTest`의 schemaVersion 2 등록 fixture다.

| workflow | task | id | digest |
|---|---|---|---|
| `ptt_goal` | `ptt_asr` / `plan` / `explain` | `asr-policy` / `plan-policy` / `explain-policy` | `1…1` / `2…2` / `3…3` (64자) |
| `text_goal` | `plan` / `explain` | `text-plan-policy` / `text-explain-policy` | `4…4` / `5…5` |

모든 정책이 `attempts: 1`, `cloudAttempts: 1`, `countTokens: true`, `androidQuestion: true`다. iOS·web 경로를 열면 같은 파일에 `iosQuestion: true`(`ptt_goal` 3개, `text_goal` 2개) 또는 `webQuestion: true`(`text_goal` `plan`·`explain`) 정책을 더한다. 한 정책은 한 기기 경로에만 속한다(플래그를 둘 이상 켜면 시작 거부). id는 기기 등록 파일(iOS `memoed-ios-registration-v1.json`의 `policies`·`textPolicies`, web IndexedDB 등록의 `policies`)과 같아야 한다. digest는 내용 해시가 아니라, 기기 등록 파일과 서버가 같은 값을 쓰는지 대조하는 식별자다. 바꾸려면 기기 등록 파일의 `policies`·`textPolicies`도 함께 바꿔야 한다.

실제 `config/policies.json`과 SHA-256 만들기(호스트의 `~/memoed-authority` 기준):

```bash
cp policies.example.json config/policies.json     # 배포 순서에서 scp한 파일
sha256sum config/policies.json | cut -d' ' -f1    # 이 값을 .env의 MEMOED_POLICY_CATALOG_SHA256에 넣는다
```

예시 파일을 그대로 쓰면 SHA-256은 `41b397ab22752d2c62e3c358420c8de2a51bc301daf8d5fc11fb2812390d669e`이다. 한 바이트라도 바꾸면 다시 계산한다.

## 배포 구조

```text
client ──HTTPS──▶ Cloudflare (proxied, SSL Full strict)
                    │ Origin CA 인증서
                    ▼
          운영 서버:443 host nginx 1.18 (systemd, 다른 vhost와 공존)
                    │ /v0/authority, /v0/{android,ios,web}-question-verification (64 KiB)
                    │ /v0/sync (384 KiB), /v0/sync-original (101 MiB, 스트리밍), /healthz
                    ▼
          127.0.0.1:2630 ─ docker publish ─▶ memoed-authority 컨테이너 0.0.0.0:2630 (bridge)
                    │ Admin SDK (서비스 계정)          │ 원본 파일
                    ▼                                  ▼
          운영 Firebase Auth · Firestore · App Check   named volume memoed-authority-originals
          (memoed-app-20261125)                        → /var/lib/memoed/originals
          android.googleapis.com/attestation/status (등록 시 폐기 목록)
```

- 컨테이너는 bridge 네트워크에서 `0.0.0.0`에 listen하고, Docker는 호스트 loopback `127.0.0.1:2630`에만 게시한다.
- 컨테이너 환경은 compose `environment`에 나열한 변수뿐이다. `.env`는 compose 보간에만 쓴다.
- 루트 파일 시스템은 `read_only`다. 쓸 수 있는 곳은 원본 volume과 `/tmp` tmpfs뿐이다. 새 named volume은 이미지의 `/var/lib/memoed/originals`(node:node 0700)를 복사해 시작한다.
- 설정 오류(exit 78)도 `restart: unless-stopped` 때문에 Docker backoff를 두고 재시작을 반복한다. `docker logs memoed-authority`의 `authority_refused` 줄로 확인한다.

### HTTPS 방식: Cloudflare proxy + Origin CA (추천)

- 호스트의 80·443은 systemd nginx가 이미 쓰고 있다. Caddy가 자동 인증서를 받으려면 그 포트가 필요하므로 제외한다.
- cloudflared tunnel은 컨테이너와 tunnel token을 새로 관리해야 한다. 이 호스트의 공개 서비스는 nginx vhost로 운영하고 443도 이미 열려 있어 tunnel로 얻는 이점이 작다.
- 호스트 관례인 certbot HTTP-01은 실패할 수 있다. 레코드가 proxied이고 Cloudflare "Always Use HTTPS"가 켜져 있으면 갱신 요청이 origin 443으로 돌아가기 때문이다. Origin CA 인증서는 갱신 주기가 길고 Full (strict)를 만족한다. 대신 Cloudflare를 거치지 않는 클라이언트는 이 인증서를 신뢰하지 않는다.
- Cloudflare–origin 구간을 평문으로 두지 않는다. 요청에 Firebase ID token이 실리기 때문이다.
- SSL 모드는 영역 전체를 바꾸지 않고 Configuration Rule(호스트 `api.memoed.app`)로 Full (strict)를 지정한다. 영역의 현재 모드는 조회하지 않았다.

## 파일

| 파일 | 내용 |
|---|---|
| [Dockerfile](Dockerfile) | `node:26.13.1-trixie-slim` digest 고정. `test` 단계는 합성 unit 시험을 돌린다. `runtime` 단계는 운영 의존성, `src`, 원본 디렉터리만 담고 `node` 사용자로 `node src/serve.mjs`를 실행한다. |
| [Dockerfile.dockerignore](Dockerfile.dockerignore) | 저장소 루트 context에서 `server/`의 필요한 파일과 smoke 스크립트만 보낸다. |
| [compose.yml](compose.yml) | bridge 네트워크와 loopback 게시, 읽기 전용 FS, `/tmp` tmpfs(`noexec,nosuid,nodev`), `cap_drop: ALL`, 512 MiB, CPU 1, `nofile` 4096, compose secret 하나, 정책 파일, 원본 named volume, 동기화 상한 기본값, healthcheck |
| [.env.example](.env.example) | 키 이름과 비밀이 아닌 기본값(포트, 프로젝트 ID) |
| [config/policies.example.json](config/policies.example.json) | 정책 파일 예시(비밀 아님) |
| [nginx/api.memoed.app.conf](nginx/api.memoed.app.conf) | nginx 1.18용 설정. 80→443 redirect, Origin CA, Authenticated Origin Pulls(`ssl_verify_client on`), Cloudflare real IP(직접 설정, recursive), Cloudflare 범위 밖 403, HSTS, IPv6 /64 단위 제한 키, `limit_req`·`limit_conn`, `GET /healthz`. 본문 상한은 경로별로 둔다: 기본 64 KiB, `/v0/sync` 384 KiB, `/v0/sync-original`만 99,000,000 바이트·600초·요청 버퍼링 없음. |
| [nginx/cloudflare-ips.txt](nginx/cloudflare-ips.txt) | Cloudflare edge 범위 목록(2026-11-25). geo 허용 목록과 `set_real_ip_from`의 단일 출처 |
| [nginx/check-default-server.sh](nginx/check-default-server.sh) | `nginx -T` 결과를 읽어, 이 vhost가 다른 server와 함께 쓰는 주소의 기본 서버이면 exit 1. 설치·reload 전에 실행한다 |
| [../../server/firestore.indexes.json](../../server/firestore.indexes.json) | 보존 스윕 쿼리용 `deleteAfterMs` collection group 색인(스윕 대상 collection group마다 하나) |
| [nginx/generate-cloudflare-snippets.sh](nginx/generate-cloudflare-snippets.sh) | 목록 하나에서 `memoed-cloudflare-ips.geo`와 `memoed-cloudflare-real-ip.conf`를 함께 만든다. IPv4는 /8, IPv6는 /16보다 넓은 범위를 거부한다 |
| [transport-smoke.mjs](transport-smoke.mjs) | 자격 없이 HTTP 경계만 확인한다(9항목). `--probe <origin>`은 실행 중인 서비스를, `--self`는 운영과 같은 라우팅의 fail-closed 포트를 임시 loopback 포트에 띄워 확인한다. Firebase를 호출하지 않는다. |

## 배포 직전에 필요한 것

1. **서비스 계정 JSON 키**(`secrets/firebase-admin.json`, chmod 600, 소유 uid 1000). 이 작업은 키를 만들지 않았다. 필요한 권한은 다음과 같다.
   - Firestore 읽기·쓰기(권위, 동기화 목록, tombstone): `roles/datastore.user`
   - ID token 폐기 확인(`checkRevoked`): `roles/firebaseauth.viewer`
   - App Check 검증은 공개 JWKS만 쓰므로 추가 역할이 필요 없다. 원본은 서버 디스크에 두므로 Cloud Storage 역할도 필요 없다.
   - 조직 정책 `iam.disableServiceAccountKeyCreation`이 걸려 있으면 JSON 키를 만들 수 없다. 권한이 넓은 Admin SDK 기본 계정 대신 전용 계정을 권한다.
2. **Google 로그인 활성화**(동기화): 콘솔 Authentication → Sign-in method에서 Google 공급자를 켠다(프로젝트 지원 이메일 필요). 서버가 요구하는 것은 ID token의 `sign_in_provider`가 `google.com`인 것뿐이다. 아래 클라이언트 설정은 공식 문서에 나오는 일반 요구이며 이 작업에서는 확인하지 않았다.
   - Android: 두 Android 앱에 서명 인증서 SHA-1·SHA-256 지문을 등록하고 `google-services.json`을 다시 받는다.
   - iOS: `GoogleService-Info.plist`의 `REVERSED_CLIENT_ID`를 URL scheme으로 등록한다.
   - Chrome 웹: Authentication → Settings → Authorized domains에 앱 도메인을 추가한다.
   - Chrome 확장: MV3에서는 `chrome.identity`로 Google OAuth token을 받아 `GoogleAuthProvider.credential`로 로그인하는 방식이 일반적이다. GCP에 Chrome 확장용 OAuth 클라이언트(확장 ID)가 필요하다.
3. **App Check 앱 ID**(`MEMOED_APP_CHECK_APP_IDS`)와 **Android 앱 설정**(`MEMOED_ANDROID_APPS`):
   - 콘솔 프로젝트 설정의 앱 ID(`1:945491060637:…`)
   - 두 Android 패키지의 서명 인증서 SHA-256(debug keystore, 출시 keystore)
   - 각 앱의 App Check Debug provider와 시연 기기 debug token 등록
4. **원본 volume**: compose가 named volume `memoed-authority-originals`를 만들어 컨테이너의 `/var/lib/memoed/originals`에 붙인다. 호스트 위치는 `docker volume inspect memoed-authority-originals --format '{{ .Mountpoint }}'`로 확인한다. 기본 Docker root라면 `/var/lib/docker/volumes/memoed-authority-originals/_data`다. 디스크를 다른 컨테이너와 나누지 않도록 "원본 volume을 별도 파일시스템에 두기" 절차로 `/srv/memoed-originals`(크기 고정 ext4)에 묶기를 권한다. 백업은 설정하지 않았다.
5. **정책 파일**(`config/policies.json`)과 그 SHA-256: 위 절차를 따른다.
6. **Firestore**: Native 모드 기본 DB를 확인하고 `server/firestore.rules`(클라이언트 전면 거부)를 배포한다. 예: `firebase deploy --only firestore:rules --project memoed-app-20261125`. 이 작업에서는 배포하지 않았다.
7. **외부 HTTPS**: 컨테이너가 `android.googleapis.com`(폐기 목록)과 Google 인증 endpoint로 나갈 수 있어야 한다.
8. **Firestore 색인**: `server/firestore.indexes.json`의 `deleteAfterMs` collection group 색인(32개)을 배포한다. 예: `cd server && firebase deploy --only firestore:indexes --project memoed-app-20261125`. 이미 있는 8개는 그대로 유지된다. TTL 정책은 결제를 연결했을 때만 선택한다. Spark에서는 스윕이 필수다.
9. **완화 설정 확인**: `.env`의 `MEMOED_ALLOW_DEBUG_ANDROID_APP`, `MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT`. 시연 기간에 켰다면 심사 종료 뒤 "시연 뒤 debug 항목 폐기" 절차로 끈다.
10. Cloudflare Origin CA 인증서, DNS 레코드, Configuration Rule, Rate limiting rule, Authenticated Origin Pulls 활성화와 origin pull CA 설치(아래 순서), nginx용 Cloudflare 범위 파일.

## 배포 순서

저장소 루트에서, 배포할 커밋을 체크아웃한 상태로 실행한다.

```bash
SHA=$(git rev-parse --short=12 HEAD)
docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target test .
docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target runtime -t memoed-authority:$SHA --load .
docker run --rm memoed-authority:$SHA node deploy/transport-smoke.mjs --self
docker save memoed-authority:$SHA | gzip | ssh 운영 서버 'gunzip | docker load'
ssh 운영 서버 'mkdir -p ~/memoed-authority/secrets ~/memoed-authority/config && chmod 700 ~/memoed-authority/secrets'
scp deploy/server/compose.yml deploy/server/.env.example deploy/server/config/policies.example.json \
  deploy/server/nginx/api.memoed.app.conf deploy/server/nginx/cloudflare-ips.txt \
  deploy/server/nginx/generate-cloudflare-snippets.sh deploy/server/nginx/check-default-server.sh 운영 서버:memoed-authority/
```

호스트에서:

```bash
cd ~/memoed-authority
cp .env.example .env && chmod 600 .env        # MEMOED_AUTHORITY_IMAGE_TAG=$SHA, 앱 ID, Android 앱, 정책 SHA-256 기입
cp policies.example.json config/policies.json
# secrets/firebase-admin.json 배치
sudo chown 1000:1000 secrets/firebase-admin.json config/policies.json
chmod 600 secrets/firebase-admin.json && chmod 644 config/policies.json
sha256sum config/policies.json                # .env의 MEMOED_POLICY_CATALOG_SHA256과 같아야 한다
docker compose config --quiet
docker compose up -d --wait
docker logs memoed-authority | head -1        # authority_listening
docker exec memoed-authority node deploy/transport-smoke.mjs --probe http://127.0.0.1:2630
docker volume inspect memoed-authority-originals --format '{{ .Mountpoint }}'
```

nginx 설치. 순서가 중요하다. 인증서·origin pull CA·snippet이 모두 놓인 뒤에 `nginx -t`를 실행한다.

**기본 서버를 빼앗지 않는다.** nginx는 같은 주소·포트(`0.0.0.0:443` 등)를 쓰는 server 가운데 `default_server`로 표시한 것, 없으면 처음 읽은 것을 기본 서버로 쓴다. 기본 서버는 Host(또는 TLS SNI)가 어느 `server_name`과도 맞지 않는 요청을 모두 받는다. `sites-enabled`는 파일 이름 순서로 읽히므로 `api.memoed.app.conf`라는 이름은 다른 vhost보다 앞설 수 있다. 실제로 2026-11-25 운영 설치 때 이 vhost가 `0.0.0.0:443`의 기본 서버가 되어, 다른 호스트 이름 요청이 이 vhost의 클라이언트 인증서 요구에 걸려 42초 동안 400을 받았다. 그래서 링크 이름을 `zz-api.memoed.app.conf`로 하고, 이 설정에는 `default_server`를 쓰지 않는다. vhost 안에서는 기본 서버가 되는 것을 막을 수 없으므로, reload 전에 [nginx/check-default-server.sh](nginx/check-default-server.sh)로 `nginx -T` 결과를 검사한다. 이 vhost가 다른 server와 함께 쓰는 주소의 기본 서버이면 exit 1로 멈춘다. 배포 순서의 scp 목록에 이 스크립트를 함께 보낸다.

1. Cloudflare 대시보드 → SSL/TLS → Origin Server에서 `api.memoed.app` Origin CA 인증서(PEM)를 만든다.
2. 아래 "Authenticated Origin Pulls(영역 단위 사용자 인증서)" 절차의 1–3단계를 마친다. 그러면 `/etc/ssl/memoed/cloudflare-origin-pull-ca.pem`이 생긴다.
3. 호스트에서:

```bash
sudo install -d -m 700 /etc/ssl/memoed
sudo sh -c 'umask 077; cat > /etc/ssl/memoed/api.memoed.app.pem'   # Origin CA 인증서 붙여넣기 후 Ctrl-D
sudo sh -c 'umask 077; cat > /etc/ssl/memoed/api.memoed.app.key'   # 개인 키 붙여넣기 후 Ctrl-D
test -s /etc/ssl/memoed/cloudflare-origin-pull-ca.pem               # 2단계에서 설치한 CA
sudo sh ~/memoed-authority/generate-cloudflare-snippets.sh ~/memoed-authority/cloudflare-ips.txt /etc/nginx/snippets
sudo cp ~/memoed-authority/api.memoed.app.conf /etc/nginx/sites-available/api.memoed.app.conf
# zz- 접두사: 이 vhost를 마지막에 읽게 해 기본 서버가 되지 않게 한다(아래 설명).
sudo ln -s /etc/nginx/sites-available/api.memoed.app.conf /etc/nginx/sites-enabled/zz-api.memoed.app.conf
sudo nginx -t && sudo nginx -T 2>/dev/null | sh ~/memoed-authority/check-default-server.sh && sudo systemctl reload nginx
# origin은 Cloudflare 인증서가 없는 직접 접속을 TLS 단계에서 거절한다(기대값 400).
curl -sk -o /dev/null -w '%{http_code}\n' --resolve api.memoed.app:443:127.0.0.1 https://api.memoed.app/healthz
```

서비스 자체는 `docker exec memoed-authority node deploy/transport-smoke.mjs --probe http://127.0.0.1:2630`으로 확인한다. Cloudflare를 거친 정상 경로(`{"status":"ok"}`)는 DNS를 연결한 뒤 아래 "DNS와 확인"에서 본다.

Firestore 색인(배포 전 한 번, 로컬에서 실행. 이 작업에서는 실행하지 않았다). 새 collection group을 스윕에 더하면 `firestore.indexes.json`도 함께 고친다(시험이 둘이 같은지 확인한다):

```bash
cd server && firebase deploy --only firestore:indexes --project memoed-app-20261125
```

Firestore TTL 정책(선택. 결제가 연결된 프로젝트에서만 된다. Spark에서는 `403 has billing disabled`로 거부되고 스윕이 필수다):

```bash
for group in androidEnrollmentChallenges androidEnrollmentEvidence androidQuestionEffects androidQuestionScopes \
  androidQuestionEvidence deviceNonces provisioning selectedSync questionEvents \
  iosEnrollmentChallenges iosEnrollmentEvidence iosQuestionScopes iosQuestionEffects \
  iosQuestionEvidence webEnrollmentNonces webEnrollmentEvidence webQuestionScopes webQuestionEffects \
  webQuestionEvidence iosDeviceSessions deviceKeys requesterPrincipals deviceEnrollmentBudget \
  deviceEnrollmentOwners androidDeviceSessions webDeviceSessions windowsQuestionScopes \
  windowsQuestionSources windowsQuestionEffects windowsQuestionEvidence windowsQuestionRevocations \
  relayNonces; do
  gcloud firestore fields ttls update deleteAt --collection-group="$group" --enable-ttl --project=memoed-app-20261125
done
```

### 원본 volume을 별도 파일시스템에 두기

같은 호스트에 컨테이너 55개와 CI runner가 디스크를 같이 쓴다. 원본이 루트 파일시스템을 채우지 못하게, 크기가 고정된 파일시스템에 둔다(호스트, root 권한).

```bash
sudo fallocate -l 20G /srv/memoed-originals.img            # 크기는 계정 수 × MEMOED_SYNC_ACCOUNT_MAX_BYTES + 여유
sudo mkfs.ext4 -F /srv/memoed-originals.img
sudo install -d -m 755 /srv/memoed-originals
echo '/srv/memoed-originals.img /srv/memoed-originals ext4 loop,nodev,nosuid,noexec 0 2' | sudo tee -a /etc/fstab
sudo mount /srv/memoed-originals
# mkfs가 만든 root 소유 lost+found를 피해 한 단계 아래 data를 원본 디렉터리로 쓴다.
sudo install -d -o 1000 -g 1000 -m 700 /srv/memoed-originals/data
```

그다음 `compose.yml`의 `volumes.originals`를 이 경로에 묶는다. 서비스 쪽 마운트(`originals:/var/lib/memoed/originals`)는 바꾸지 않는다.

```yaml
volumes:
  originals:
    name: memoed-authority-originals
    driver: local
    driver_opts: { type: none, o: bind, device: /srv/memoed-originals/data }
```

이미 named volume을 만든 뒤라면 `docker compose down` 다음 `docker volume rm memoed-authority-originals`로 지우고 다시 올린다(원본이 지워진다). 파일시스템이 가득 차면 업로드는 `MEMOED_SYNC_MIN_FREE_BYTES` 하한 때문에 507로 먼저 거부된다.

### 업로드 속도 기준

- 진행 중에도 1초마다(또는 idle 값마다) 누적 바이트가 `(경과 시간 − idle 허용) × 최저 속도` 이상인지 확인한다. 그래서 조금씩 흘려보내는 본문은 전체 마감보다 훨씬 먼저 끊긴다.
- 클라이언트가 연결을 끊으면(첫 바이트 전후 모두) 본문 스트림을 즉시 끝내고 `upload_aborted`로 정리한다. 계정 슬롯과 전역 슬롯이 바로 풀린다. 본문이 다 도착한 뒤라도 서버가 읽기 전에 연결이 닫혔으면 같은 중단으로 본다. 한 번의 끊김은 냉각 대상이 아니지만, 64 KiB도 받지 못한 끊김이 10분 안에 3번 연속되면 30초 동안 업로드를 막는다. 다른 결과(성공이나 다른 오류)가 나오거나 10분이 지나면 연속 횟수는 처음부터 센다.
- 본문 스트림은 소비되기 전에 끊겨도 처리되지 않은 `'error'`가 나지 않도록 리스너를 먼저 단다. 여유 공간 확인과 디렉터리 생성은 첫 바이트를 기다리기 전에 끝낸다. 그래도 놓친 예외는 프로세스 안전망이 `uncaught_exception`(오류 코드만)으로 기록하고, 정상 종료를 시도한 뒤 exit 1로 끝낸다. compose `restart: unless-stopped`가 다시 띄운다.
- 업로드는 바이트를 저장하기 전에 `upload` dirty 표시를 쓰고, 기록이 끝나면 지운다(업로드 1회에 쓰기 2회 추가). 표시 쓰기가 실패해도 업로드는 계속하고 `sync_mark_failed`를 남긴다.
- `recordUpload`가 실패하면 원본의 상태로 판단한다. `pending`(기록된 파일 없음)이면 저장된 파일을 지우고, `uploaded`·`active`면 이미 기록된 같은 내용의 파일이므로 남긴다. 지우기에 실패하면 표시가 남아 reconciler가 계정 잠금 안에서, 원본이 아직 `pending`일 때만 지운다. `upload` 표시는 업로드가 끝날 시간을 넘긴 15분 뒤부터 처리한다.
- 시작할 때 `첫 바이트 + idle + ⌈최대 업로드 ÷ 최저 속도⌉`가 요청 수신 상한 600초 안에 들어가는지 확인하고, 넘으면 시작을 거부한다(`MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND`). 기본값은 5 + 30 + 378 = 413초다. `MEMOED_SYNC_UPLOAD_*` 값의 상한은 2³¹−1이다.

- 서버의 HTTP 요청 수신 상한이 600초이므로, 최대 업로드 99,000,000 바이트가 그 안에 끝나려면 평균 약 165 KB/s가 필요하다. 기본 최저 속도 262,144 B/s(256 KiB/s, 약 2 Mbps)이면 최대 파일이 30초 여유를 더해 약 408초에 끝나야 한다.
- 기한은 `30초 + 크기 ÷ 최저 속도`라서, 수 MB 파일은 느린 모바일 업링크(1 Mbps 이하)에서도 30초 여유 안에 끝난다. 큰 파일은 2 Mbps보다 느린 링크에서 `upload_too_slow`가 날 수 있다.
- 첫 바이트 5초: 정상 클라이언트는 헤더 바로 뒤에 본문을 보낸다. 5초 넘게 비어 있는 연결은 슬롯을 노리는 연결로 보고 끊는다.
- 실패 후 60초 냉각: 느린 본문이나 해시 불일치를 되풀이해 디스크와 슬롯을 소모하는 것을 늦춘다.
- 모두 `MEMOED_SYNC_UPLOAD_*` 환경변수로 바꿀 수 있다. 실제 기기·네트워크에서 측정한 값은 아니다.

### Cloudflare와 nginx의 속도 제한

- nginx(vhost에 포함): 방문자 IP별로 API·동기화 JSON은 초당 10회(burst 20), 원본 경로는 초당 1회(burst 3)다. 동시 연결은 20개, 원본 경로는 1개다. 넘으면 429다. IPv6 방문자는 /64 단위로 묶어 센다.
- real_ip: vhost는 `generate-cloudflare-snippets.sh`가 만든 `memoed-cloudflare-real-ip.conf`(`set_real_ip_from`, `real_ip_header CF-Connecting-IP`, `real_ip_recursive on`)를 include한다. geo 허용 목록과 같은 범위 목록에서 함께 생성하므로 둘이 어긋나지 않는다. 호스트의 기존 snippet에는 의존하지 않는다.
- Cloudflare 대시보드 → Security → WAF → Rate limiting rules에 규칙을 하나 둔다. 예: `http.host eq "api.memoed.app" and starts_with(http.request.uri.path, "/v0/")`, 같은 IP 기준 10초에 100회를 넘으면 10초 차단. 원본 경로에 더 낮은 규칙을 따로 둘 수 있는지는 요금제의 규칙 수에 달려 있다. Free 요금제의 규칙 수·기간 제약은 확인하지 않았다.
- Origin 보호: nginx는 TCP 상대가 Cloudflare 범위([cloudflare-ips.txt](nginx/cloudflare-ips.txt), 2026-11-25 <https://www.cloudflare.com/ips-v4>·<https://www.cloudflare.com/ips-v6>)가 아니면 403을 돌려준다. 범위는 바뀔 수 있으므로 분기마다 다시 받아 두 snippet을 함께 다시 만든다.

  ```bash
  cd ~/memoed-authority
  { curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6; } > cloudflare-ips.txt
  sudo sh generate-cloudflare-snippets.sh cloudflare-ips.txt /etc/nginx/snippets && sudo nginx -t && sudo systemctl reload nginx
  ```
- **Authenticated Origin Pulls(영역 단위 사용자 인증서, 기본)**: vhost는 `ssl_verify_client on`으로 지정한 CA가 서명한 클라이언트 인증서만 받는다. Cloudflare의 전역 AOP 인증서는 모든 Cloudflare 계정이 공유한다. 그래서 그 CA를 신뢰하면 다른 Cloudflare 사용자의 영역에서 온 요청도 통과한다. 따라서 직접 만든 인증서를 영역 단위로 올린다(<https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/set-up/zone-level/>, 2026-11-25 조회).
  1. 로컬의 안전한 곳에서 CA와 leaf 인증서를 만든다. CA 키는 서버에 올리지 않는다.

     ```bash
     openssl genrsa -aes256 -out rootca.key 4096
     openssl req -x509 -new -key rootca.key -sha256 -days 1826 -subj "/CN=memoed.app" -out rootca.crt
     openssl req -new -nodes -newkey rsa:4096 -subj "/CN=api.memoed.app" -keyout cert.key -out cert.csr
     printf 'basicConstraints=CA:FALSE\n' > cert.v3.ext
     openssl x509 -req -in cert.csr -CA rootca.crt -CAkey rootca.key -CAcreateserial -days 730 -sha256 -extfile cert.v3.ext -out cert.crt
     ```

  2. Cloudflare 대시보드 → SSL/TLS → Origin Server → Authenticated Origin Pulls → Zone-level에서 Upload certificate를 눌러 `cert.crt`와 `cert.key`(leaf)를 올린다.
  3. 호스트에 CA만 설치한다: `sudo install -m 644 rootca.crt /etc/ssl/memoed/cloudflare-origin-pull-ca.pem`
  4. nginx를 설치하고 reload한 뒤(위 순서), 같은 화면에서 zone-level AOP를 켠다. 켜기 전에는 Cloudflare가 인증서를 보내지 않으므로 모든 요청이 400이다. DNS를 연결하기 전에 켜 둔다.

  영역 단위 인증서도 같은 영역의 모든 호스트에 적용된다. 호스트별로 나누려면 per-hostname AOP를 쓴다. Cloudflare 공유 인증서(`authenticated_origin_pull_ca.pem`)는 더 이상 이 절차에서 쓰지 않는다.
- HSTS: `Strict-Transport-Security: max-age=31536000`(includeSubDomains 없음)
- 본문 상한: Cloudflare Free·Pro의 요청 본문 상한은 100 MB다. 그래서 업로드 상한을 99,000,000 바이트로 두었다(nginx `client_max_body_size 99000000`, `MEMOED_SYNC_MAX_UPLOAD_BYTES`).

DNS와 확인:

1. Cloudflare DNS에 `A api → 운영 서버`, Proxied 레코드를 추가한다.
2. Rules → Configuration Rules에서 `http.host eq "api.memoed.app"` → SSL Full (strict)를 지정한다.
3. 로컬에서 `node deploy/server/transport-smoke.mjs --probe https://api.memoed.app`을 실행해 아홉 줄이 모두 `ok`인지 본다.

되돌리기:

- `docker compose down`. 원본 volume은 남는다. 지우려면 `docker volume rm memoed-authority-originals`를 실행한다.
- `sudo rm /etc/nginx/sites-enabled/zz-api.memoed.app.conf && sudo nginx -t && sudo systemctl reload nginx`
- DNS 레코드를 삭제한다.
- 다른 vhost와 컨테이너는 건드리지 않는다.

## 로컬 검증 (2026-11-25, 합성 데이터)

로컬 Docker Desktop 29.5.2(arm64)에서 호스트와 같은 `linux/amd64`로 빌드했다. Firebase 프로젝트 ID `memoed-synthetic-test`, 서비스 계정 키, 앱 ID, 서명 digest는 모두 합성 값이다. 정책 파일은 예시 파일을 그대로 썼고 Google은 호출하지 않았다. compose의 `.env` 대신 `--env-file synthetic.env`로 같은 키를 넣었다.

```console
$ docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target test --no-cache -t memoed-authority:test .
#13 7.805 ℹ tests 70  ℹ pass 70  ℹ fail 0
$ docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target runtime -t memoed-authority:local --load .
# amd64, 97 MB, Cmd ["node","src/serve.mjs"], User node, /var/lib/memoed/originals node:node 0700
$ docker run --rm memoed-authority:local                        # 설정 없음
{"event":"authority_refused","error":"invalid_serve_config","field":"MEMOED_AUTHORITY_HOST"}   # exit 78
$ docker compose --env-file synthetic.env up -d --wait
Container memoed-authority Healthy                              # 127.0.0.1:2630->2630/tcp, ReadonlyRootfs true, CapDrop ALL
# authority_listening: policies 5, androidPackages 2개, routes 5개, closed windows·relay
# volume memoed-authority-originals → /var/lib/memoed/originals 쓰기 가능, /app 쓰기 거부
$ node deploy/server/transport-smoke.mjs --probe http://127.0.0.1:2630
ok   GET /healthz -> 200 {"status":"ok"}
ok   GET /v0/authority -> 405 {"error":"method_not_allowed"}
ok   POST /v0/authority -> 415 {"error":"invalid_content_type"}
ok   POST /v0/authority -> 401 {"error":"authentication_required"}
ok   POST /v0/android-question-verification -> 401 {"error":"authentication_required"}
ok   POST /v0/windows-question-verification -> 404 {"error":"route_not_found"}
ok   POST /v0/sync -> 401 {"error":"authentication_required"}
ok   POST /v0/sync-original -> 401 {"error":"authentication_required"}
ok   GET /v0/sync-original -> 401 {"error":"authentication_required"}
$ docker compose --env-file synthetic.env stop
{"event":"authority_stopping","signal":"SIGTERM"} {"event":"authority_stopped"}   # exit=0
```

nginx는 nginx 1.18.0 컨테이너를 서비스의 network namespace에 붙이고 1일 자체 서명 인증서로 확인했다.

```console
nginx: configuration file /etc/nginx/nginx.conf test is successful
GET /healthz -> 200 · POST /v0/authority 70 KB -> 413 (nginx)
POST /v0/sync 70 KB -> 400 (서비스, nginx 통과) · POST /v0/sync 400 KB -> 413 (nginx)
POST /v0/sync-original 2 MB -> 401 (서비스, nginx 통과) · GET /v0/sync-original -> 401 · PUT -> 403 (nginx)
POST /v0/windows-question-verification -> 404 (nginx)
```

재검토 반영 뒤(같은 날) 다시 확인한 결과:

```console
docker test 단계: ℹ tests 100 ℹ pass 100 ℹ fail 0 · 기본 CMD exit 78 · --self 9/9
compose: Healthy, probe 9/9. 원본 디렉터리에 mode 000 lost+found를 만든 뒤 restart → startup_cleanup 후 authority_listening, 재시작 0회
nginx (외부망 없는 서비스 컨테이너의 namespace, 합성 origin pull CA와 edge 인증서):
  클라이언트 인증서 없음 -> 400 · 인증서 있음, 상대가 Cloudflare 범위 밖 -> 403 · 둘 다 충족 -> 200
  같은 /64 (2001:db8:1:2::1..6)로 원본 경로 6회 -> 401 401 401 401 429 401
  서로 다른 /64 6회 -> 모두 401 · 압축 표기 같은 /64 (2001:db8:5::a/::b) -> 다섯째부터 429
  access log의 주소는 CF-Connecting-IP 방문자 주소
```

세 번째 재검토 반영 뒤 결과:

```console
docker test 단계: ℹ tests 108 ℹ pass 108 ℹ fail 0 · 기본 CMD exit 78 · --self 9/9
compose: Healthy, probe 9/9, syncLimits에 maxConcurrentUploads 4·uploadFirstByteMs 5000·uploadFailureCooldownMs 60000
nginx (generate-cloudflare-snippets.sh로 만든 geo·real-ip snippet, 영역 단위 방식의 합성 CA와 leaf 인증서):
  nginx -t 성공 · README의 직접 접속 확인(클라이언트 인증서 없음) -> 400 · leaf 인증서 -> 200
  geo 항목 수와 set_real_ip_from 수가 같다(시험 목록 23개)
```

nginx `limit_conn memoed_conn 1`(원본 경로)은 `nginx -t`로 설정만 확인했다. 서비스가 인증 실패에 즉시 응답해 연결이 겹치지 않으므로, 동시 연결 거부 동작은 재현하지 못했다.

iOS·web 질문 경로 추가 뒤(같은 날, 합성 값):

```console
unit 154/154 · emulator 90/90(Auth emulator 익명 iOS·Google web 계정, 실제 P-256 등록·증명·영수증) · Repository validation 7단계 exit 0
docker test 단계: ℹ tests 154 ℹ pass 154 ℹ fail 0 · 기본 CMD exit 78 · --self 9/9
compose(iOS·web 경로를 켠 합성 .env): Healthy, probe 9/9, authority_warning debug_ios_enrollment_allowed,
  routes 7개(ios·web 검증 경로 포함), webOrigins 2개
  OPTIONS /v0/web-question-verification (허용 origin) -> 204 + Allow-Origin·Vary·Methods·Headers·Max-Age 600
  OPTIONS /v0/authority (목록 밖 origin) -> 204, CORS 헤더 없음 · POST (허용 origin, token 없음) -> 401 + Allow-Origin
  POST /v0/ios-question-verification (token 없음) -> 401 · OPTIONS /v0/android-question-verification -> 405
  SIGTERM -> authority_stopped, exit 0
nginx 1.18.0 -t: 새 경로 정규식과 generate-cloudflare-snippets.sh 결과로 성공
```

#188 검토 반영 뒤(같은 날, 합성 값):

```console
unit 165/165 (security-review-7 11건 RED → GREEN) · emulator 90/90 · Repository validation 7단계 exit 0
docker test 단계: ℹ tests 165 ℹ pass 165 ℹ fail 0 · 기본 CMD exit 78 · --self 9/9
compose(iOS·web 경로, MEMOED_IOS_DEBUG_ALLOWED_UIDS 2개): Healthy, probe 9/9, iosDebugAllowedUids 2,
  허용 origin 사전 요청 204 + Allow-Origin, SIGTERM 후 exit 0
nginx 1.18.0 (컨테이너의 mawk·dash): 다른 443 vhost와 함께 api.memoed.app.conf로 두면 nginx -T | check-default-server.sh
  -> "*:443 default: api.memoed.app ... takes other sites" exit 1, zz-api.memoed.app.conf로 두면 exit 0
```

운영 Firebase, 실제 App Check token, 실제 Google 로그인 token, 실제 기기 attestation 체인, 실제 iOS·Chrome 클라이언트와 이 서버 사이의 왕복, Cloudflare 경로, 운영 색인 배포(`firestore:indexes`)는 이 검증에서 **NOT_RUN**이다.

## 미결 사항과 위험

- **결제 경계**: [계획 §10.1](../../docs/product/plan.md#101-실제-결제-경계)은 결제 gate가 닫힌 동안 "서버 제어/relay가 필요한 통합"을 NOT_RUN으로 둔다. 자체 호스트와 Spark 요금제 Auth·Firestore 조합은 결제 계정 연결 없이 가능하다. 다만 이 해석은 제품 결정으로 기록해야 한다.
- **Spark 한도**: Firestore 일일 무료 한도를 넘으면 그날 요청이 실패한다. 서버는 Firestore 읽기·쓰기 수를 직접 세지 않는다. 주기 작업은 10분마다 dirty 목록 1회와 보존 스윕 32회의 조회(빈 결과도 조회당 읽기 1회라 하루 약 4,600회, 지운 문서마다 조회·트랜잭션 읽기 2회와 삭제 1회 추가)를 하고, 하루 한 번 전체 `selectedSync`를 읽는다. 동기화 요청은 계정별 속도 상한 안에서 요청당 3–10회를 읽는다.
- **원본 저장**: 백업이 없다. 상한·속도 제한·업로드 슬롯은 프로세스 안에 있으므로 재시작하면 속도 창이 초기화된다. 인스턴스를 여러 개 띄우면 계정별 직렬화가 깨진다(지금은 1개).
- **scope 기록**: 끝난 scope는 30일짜리 최소 철회 기록만 남고 발신 영수증 이력은 남지 않는다. 철회 기록은 scope 수 상한에 세지 않으므로, 쓰기 속도 상한 안에서 30일 동안 쌓일 수 있다. 소스는 tombstone 뒤에도 누계 상한에 남으므로, 계정이 상한(기본 200)에 닿으면 더 기록할 수 없다.
- **기기 조회 색인**: `sync_revoke_device`는 `scope.senderDeviceId`·`scope.recipientDeviceId` 동등 조회를 쓴다. Firestore 자동 단일 필드 색인으로 충분하지만, 단일 필드 색인 예외를 설정했다면 두 필드를 되살려야 한다. 운영 Firestore에서 실행해 보지는 않았다.
- **secret 교체**: 기존 secret 없이 교체하려면 5분 안의 Google 로그인이 필요하다. 계정 token을 가진 공격자도 재로그인 없이는 교체할 수 없지만, `sync_revoke_device`로 기기를 지우는 것은 막지 않는다(복구 우선 결정).
- **같은 계정 안의 위험**: 위협 모델 절을 참고한다(새 기기 등록, 소스 정정으로 다른 scope 중단, `explicitRequest` 미확인, 위조 본문).
- **Android 영수증**: 공급자 소비량은 서버가 독립 관측하지 않는다. 앱이 영수증 계약을 구현하기 전까지 운영 Android 질문 확정은 거부된다.
- **Key Attestation**: 실제 기기 체인으로 검증하지 않았다. 폐기 목록을 못 받으면 등록이 막힌다. 유효 기간은 확인하지 않는다. 잠금 해제된 시연 기기는 `MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT=1` 없이는 등록되지 않는다.
- **호스트**: Ubuntu 20.04.6은 표준 지원이 끝났고 livepatch만 돈다. 메모리 31 GiB 중 swap 8.9/11 GiB를 쓰고 있고, 컨테이너 55개와 memoed CI runner 3개가 같은 호스트에 있다(2026-11-25 조사).
