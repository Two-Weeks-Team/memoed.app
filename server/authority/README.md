# M1-03 서버 권한 계약 v0

[제품 명세 §11.2·§11.4·§11.5·§12.1](../../docs/product/plan.md)와 [추론 계약](../../docs/execution/v5.5/inference-contract.md)을 연결한다. [JSON Schema](contract.schema.json)는 서버가 내보내는 Core `Authority` snapshot, 예약 요청, 발급된 permit, CaptureGrant의 제어 필드를 정의한다. 두 단계 이상의 상태 검사는 트랜잭션에서 수행한다.

## 인증과 저장 단위

- 서버가 Firebase ID token을 검증한 뒤 UID로 owner를 결정한다. 요청 body의 owner 주장은 거부한다. 인증된 UID는 계정 권한을 정한다. 모든 requester 동작은 같은 owner의 등록 키 소유 증명과 요청에 묶인 일회성 challenge 또는 검증된 등록 세션을 요구한다. 같은 UID의 다른 기기 ID를 제시하는 것만으로 그 기기를 대표할 수 없다. 최초 provisioning에서 사용자가 화면에 표시된 등록 기기와 세션을 명시적으로 확인한다. capability 발급·사용은 이 확인에 결속한 requester·companion 세션도 요구한다. App Check 실제 증명은 후속 검증 대상이다.
- Firestore 정본은 `authorities/{workspaceKey}` 아래에 둔다. 문서 키는 서버가 인증 UID와 workspace ID를 결합해 만든다. 사용자 입력을 Firestore 경로에 삽입하지 않는다. workspace 문서는 현재 권한 `serverSequence`와 owner를 관리한다.
- `scopes`에는 동의 epoch, 용도, 허용 digest, snapshot과 원본별 revision·접근·tombstone을 둔다. source 없는 PTT에도 scope가 필요하다. 콘텐츠 없이 상태와 최소 제어 식별자만 저장한다. 임시 제어 데이터는 24시간 뒤 삭제 대상으로 표시하고 접근 만료를 즉시 적용한다.
- `goals`는 단일 활성 lease와 기기, run, 세대, 기한, 장부를 소유한다. `reservations`와 `requests`는 해당 Goal에 속한다. `nonces`는 capability 수명 동안 발급·사용 여부를 보존한다. 저장 방식은 서버가 확인한 revision과 tombstone의 전역 순서를 유지해야 한다.
- `serverSequence`는 동의·snapshot·revision·tombstone 등 권한 상태의 실제 변경에 대해 서버에서 증가한다. 예약·claim 같은 장부 상태 전이는 같은 권한 snapshot의 값을 유지하고 각각 예약 문서에 대한 transaction CAS로 직렬화한다. lease 세대와 scope epoch는 각각 대조한다.

Source 없는 PTT는 한 개의 오디오 구간과 최대 30초의 획득 범위를 포함한 메타데이터 manifest를 제출한다. 서버는 구간·MIME·크기를 확인하고 검증한 manifest의 해시와 구간 길이를 임시 ASR scope에 결속한다. 같은 해시를 SDK 단계의 승인에 사용한다. Companion은 서명에 결속한 manifest와 구간을 검증하고 기존 SDK 포트에서 완료 파일의 해시와 MIME을 확인한다. 실제 녹음과 인코딩된 파일의 재생 길이 검증은 기기 수용의 범위다.

전사와 질의는 Core에서 별도로 보관한다. Web 호스트는 편집 내용을 로컬 저널에 먼저 저장하고 이전·현재 질의의 SHA-256만 서버에 보낸다. 응답 유실이나 오프라인에서 같은 변경을 대사하기 전 새 SDK 효과를 전송하지 않는다. 계획 측정 승인 전에는 새 질의를 같은 run·lease·기한·예산에 결속한다. 계획 측정·예약 이후의 편집은 이전 질의의 새 전송을 차단하고 편집문을 로컬에 남긴다. 이미 승인된 호출의 기록과 소비는 대사하며 계획을 자동 재실행하지 않는다. 새 자료, 목적, 수신 범위에는 해당 범위의 동의가 필요하다. 기본 진행에는 편집 확인을 기다리는 단계가 없다.

## 제어 동작

인증된 loopback HTTP와 Core 사이에 아래 동작을 연결한다. 서버 시각은 요청 body에서 받지 않는다. 재시도되는 transaction은 실행할 때마다 서버 시각과 상태를 새로 검사한다. 클라이언트가 보낸 revision·seq·digest는 CAS의 기대값으로만 쓴다.

