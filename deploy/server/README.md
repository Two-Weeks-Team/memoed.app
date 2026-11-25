# 서버 권위 Docker 배포 준비

대상은 `49.247.9.193`(SSH 별칭 동일)의 Docker와 Cloudflare `memoed.app` 영역이다. 이 디렉터리는 이미지, compose, 호스트 nginx 설정과 배포 순서를 담는다. 2026-11-25에 작성했고 실제 배포·DNS·Firebase 설정은 실행하지 않았다.

## 현재 판정: 운영 진입점 기동 가능, 기능 경로는 대부분 fail-closed

[서버 권위](../../server/authority/README.md)에 운영 진입점 `server/src/serve.mjs`와 운영 Firebase 포트를 추가했다. 서비스 계정과 정책 파일을 넣으면 운영 Firebase 프로젝트로 기동하고 `/healthz`와 인증 경계가 동작한다. 실제 사용자 흐름은 아래 검증기 결정 전까지 열리지 않는다.

| 경로 | 운영 진입점의 상태 | 근거 |
|---|---|---|
| Firebase ID token | 구현. `verifyIdToken(token, true)`로 서명·만료·폐기를 확인하고 `aud`가 설정한 프로젝트인지 다시 본다. | `createProductionFirebasePorts` |
| App Check | 구현. `firebase-admin/app-check`의 `verifyToken`이 서명·만료·발급자·프로젝트를 확인하고, 서버가 `app_id`·`sub`를 허용 앱 ID 목록과 대조한다. Android 기기 역할은 등록된 Android 앱 ID와 같아야 한다. 재사용 방지(`consume`)는 쓰지 않는다. | `createAppCheckVerifiers` |
| Firestore | 구현. 서비스 계정 자격으로 같은 프로젝트의 기본 DB를 연다. | `createFirestoreAuthorityStore` |
| 기기 증명 | 구현. 기존 P-256 pair proof store(실제 서명·단발 nonce)를 항상 쓴다. 등록 경로가 닫혀 있으므로 지금은 증명할 세션이 없고 `authenticate`는 `authority_denied`로 끝난다. | `createPairProofStore` |
| 정책 목록 | 구현(파일). 운영자가 승인한 파일을 SHA-256으로 고정해 읽는다. 내용은 제품 결정이다. | `loadPolicyCatalog` |
| relay 서명 키 | 로더만 구현. 키가 주어지면 검증하지만 relay를 연결하지 않는다. | `loadRelaySigner` |
| relay 등록(`begin/confirm_provisioning`, capability, mailbox) | **닫힘**(라우트 없음, `invalid_request` 400). 사용자 확인 검증기 결정 필요. | 아래 결정 1 |
| Android 등록(`register_android_device`), `issue_device_challenge` | **닫힘**(라우트 없음, 400). 등록 증거 결정 필요. | 결정 2 |
| `/v0/android-question-verification` | 라우트는 있으나 인증 뒤 `question_verifier_unavailable` 503. | 결정 3 |
| `/v0/windows-question-verification` | **라우트 없음**(404). GTM 단계. 코드와 시험은 유지한다. | 해커톤 범위 결정 |
| sync | HTTP 경로 없음(기존과 같음). | 아래 sync 판단 |

## 진입점 계약

`node src/serve.mjs`는 환경 변수만 읽는다. 값이 빠지거나 형식이 틀리거나 모르는 `MEMOED_*` 키가 있으면 시작하지 않고 exit 78과 `{"event":"authority_refused","error":…,"field":…}` 한 줄을 stderr에 쓴다. 오류에는 변수 이름만 들어가고 값은 들어가지 않는다.

| 변수 | 필수 | 검사 |
|---|---|---|
| `MEMOED_AUTHORITY_HOST` | 예 | IP 리터럴(`127.0.0.1`, `0.0.0.0`, `::1` 등). 호스트 이름은 거부한다. |
| `MEMOED_AUTHORITY_PORT` | 예 | 1–65535 십진수, 앞자리 0·공백 거부 |
| `MEMOED_FIREBASE_PROJECT_ID` | 예 | GCP 프로젝트 ID 형식, `demo-*` 거부. `GOOGLE_CLOUD_PROJECT`·`GCLOUD_PROJECT`가 있으면 같은 값이어야 한다. |
| `GOOGLE_APPLICATION_CREDENTIALS` | 예 | 절대 경로의 서비스 계정 JSON(≤16 KiB). `type: service_account`, `project_id`가 위 프로젝트와 같고 개인 키를 읽을 수 있어야 한다. ADC·메타데이터 서버로 넘어가지 않는다. |
| `MEMOED_APP_CHECK_APP_IDS` | 예 | 쉼표로 구분한 Firebase 앱 ID(공백 없음, 중복 없음, 1–32개). `1:<번호>:android|ios|web:<hex>` 형식이고 모두 같은 프로젝트 번호여야 한다. |
| `MEMOED_POLICY_CATALOG_FILE` | 예 | 절대 경로, ≤256 KiB |
| `MEMOED_POLICY_CATALOG_SHA256` | 예 | 파일 바이트의 SHA-256(소문자 hex). 다르면 거부한다. |
| `MEMOED_RELAY_SIGNING_KEY_FILE`, `MEMOED_RELAY_SIGNER_KEY_ID` | 아니오 | 둘 다 있거나 둘 다 없어야 한다. 있으면 암호화하지 않은 P-256 PKCS#8 PEM인지 확인만 한다. compose는 넘기지 않는다. |
| emulator 변수 6개 | 금지 | `FIREBASE_AUTH_EMULATOR_HOST`, `FIRESTORE_EMULATOR_HOST`, `FIREBASE_EMULATOR_HUB`, `FIREBASE_STORAGE_EMULATOR_HOST`, `FIREBASE_DATABASE_EMULATOR_HOST`, `STORAGE_EMULATOR_HOST`. 빈 값이어도 시작을 거부한다. 운영 포트는 요청마다 다시 확인한다. Auth SDK는 `FIREBASE_AUTH_EMULATOR_HOST`가 있으면 ID token 서명을 검사하지 않기 때문이다. |

정책 파일 형식은 `{"schemaVersion": 1, "policies": [...]}`이다. 각 정책은 `createAuthority`의 검증(`id`, `digest`, `attempts`, `cloudAttempts`, `workflow`, `task`, 선택 `countTokens`, `capturePolicyId`, `androidQuestion`)을 통과해야 한다. 다른 키, 빈 목록, `windowsQuestion: true`, `relay`가 있는 정책은 거부한다.

동작:

- 시작하면 stdout에 `authority_listening` 한 줄(프로젝트 ID, 허용 앱 수, 정책 파일 SHA-256, 열린 라우트와 닫힌 경로)을 쓴다. 비밀값과 키 내용은 쓰지 않는다.
- `GET|HEAD /healthz`는 항상 `200 {"status":"ok"}`이다. 상태·버전·Firebase 연결 여부를 담지 않고 Firebase를 호출하지 않는다. 다른 메서드는 405, 쿼리가 붙은 경로는 404다.
- SIGTERM·SIGINT를 받으면 새 연결을 받지 않고 진행 중 요청을 마친 뒤 Firestore와 Admin 앱을 닫고 exit 0으로 끝난다. 15초 안에 끝나지 않거나 신호를 두 번 받으면 exit 1이다. compose `stop_grace_period`는 20초다.
- demo 포트(`createDemoFirebasePorts`)의 `demo-*`·`127.0.0.1` emulator 제한은 그대로다. 두 포트는 Admin 앱, 환경 검사, 진입점을 공유하지 않는다.

## 주입 검증기 결정