| 동작 | 입력과 수용 조건 | 결과 |
|---|---|---|
| scope 등록 | owner·등록 기기·동의 범위·목적·지원 정책·snapshot을 확인한다. 현재 원본 revision과 tombstone을 결속한다. | scope ID와 권한 snapshot. source 없는 PTT도 원본 행을 생성하지 않는다. |
| snapshot 조회 | owner와 scope를 다시 확인한다. 필요한 경우 현재 memo target revision을 포함한다. | Core에 직접 전달할 수 있는 `Authority` JSON. 읽기 시각은 서버 관측값이다. |
| lease 획득 | 검증한 owner·requester·Goal·요청 identity에 결속한다. 경쟁 기기는 같은 활성 lease를 소유할 수 없다. | run ID와 단일 lease 세대·만료·기한. lease가 끝나도 동일 실행의 UNKNOWN과 소비를 보존한다. |
| PTT 질의 등록 | 같은 scope·lease와 완료 ASR, 현재 server sequence와 이전 질의 해시를 확인한다. | 다음 단계에 새 해시를 결속한다. 계획 측정이나 예약 이후의 편집은 해당 run에 보류를 기록한다. |
| 예약 | 등록 scope·현재 seq·epoch·모든 revision·기한·활성 lease·requester·단계와 digest를 같은 transaction에서 검사한다. 서버가 승인한 버전 고정 정책에서 SDK·모델 설정·모드·task·transport별 W를 읽어 요청값과 비교한다. | 허용된 예산을 차감하고 Core 예약 ID에 receipt 하나를 결속한다. permit 만료는 서버 시각 +30초, 요청 상한, lease 만료, run 기한, 해당 CaptureGrant 만료 중 가장 이른 시각이다. |
| dispatch claim | permit·Core 예약 ID·receipt·requester로 별도의 `invoke_sdk` effect를 결속한다. 실제 effect의 정책·input/media identity와 직전 scope·revision·epoch·seq·lease·기한을 확인한 후 한 번만 reserved → claimed로 바꾼다. | 처음 commit한 호출만 dispatch를 시작할 수 있다. 응답 유실·재전달은 원래 상태를 조회하고 소비를 대사한다. |
| 해제·대사 | 동일 owner·예약·기존 실행을 확인한다. 미사용 반환에는 서버가 검증한 미전송 증거가 필요하다. | `verified_unused`에 해당하는 수량만 되돌린다. `unknown_consumption`과 이미 시작한 소비는 장부에 남고, 늦은 결과는 현재 제품 상태를 덮을 수 없다. |
| 철회 | scope epoch와 권한 sequence를 올려 기존 snapshot·capability·예약의 새 dispatch를 차단한다. | 승인 경합에서 앞선 transaction을 존중한다. 이미 claim한 외부 실행은 가능한 취소 시도와 UNKNOWN/소비를 기록한다. |
| provisioning·capability | 확정한 requester와 지정 companion origin/session·등록 기기·run/effect/digest·lease 세대·예약·단발 nonce를 서명에 묶는다. Chrome이 확인한 message origin/context와 대조한다. | companion은 공개 검증 키와 key ID를 받는다. 검증은 폐기 키·만료·nonce 재사용·다른 requester를 거부한다. 발급 만료는 해당 동작의 permit 또는 측정 승인 만료와 실행 기한을 넘길 수 없다. |

호스트와 Core는 서버 시각에 맞춘 유한한 freshness 구간을 사용한다. 호스트는 응답 시각과 왕복 시간을 monotonic clock으로 제한하고, 동기화 오차를 제한할 수 없거나 서버 시간 역행·만료 경계를 판단할 수 없으면 원격 실행을 보류한다. `Authority.observedAtMs`에는 서버 관측값을 유지한다. `ReservationCommitted`에는 만료가 없으므로 호스트·companion은 서버가 클램프한 만료를 보관하고, await나 대기 이후 실제 SDK I/O 바로 앞에서 현재 tombstone과 만료를 확인한다. permit 또는 capability의 만료 시각과 같아지는 순간부터 신규 전송을 거부한다.