| 주입 함수 | 처리 | 이유 |
|---|---|---|
| `verifyAppCheck` / `verifyAndroidAppCheck` | 구현 | `ai-boundary.md` §8의 결정(Debug provider와 등록 시연 기기)과 Admin SDK `verifyToken`으로 충분하다. Debug token도 콘솔에 등록하면 Firebase가 서명한 정상 App Check token이 된다. |
| `verifyDevice` | 구현(기존 코드 재사용) | `createPairProofStore`는 시험 대역이 아니라 실제 P-256 검증이다. |
| `policies` | 파일 로더 구현, 내용은 결정 4 | 어떤 SDK·모델·mode·W를 승인하는지는 제품 결정이다. 코드에 기본 정책을 넣지 않았다. |
| `relay.signer` / `relay.keys` | 로더 구현, 미연결 | 키 형식·검증은 안전하게 구현할 수 있다. 회전·폐기 운영은 relay를 열 때 정한다. |
| `relay.verifyConfirmation` | **fail-closed** (결정 1) | 사용자가 화면의 기기·세션을 확인했다는 증거의 형식이 없다. 현재 제품 클라이언트(Chrome 확장 포함) 중 `confirm_provisioning`을 보내는 것이 없고, Windows 화면만 서명 문자열을 보여 준다. |
| `androidEnrollment.verifyEnrollment` | **fail-closed** (결정 2) | `enrollmentProof`의 근거가 정해지지 않았다. Android 앱 본체도 등록 요청을 보내지 않고 시험 fixture가 넣는다. |
| `androidQuestionVerification.approveScope` / `readObservation` | **fail-closed** (결정 3) | 서버가 Android의 AI Logic 호출을 독립적으로 관측할 근거가 없다. 클라이언트 보고를 관측으로 받는 것은 보안 결정이다. |
| `questionVerification`(Windows) | 라우트 제거 | GTM 단계. 코드·시험은 그대로다. |

### 결정이 필요한 것

1. **relay 등록의 사용자 확인**: 예를 들어 companion 화면의 짧은 확인 코드를 requester에서 입력하게 할지, owner 재인증으로 대신할지 정해야 한다. 정한 뒤 Chrome 확장·companion 클라이언트에 화면이 필요하다. relay를 열면 `relayMailbox` collection group 단일 필드 색인(`expiresAtMs`)도 필요하다.
2. **Android 등록 증거**: Play Integrity standard request(`requestHash`에 공개 키·세션 결속, 서버에서 `playintegrity.googleapis.com` 복호화), Android Key Attestation 인증서 체인 검증(오프라인, Google 루트·폐기 목록), 또는 해커톤 한정으로 "owner ID token + 등록 Android 앱 App Check"만으로 등록 허용 중 하나. 세 번째는 기기 키가 실제 기기에 있다는 증명이 없다.
3. **Android 질문 검증**: `approveScope`가 무엇을 근거로 질문 범위를 승인할지, `readObservation`이 어떤 독립 증거(예: 서버 경유 호출, 공급자 사용량 기록)로 dispatch를 확인할지. 독립 증거 없이 기기 보고를 받으면 "서버가 확인한 소비"라고 쓸 수 없다.
4. **정책 목록 내용**: Android 음성(`ptt_goal`: `ptt_asr`·`plan`·`explain`)과 텍스트(`text_goal`: `plan`·`explain`) 정책의 ID와 digest. digest는 기기 provisioning 설정(`AndroidVoiceProvisioning`의 `policies`·`textPolicies`)과 같아야 한다.

## sync 판단