Core의 `measure_input`은 `reservationId: "unreserved"`로 생성 예약보다 앞선다. cloud `countTokens`는 생성 없이도 AI 목적지에 입력을 보낸다. 서버는 측정 effect·전체 digest·requester에 결속한 별도의 단발 승인을 발급하고, 같은 scope·등록 기기·lease·현재 revision·epoch와 기한을 전송 직전 검사한다. expiry는 서버 시각 +30초, lease 만료, run 기한, 해당 CaptureGrant 만료 중 가장 이른 시각을 넘기지 않는다. 동일 측정 claim의 응답을 잃으면 결과를 조회하거나 측정 UNKNOWN으로 남긴다. 측정 전송 상태는 생성 W와 별도로 기록한다. cloud 측정이 승인되지 않으면 전송을 보류한다. 로컬 측정은 원격 승인 없이 M1-02A 경계를 따른다.

`ReserveAttempts`의 effect ID는 예약 명령에 속한다. 초기 permit의 `binding.effectId`도 이 예약 명령 ID다. 호스트는 같은 Core 상태의 예약 ID를 `coreReservationId`로 보내고, 받은 receipt를 `ReservationCommitted {effectId, receiptId}`로 되돌린다. 이때 Core가 다른 ID의 `invoke_sdk` effect를 생성한다. 호스트는 기존 Core 예약 ID와 receipt, 최초 invoke ID 및 전체 effect digest를 서버 claim에 넘긴다. 서버는 기록한 측정·예약 의도와 실제 invoke의 run/step/lease, 정책 버전과 SDK·모델 설정·mode·task·transport, scope·revision, payload/media digest를 일치시킨다. 예약/호출 ID가 다르다는 이유로 새 예약을 만들지 않는다. 해제와 대사도 같은 Core 예약 ID와 receipt를 사용한다.

CaptureGrant는 등록 scope의 owner·requester, ContextSet, provider·기능·W 정책에 결속한다. 발급 후 최대 5분 동안 audio 합계 120초/12개 chunk, 선택 이미지 3개와 승인된 단계·시도 상한을 적용한다. 측정과 생성의 각 승인에서 실제 완성한 chunk/crop hash 목록과 Core media digest를 해당 grant 및 현재 snapshot에 대조한다. 서버는 단계별 완료 manifest의 ContextSet을 확인하고, 그 manifest에서 계산한 해시와 추출한 member ID·종류·hash·구간 길이를 승인한 grant와 대조한다. 측정·예약·서명은 그 해시에 결속한다. audio 청크는 하나당 최대 10초다. 같은 member의 동일 증거를 다시 받으면 중복 가산하지 않는다. 원본 바이트를 갖고 있는 호스트가 완성본과 길이를 검사하고 해시를 계산한다. 서버는 이 metadata의 결속과 누계를 검증한다. 확인된 manifest 없이 hash만 보내거나, 기존 member의 hash·길이가 다르거나, grant의 상한 또는 기한을 넘으면 새 전송·예약을 거부한다.

서버는 run의 `requestKey`를 owner·workspace에 묶고, 별도로 각 mutation의 idempotency key와 canonical 요청 fingerprint를 저장한다. 동일 키·동일 fingerprint의 성공 응답을 재전달해도 lease·예약·차감·dispatch를 다시 만들지 않는다. 같은 키의 다른 fingerprint는 conflict로 거부한다. Goal의 (run, lease 세대, step) 예약 슬롯도 같은 transaction으로 확인한다. mutation key나 effect ID를 새로 만들어도 동일한 단계는 예산과 실행권을 한 번만 소비한다. 비교에는 owner·requester·run·effect·종류·단계·lease·예약(발급 후)·payload digest와 나머지 명령 필드가 포함된다.

장부는 logical SDK 호출·확인된 dispatch·W 예약·UNKNOWN·확인된 미사용을 따로 기록한다. 텍스트 Goal·Prepare 2, PTT 3, 캡처 14, Extract 1과 캡처 안의 ASR 12·OCR 1·메모 1을 적용한다. W가 불명확하거나 단계·Goal·cloud 잔액을 넘으면 보류한다. 모델·업로드는 Firestore transaction과 재실행 가능한 콜백 밖에 둔다. 취소/철회와 외부 네트워크 실행 경계에서 확인한 결과와 UNKNOWN을 구분한다.

CloudAI=false이면 원격 permit·capability·relay를 요청하지 않는다. 같은 기기 local 실행은 M1-02A의 경로를 따른다. 암호화한 packet/result mailbox, 5분 접근·삭제 및 payload 복귀는 M2-05에서 위의 signed capability를 소비한다. 사용자 본문과 token은 URL과 로그에 넣지 않는다.

## 구현과 검증 분모

| PR | 변경과 검증 |
|---|---|
| PR-0 | 계약, 경로, [합성 사례](tests/authority-cases.json)를 고정한다. JSON Schema 검사는 wire 예제와 반례를 확인한다. |
| PR-1 | 순수 트랜잭션 결정과 메모리 어댑터를 `node:test`로 검증한다. |
| PR-2 | Firestore Admin SDK를 demo emulator에 연결한다. 독립 SDK 인스턴스의 경합, 트랜잭션 재시도, client SDK의 Rules 거부를 확인한다. Rules는 `server/firestore.rules`에 둔다. |
| PR-3 | Auth emulator와 loopback HTTP를 통해 정상·만료·교차 사용자·권한 미확인 경로를 검증한다. |
| PR-4a | 서버의 등록, 기기·companion 증명, 서명 capability, 단발 소비를 demo Auth·HTTP·Firestore에 연결한다. |
| PR-4b | companion의 기존 실행 경로에서 서명과 현재 서버 승인을 확인한다. 실제 기기 provisioning UI와 Chrome host 관측은 후속 마일스톤에서 검증한다. |
| PR-5 | 실제 Core와 Web authority port를 demo 서버에 연결해 중복·철회·만료·응답 유실·UNKNOWN 대사와 같은 run의 PTT 편집을 검증하고 보고한다. |