현재 HTTP 경로는 필요하지 않다고 판단한다. 근거: 해커톤 표면(iOS·Android·Chrome·확장)의 어느 클라이언트도 sync 동작을 호출하지 않는다. `createSelectedSync`는 emulator 시험에서만 쓰인다. 원본 저장은 Cloud Storage가 필요하고 Blaze(결제 연결)가 필요하므로 [계획 §10.1](../../docs/product/plan.md#101-실제-결제-경계)의 결제 gate 안에 있다.

나중에 연다면 범위는 다음과 같다. 10개 동작(`registerDevice`, `approve`, `publish`, `receive`, `recordUpload`, `activateOriginal`, `stopOriginal`, `confirmPurge`, `withdrawExcerpt`, `revoke`)의 HTTP 연결, 발신·수신 기기의 인증 역할 결정, private 원본 저장 포트, 업로드 URL 발급과 크기 상한, purge 작업. 위험은 결제 연결, 다른 기기로의 원본 노출, 삭제·보존 기한의 실제 이행, Spark 일일 한도(읽기 50,000/쓰기 20,000)다.

## 배포 구조

```text
client ──HTTPS──▶ Cloudflare (proxied, SSL Full strict)
                    │ Origin CA 인증서
                    ▼
          49.247.9.193:443 host nginx 1.18 (systemd, 다른 vhost와 공존)
                    │ /v0/authority, /v0/android-question-verification, /healthz
                    ▼
          127.0.0.1:2630 ─ docker publish ─▶ memoed-authority 컨테이너 0.0.0.0:2630 (bridge)
                    │ Admin SDK (서비스 계정)
                    ▼
          운영 Firebase Auth · Firestore · App Check (memoed-app-20261125)
```

- listen 주소를 설정할 수 있게 되어 `network_mode: host`를 없앴다. 컨테이너는 bridge 네트워크에서 `0.0.0.0`에 listen하고, Docker가 호스트 loopback `127.0.0.1:2630`에만 게시한다.
- 컨테이너 환경은 compose `environment`에 적은 7개뿐이다. `.env`는 compose 보간에만 쓴다.
- 상태는 모두 Firestore에 있다. 컨테이너는 `read_only`이고 볼륨에 쓰지 않는다.
- 설정 오류(exit 78)도 `restart: unless-stopped`에 따라 Docker의 backoff로 재시작을 반복한다. `docker logs memoed-authority`의 `authority_refused` 줄로 확인한다.

### HTTPS 방식: Cloudflare proxy + Origin CA (추천)

- 호스트의 80·443은 systemd nginx가 이미 점유한다. Caddy가 자동 인증서를 받으려면 그 포트가 필요하므로 제외한다.
- cloudflared tunnel은 컨테이너와 tunnel token을 새로 관리해야 하고, 이 호스트의 공개 서비스는 nginx vhost로 운영한다. 443이 이미 열려 있어 tunnel로 얻는 이점이 작다.
- 호스트 관례인 certbot HTTP-01은 레코드가 proxied이고 Cloudflare "Always Use HTTPS"가 켜져 있으면 갱신 요청이 origin 443으로 돌아가 실패할 수 있다. Origin CA 인증서는 갱신 주기가 길고 Full (strict)를 만족한다. 대신 Cloudflare를 거치지 않는 클라이언트는 신뢰하지 않는다.
- Cloudflare–origin 구간을 평문으로 두지 않는다. 요청에는 Firebase ID token이 실린다.
- SSL 모드는 영역 전체를 바꾸지 말고 Configuration Rule(호스트 `api.memoed.app`)로 Full (strict)를 지정한다. 영역의 현재 모드는 조회하지 않았다.

## 파일

| 파일 | 내용 |
|---|---|
| [Dockerfile](Dockerfile) | `node:26.13.1-trixie-slim` digest 고정. `test` 단계는 합성 unit 시험, `runtime` 단계는 운영 의존성과 `src`만 담고 `node` 사용자로 `node src/serve.mjs`를 실행한다. |
| [Dockerfile.dockerignore](Dockerfile.dockerignore) | 저장소 루트 context에서 `server/`의 필요한 파일과 smoke 스크립트만 보낸다. |
| [compose.yml](compose.yml) | bridge 네트워크와 loopback 게시, 읽기 전용 FS, `cap_drop: ALL`, 512 MiB, compose secret 하나와 정책 파일, healthcheck |
| [.env.example](.env.example) | 키 이름과 비밀이 아닌 기본값(포트, 프로젝트 ID) |
| [nginx/api.memoed.app.conf](nginx/api.memoed.app.conf) | nginx 1.18용 80→443 redirect, Origin CA, Cloudflare real IP, 64 KiB 본문 상한, POST 두 경로와 `GET /healthz`만 proxy |
| [transport-smoke.mjs](transport-smoke.mjs) | 자격 없이 HTTP 경계만 확인한다(200·405·415·401·401·404). `--probe <origin>`은 실행 중 서비스, `--self`는 운영과 같은 라우팅의 fail-closed 포트를 임시 loopback 포트에 띄워 확인한다. Firebase를 호출하지 않는다. |

## 배포 직전에 필요한 것

1. **서비스 계정 JSON 키**(`secrets/firebase-admin.json`, chmod 600, 소유 uid 1000). 이 저장소와 이 작업은 키를 만들지 않았다. 필요한 권한:
   - Firestore 읽기·쓰기: `roles/datastore.user`
   - ID token 폐기 확인(`checkRevoked`가 Auth 사용자 조회): `roles/firebaseauth.viewer`
   - App Check token 검증은 공개 JWKS만 쓰므로 추가 역할이 필요 없다. 재사용 방지(`consume`)는 App Check API 호출 권한이 더 필요하지만 지금은 쓰지 않는다(필요한 역할 이름은 확인하지 않았다).
   - 조직 정책 `iam.disableServiceAccountKeyCreation`이 걸려 있으면 JSON 키를 만들 수 없다. Firebase Admin SDK 기본 계정(`firebase-adminsdk-…`)은 권한이 넓으므로 전용 계정을 권한다.
2. **허용 App Check 앱 ID**(`MEMOED_APP_CHECK_APP_IDS`): 콘솔 프로젝트 설정의 앱 ID(`1:945491060637:…`). 시연 대상만 넣는다. 각 앱의 App Check에 Debug provider 등록과 시연 기기 debug token 등록이 필요하다. 서버는 App Check 강제(enforcement) 설정과 무관하게 항상 검증한다.
3. **정책 파일**(`config/policies.json`)과 그 SHA-256: 결정 4. 내용이 정해지지 않으면 시작은 되지만 Android 질문 흐름은 어차피 결정 2·3 때문에 닫혀 있다.
4. **Firestore**: Native 모드 기본 DB와 위치 확인, `server/firestore.rules`(클라이언트 전면 거부) 배포. 예: `firebase deploy --only firestore:rules --project memoed-app-20261125`(저장소 `server/firebase.json` 기준). 이 작업은 배포하지 않았다.
5. **Auth**: 클라이언트가 쓰는 로그인 공급자 활성화. 서버는 공급자와 무관하게 ID token을 검증한다.
6. Cloudflare Origin CA 인증서, DNS 레코드, Configuration Rule(아래 순서).

## 배포 순서

저장소 루트, 배포할 커밋에서 실행한다.

```bash
SHA=$(git rev-parse --short=12 HEAD)
docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target test .
docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target runtime -t memoed-authority:$SHA --load .
docker run --rm memoed-authority:$SHA node deploy/transport-smoke.mjs --self
docker save memoed-authority:$SHA | gzip | ssh 49.247.9.193 'gunzip | docker load'
ssh 49.247.9.193 'mkdir -p ~/memoed-authority/secrets ~/memoed-authority/config && chmod 700 ~/memoed-authority/secrets'
scp deploy/server/compose.yml deploy/server/.env.example deploy/server/nginx/api.memoed.app.conf 49.247.9.193:memoed-authority/
```

호스트에서:

```bash
cd ~/memoed-authority
cp .env.example .env && chmod 600 .env        # IMAGE_TAG=$SHA, 앱 ID, 정책 SHA-256 기입
# secrets/firebase-admin.json, config/policies.json 배치
sudo chown 1000:1000 secrets/firebase-admin.json config/policies.json
chmod 600 secrets/firebase-admin.json && chmod 644 config/policies.json
sha256sum config/policies.json                # .env의 MEMOED_POLICY_CATALOG_SHA256과 같아야 한다
docker compose config --quiet
docker compose up -d --wait
docker logs memoed-authority | head -1        # authority_listening
docker exec memoed-authority node deploy/transport-smoke.mjs --probe http://127.0.0.1:2630
```

Cloudflare 대시보드에서 SSL/TLS → Origin Server → `api.memoed.app` 인증서(PEM)를 만든 뒤 호스트에서:

```bash
sudo install -d -m 700 /etc/ssl/memoed
sudo sh -c 'umask 077; cat > /etc/ssl/memoed/api.memoed.app.pem'   # 인증서 붙여넣기 후 Ctrl-D
sudo sh -c 'umask 077; cat > /etc/ssl/memoed/api.memoed.app.key'   # 개인 키 붙여넣기 후 Ctrl-D
sudo cp ~/memoed-authority/api.memoed.app.conf /etc/nginx/sites-available/api.memoed.app.conf
sudo ln -s /etc/nginx/sites-available/api.memoed.app.conf /etc/nginx/sites-enabled/api.memoed.app.conf
sudo nginx -t && sudo systemctl reload nginx
curl -sk --resolve api.memoed.app:443:127.0.0.1 https://api.memoed.app/healthz   # {"status":"ok"}
```

DNS와 확인:

1. Cloudflare DNS에 `A api → 49.247.9.193`, Proxied를 추가한다.
2. Rules → Configuration Rules에서 `http.host eq "api.memoed.app"` → SSL Full (strict)를 지정한다.
3. 로컬에서 `node deploy/server/transport-smoke.mjs --probe https://api.memoed.app`을 실행해 여섯 줄이 모두 `ok`인지 본다.

되돌리기: `docker compose down`, `sudo rm /etc/nginx/sites-enabled/api.memoed.app.conf && sudo nginx -t && sudo systemctl reload nginx`, DNS 레코드 삭제. 다른 vhost와 컨테이너는 건드리지 않는다.

## 로컬 검증 (2026-11-25, 합성 데이터)

로컬 Docker Desktop 29.5.2(arm64)에서 호스트와 같은 `linux/amd64`로 빌드했다. Firebase 프로젝트 ID `memoed-synthetic-test`, 서비스 계정 키, 앱 ID, 정책 파일은 모두 합성 값이고 Google을 호출하지 않았다.

```console
$ docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target test --no-cache -t memoed-authority:test .
#13 14.87 ℹ tests 61  ℹ pass 61  ℹ fail 0
$ docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target runtime -t memoed-authority:local --load .
# amd64, 97 MB, Cmd ["node","src/serve.mjs"], User node, StopSignal SIGTERM
$ docker run --rm memoed-authority:local                        # 설정 없음
{"event":"authority_refused","error":"invalid_serve_config","field":"MEMOED_AUTHORITY_HOST"}   # exit 78
$ docker compose up -d --wait                                   # 이 compose.yml + 합성 .env/secret/정책
Container memoed-authority Healthy                              # 127.0.0.1:2630->2630/tcp, ReadonlyRootfs true, CapDrop ALL, uid 1000
$ node deploy/server/transport-smoke.mjs --probe http://127.0.0.1:2630
ok   GET /healthz -> 200 {"status":"ok"}
ok   GET /v0/authority -> 405 {"error":"method_not_allowed"}
ok   POST /v0/authority -> 415 {"error":"invalid_content_type"}
ok   POST /v0/authority -> 401 {"error":"authentication_required"}
ok   POST /v0/android-question-verification -> 401 {"error":"authentication_required"}
ok   POST /v0/windows-question-verification -> 404 {"error":"route_not_found"}
$ docker compose stop
{"event":"authority_stopping","signal":"SIGTERM"} {"event":"authority_stopped"}   # exit=0
$ (.env의 정책 SHA-256을 틀리게 바꾼 뒤) docker compose up -d
{"event":"authority_refused","error":"invalid_policy_catalog","field":"MEMOED_POLICY_CATALOG_FILE"}
```

nginx는 nginx 1.18.0 컨테이너를 서비스의 network namespace에 붙이고 1일 자체 서명 인증서로 확인했다.

```console
nginx: configuration file /etc/nginx/nginx.conf test is successful
GET /healthz -> 200 · POST /healthz -> 403 (nginx) · GET /v0/authority -> 405 · POST /v0/authority (token 없음) -> 401
POST /v0/android-question-verification -> 401 · POST /v0/windows-question-verification -> 404 (nginx)
70 KB 본문 -> 413 (nginx) · http:// -> 301 https://api.memoed.app/v0/authority
```

운영 Firebase·실제 App Check token·Cloudflare 경로는 이 검증에서 **NOT_RUN**이다.

## 미결 사항

- **결제 경계**: [계획 §10.1](../../docs/product/plan.md#101-실제-결제-경계)은 결제 gate가 닫힌 동안 "서버 제어/relay가 필요한 통합"을 NOT_RUN으로 둔다. 자체 호스트와 Spark 요금제 Auth·Firestore 조합은 결제 계정 연결 없이 가능하지만, 이 해석은 제품 결정으로 기록해야 한다.
- **Spark 한도**: Firestore 일일 무료 한도를 넘으면 그날 요청이 실패한다. 서버에 사용량 상한은 없다.
- **호스트**: Ubuntu 20.04.6은 표준 지원이 끝났고 livepatch만 돈다. 메모리 31 GiB 중 swap 8.9/11 GiB를 쓰고 있고 컨테이너 55개와 memoed CI runner 3개가 같은 호스트에 있다(2026-11-25 조사).