2026-11-21 공식 배포 메타데이터 기준 Node **26.13.1** LTS에 npm **11.20.0**이 포함된다. 독립 배포 npm은 12.2.3이며 프로젝트는 기존 pin을 사용한다. Firebase Admin **14.5.1**을 유지한다. PR-2는 `firebase-tools` **15.37.0**과 기존 Firebase client SDK cohort **13.3.0**을 exact devDependency로 고정한다. 전체 lock과 의존성 영수증에 배치 739개를 기록했다. 이 CLI가 지정하는 Firestore emulator는 **1.22.0**, JDK 최저 버전은 **21**이다. Linux CI는 검증된 release SHA-256으로 Temurin **21.0.13.1+2**를 설치한다. 로컬 macOS 사전검사는 Temurin **21.0.6+7**에서 실행했다. CLI의 hosting 전이 의존성 `superstatic` 10.0.0은 Node 26 지원을 선언하지 않는다. Node 26.13.1에서 확인한 범위는 Firestore·Auth emulator 실행 경로다. [Node 배포 목록](https://nodejs.org/dist/index.json), [npm 배포 메타데이터](https://registry.npmjs.org/npm/12.2.3), [Admin SDK](https://registry.npmjs.org/firebase-admin/14.5.1), [Firebase CLI](https://registry.npmjs.org/firebase-tools/15.37.0), [Firestore artifact 메타데이터](https://github.com/firebase/firebase-tools/blob/v15.37.0/src/emulator/downloadableEmulatorInfo.json), [CLI JDK 검사](https://github.com/firebase/firebase-tools/blob/v15.37.0/src/emulator/commandUtils.ts), [Temurin 배포](https://github.com/adoptium/temurin21-binaries/releases/latest)

emulator 실행은 loopback과 `demo-*` project에 한정하고 결제 또는 운영 자격증명을 사용하지 않는다. `scripts/firebase-live/*.rules`는 기존 실험용으로 유지한다. Admin SDK의 transaction과 client SDK의 Rules 거부는 각각 실행한다. emulator CAS와 client Rules 결과는 로컬 통합 증거다. 운영 Firebase, 실제 App Check, 외부 배포 및 비용 상한은 이번 수용 범위에서 **NOT_RUN** 또는 **BLOCKED**로 남는다. [Firebase demo 프로젝트](https://firebase.google.com/docs/emulator-suite/connect_firestore)


`server`에서 lock 설치 후 `npm test`로 합성 트랜잭션과 `npm run test:emulator`로 loopback demo Firestore 통합을 실행한다. 통합 테스트는 별도 Admin SDK 인스턴스의 lease·예약·claim 경합, 철회, rollback 및 합성 client identity의 Rules 거부를 검증한다. 재시도 사례는 첫 결정 뒤 합성 ABORTED 오류를 주입한다. 실제 Admin SDK가 다시 실행한 결정은 새 시각의 만료를 거부하고 예약을 남기지 않는다. 같은 실행에서 Auth Emulator가 발급한 ID token으로 loopback HTTP와 Firestore 권한 경계를 확인한다. Core 통합 시험을 실행하기 전에 저장소 루트에서 `cargo +1.100.0 build --locked --package memoed-cli`로 시험용 CLI를 빌드한다. Web pump와 실제 CLI가 loopback HTTP와 Firestore에 접속한다. Core 통합은 요청자와 SDK 응답에 시험 대역을 사용한다. 신뢰된 시험 어댑터는 측정 확인과 실행 결과 대사를 서버 객체에 직접 전달한다. 일반 HTTP 요청자에게 이 증거 제출 권한을 부여하지 않는다. 실제 Firebase ID token과 기기 서명은 같은 스위트의 별도 사례에서 검증한다.

## Demo HTTP 서비스

`createDemoAuthorityService`는 `demo-*` 프로젝트와 Auth·Firestore의 `127.0.0.1` 접속 설정을 확인한 자리에서 독립된 Admin 앱과 두 SDK 클라이언트를 생성한다. 이 서비스가 여는 HTTP 주소도 `127.0.0.1`에 한정한다. `POST /v0/authority`는 Firebase ID token의 UID를 owner로 사용하고, 정확한 요청 바이트의 SHA-256과 검증한 requester를 권한 명령에 결속한다. 요청 본문에서 owner를 지정할 수 없다. Node HTTP timeout은 헤더·본문 수신에 적용한다.

실제 Auth Emulator에서 계정 상태를 검증한 뒤 주입된 App Check와 기기 증명 검증기를 통과해야 한다. 증명 확인 뒤 ID token 만료를 다시 검사한다. 합성 사례는 다른 UID와 동일 UID의 다른 requester 거부, 만료·비활성화, 헤더·본문 경계, 오류 응답을 검사한다. Firebase 계정 비활성화 시험의 시점은 각 HTTP 요청의 ID token 확인이다. Demo 시험은 App Check와 기기 증명에 시험 대역을 사용한다. 실제 App Check 증명과 운영 Firebase 검증은 후속 범위다. [Emulator 지원 제품](https://firebase.google.com/docs/emulator-suite#which_firebase_features_and_platforms_are_supported) · [App Check Admin 검증](https://firebase.google.com/docs/app-check/custom-resource-backend)

## 운영 진입점

`src/serve.mjs`는 환경 변수로 설정하는 운영 진입점이다. `createProductionFirebasePorts`는 `demo-*` 프로젝트와 emulator 환경 변수를 거부하고 요청마다 다시 확인한다. 서비스 계정 JSON으로 실제 Auth ID token(폐기 확인 포함), Firestore, App Check(`firebase-admin/app-check` `verifyToken`과 앱 ID 허용 목록)를 연결하고, demo 포트와 Admin 앱·환경 검사를 공유하지 않는다. 운영 진입점은 다음을 연결한다.

- Android 등록: Key Attestation(`src/android-attestation.mjs`, Google 루트 고정, 폐기 목록, challenge·패키지·서명 인증서·보안 수준·키 용도)
- Android 질문: 서버 grant와 기기 서명 영수증(`src/android-receipt.mjs`). 서버는 공급자 소비량을 독립 관측하지 않으며 응답에 그 한계를 적는다.
- iOS·web 질문(설정했을 때만): 같은 grant·영수증 구조를 기기 경로별 기록으로 나눈다(`authority.mjs`의 `deviceQuestionLanes`, `src/device-question.mjs`, `src/device-receipt.mjs`). iOS는 debug 단계 등록(`src/ios-enrollment.mjs`), web은 WebCrypto 키 등록과 CORS(`src/web-enrollment.mjs`)다.
- 권위 export: 기기 질문 run의 permit·claim·revoke·deny·reject(`src/question-events.mjs`, `src/export-authority.mjs`).
- 운영 도구: 기기 세션 폐기와 계정별 세션 상한 초기화(`src/device-sessions.mjs`). 보존 스윕은 `deleteAfterMs`를 쓰는 모든 collection group을 지운다(`src/maintenance.mjs`, 색인은 `firestore.indexes.json`). Spark에는 Firestore TTL이 없어 스윕이 유일한 삭제 경로다.
- 동기화: Google 계정 기반 HTTP 경로(`src/sync-routes.mjs`)와 서버 디스크의 원본 저장소(`src/original-store.mjs`)

relay는 닫혀 있고 Windows 검증 경로는 라우팅하지 않는다. 운영 진입점은 owner별 challenge·기기 등록 속도 제한, 계정별 동기화 상한, 원본 삭제 reconciler와 `deleteAfterMs` 보존 스윕(`src/limits.mjs`, `src/maintenance.mjs`)도 돌린다. 설정 계약, 경로별 거부 조건, 영수증 형식은 [배포 문서](../../deploy/server/README.md)에 있다. 시험은 합성 자격과 합성 attestation 체인을 쓰고 Google을 호출하지 않는다: `tests/serve.test.mjs`, `tests/android-production.test.mjs`, `tests/sync-http.test.mjs`, `tests/security-review.test.mjs`, emulator의 `tests/sync-http.emulator.test.mjs`(Auth emulator Google 로그인)와 `tests/maintenance.emulator.test.mjs`. iOS·web 경로는 `tests/device-lanes.test.mjs`, emulator의 `tests/device-lanes.emulator.test.mjs`(익명·Google 로그인), 클라이언트 코드가 만든 고정 벡터를 쓰는 `tests/question-vectors.test.mjs`가 시험한다.

## 서명 capability와 등록

Demo 서비스에 P-256 발급 키, public 검증 키들과 사용자 확인 검증기를 구성하면 같은 loopback HTTP 서비스가 등록과 capability 동작을 연다. `begin_provisioning`은 Firebase UID의 workspace 안에 대기 등록을 만든다. `confirm_provisioning`은 요청자와 companion의 별도 공개 키에 대한 서명, 같은 제안 fingerprint의 사용자 확인, 만료와 미사용 여부를 검증해 두 세션을 원자적으로 등록한다. 서버가 발급한 요청자 ID를 새 등록에 결속하고 반환한다. 폐기한 등록의 ID와 등록한 공개 키는 다른 세션에 다시 할당하지 않는다. 응답의 키 정보에는 현재 검증용 공개키만 포함한다.

`issue_device_challenge`는 현재 등록된 역할과 세션에 단발 challenge를 발급한다. 권한 명령은 정확한 HTTP body의 SHA-256, UID, workspace, 역할, 세션, 키와 세대에 대한 P-256 증명을 요구한다. 기기 증명 조회 이후에도 Firestore 권한 트랜잭션에서 현재 등록 상태를 확인한다. companion 역할은 capability 소비 경로를 사용한다.

`issue_capability`는 현재 scope, lease, 측정 또는 예약의 권한 상태와 발급 nonce를 같은 Firestore 트랜잭션에 기록한다. 서버는 그 결과에 서명한다. Relay transport가 지정된 정책은 직접 claim 경로에서 거부한다. 서명은 두 등록 세션, 요청자 origin/context, companion origin, 전체 effect와 payload 해시, 승인 모델 프로필의 정규 JSON 해시와 기한과 승인 identity를 포함한다. [공개키 서명 사례](tests/capability-vectors.json)

`consume_capability`는 등록된 companion의 개별 proof와 서명을 확인하고, 활성 서명 키·등록 세션·동의·현재 lease·권한 sequence·기한·effect와 단발 nonce를 다시 확인한다. 첫 소비만 SDK 전송 승인과 함께 nonce와 트랜잭션 관측 시각을 반환한다. 이미 승인된 요청의 응답이 유실되거나 만료된 경우, 같은 effect는 서버 승인으로 한 번 더 전송할 수 없다. Firestore 안에서는 권한과 제어 상태를 처리한다.

통합 시험은 demo Auth token, 실제 P-256 서명과 Firestore CAS로 동작한다. 사용자 확인과 App Check는 검증기를 주입한 합성 시험이다.

Companion은 등록에서 받은 공개 키, workspace, 두 세션과 origin을 서명과 대조한다. 실제 SDK 포트에서 cloud 측정·생성 바로 앞에 서버 단발 소비를 요청하고, 응답 nonce와 서버 관측 시각을 확인한다. 단조 시계로 마지막 취소 확인까지 5초의 상한을 적용하고, 왕복 전체를 서버 관측 시각에 더한 상한이 기한에 닿으면 전송을 보류한다. 로컬 HMAC v1을 사용하는 기존 경로도 회귀 시험에서 실행한다. 브라우저 역할은 합성 환경으로 검증한다. 제품에서 실제 extension과 Windows host가 등록을 연결하는 작업은 M2에 남아 있다.
