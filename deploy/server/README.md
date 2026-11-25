# 서버 권위 Docker 배포 준비

대상은 `49.247.9.193`(SSH 별칭 동일)의 Docker와 Cloudflare `memoed.app` 영역이다. 이 디렉터리는 이미지, compose, 호스트 nginx 설정과 배포 순서를 담는다. 2026-11-25에 조사·작성했고 실제 배포·DNS·Firebase 설정은 실행하지 않았다.

## 현재 판정: 운영 기동 불가 (P0 코드 공백)

[서버 권위](../../server/authority/README.md)는 독립 Node HTTP 서비스로 구현됐지만 demo emulator 전용이다. 운영 Firebase로 기동할 경로가 저장소에 없다.

| 공백 | 근거 | 필요한 것 |
|---|---|---|
| 운영 Firebase 포트 | `server/src/auth.mjs`의 `createDemoFirebasePorts`가 `demo-*` 프로젝트와 `127.0.0.1` Auth·Firestore emulator만 허용한다. 요청마다 emulator 환경 변수를 다시 확인한다. | 실제 프로젝트·서비스 계정으로 Auth `verifyIdToken(token, true)`와 Firestore를 여는 별도 포트 |
| 실행 진입점 | `createDemoAuthorityService`는 라이브러리 함수다. `node` 실행 파일, 환경 변수 해석, SIGTERM 종료가 없다. | `server/src/serve.mjs` (이미지 `CMD`가 가리키는 파일) |
| App Check | `verifyAppCheck`·`verifyAndroidAppCheck`는 주입 함수다. 저장소의 구현은 시험 대역뿐이다. | `firebase-admin/app-check` `verifyToken`과 앱 ID 허용 목록 |
| 정책 목록 | `policies`(SDK·task·digest·workflow·시도 수)는 시험이 직접 만든다. | 서버가 승인한 버전 고정 정책 파일 (§12.1 제품 결정) |
| relay·등록 검증기 | `relay.signer/keys/verifyConfirmation`, `androidEnrollment.verifyEnrollment`, Windows·Android 질문 `approveScope/readObservation`이 모두 주입형이다. | 각 검증기의 실제 근거와 키 관리 설계 |
| sync | `server/src/sync.mjs`의 `createSelectedSync`는 emulator 시험에서만 호출되고 HTTP 경로가 없다. 원본 저장 포트도 없다. | HTTP 연결과 private 저장소. Cloud Storage for Firebase는 Blaze(결제 연결)가 필요하다. |

로컬 이미지에서 운영 설정을 넣으면 `invalid_emulator_config`로 거부된다. 기본 `CMD`는 `Cannot find module '/app/src/serve.mjs'`로 끝난다. 아래 검증 기록에 출력이 있다.

## 배포 구조

```text
client ──HTTPS──▶ Cloudflare (proxied, SSL Full strict)
                    │ Origin CA 인증서
                    ▼
          49.247.9.193:443 host nginx 1.18 (systemd, sites-enabled 13개와 공존)
                    │ /v0/authority, /v0/windows-question-verification, /v0/android-question-verification
                    ▼
          127.0.0.1:2630  memoed-authority 컨테이너 (network_mode: host)
                    │ Admin SDK (서비스 계정)
                    ▼
          운영 Firebase Auth · Firestore · App Check
```

- 하위 도메인은 `api.memoed.app`을 쓴다. 조사 시점에 레코드가 없었다. apex `memoed.app`은 Cloudflare가 직접 응답한다(`cf-cache-status: HIT`).
- `main.mjs`는 `127.0.0.1`에만 listen한다. bridge 네트워크에서는 호스트가 그 소켓에 닿지 않으므로 코드 변경 없이 `network_mode: host`로 호스트 loopback에 둔다. 포트 2630은 2026-11-25 `ss -ltnp`에서 비어 있었다.
- 상태는 모두 Firestore에 있다. 컨테이너는 `read_only`이고 볼륨에 쓰지 않는다.

### HTTPS 방식: Cloudflare proxy + Origin CA (추천)

- 호스트의 80·443은 systemd nginx가 이미 점유한다. Caddy가 자동 인증서를 받으려면 그 포트가 필요하므로 제외한다.
- cloudflared tunnel은 컨테이너와 tunnel token을 새로 관리해야 하고, 이 호스트의 공개 서비스는 nginx vhost로 운영한다. 443이 이미 열려 있어 tunnel로 얻는 이점이 작다.
- 호스트 관례인 certbot HTTP-01은 레코드가 proxied이고 Cloudflare "Always Use HTTPS"가 켜져 있으면 갱신 요청이 origin 443으로 돌아가 실패할 수 있다. Origin CA 인증서는 갱신 주기가 길고 Full (strict)를 만족한다. 대신 Cloudflare를 거치지 않는 클라이언트는 신뢰하지 않는다.
- `api.vibelingo.app`의 Flexible SSL처럼 Cloudflare–origin 구간을 평문으로 두지 않는다. 요청에는 Firebase ID token이 실린다.
- SSL 모드는 영역 전체를 바꾸지 말고 Configuration Rule(호스트 `api.memoed.app`)로 Full (strict)를 지정한다. 영역의 현재 모드는 조회하지 않았다.

## 파일

| 파일 | 내용 |
|---|---|
| [Dockerfile](Dockerfile) | `node:26.13.1-trixie-slim` digest 고정. `test` 단계는 합성 unit 시험, `runtime` 단계는 운영 의존성 136개와 `src`만 담고 `node` 사용자로 실행한다. |
| [Dockerfile.dockerignore](Dockerfile.dockerignore) | 저장소 루트 context에서 `server/`의 필요한 파일과 smoke 스크립트만 보낸다. |
| [compose.yml](compose.yml) | host 네트워크, 읽기 전용 FS, `cap_drop: ALL`, 512 MiB, compose secret 두 개, healthcheck |
| [.env.example](.env.example) | 키 이름만. P0 표시 키는 `serve.mjs`가 읽을 제안 계약이다. |
| [nginx/api.memoed.app.conf](nginx/api.memoed.app.conf) | nginx 1.18용 80→443 redirect, Origin CA, Cloudflare real IP, 64 KiB 본문 상한, 세 POST 경로만 proxy |
| [transport-smoke.mjs](transport-smoke.mjs) | 자격 없이 HTTP 경계만 확인한다(405·415·401·404). `--probe <origin>`은 실행 중 서비스, `--self`는 fail-closed 포트로 실제 HTTP 계층을 띄워 확인한다. Firebase를 호출하지 않는다. |

## 로컬 검증 (2026-11-25, 합성 데이터)

로컬 Docker Desktop 29.5.2(arm64)에서 호스트와 같은 `linux/amd64`로 빌드했다.

```console
$ docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target test --no-cache -t memoed-authority:test .
#9 19.27 added 739 packages in 18s
#13 3.432 ℹ tests 51  ℹ pass 51  ℹ fail 0  ℹ skipped 0
$ docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target runtime -t memoed-authority:local .
#9 5.284 added 136 packages in 4s
# image sha256:b6d381dc7ae2… amd64, 97 MB, uid=1000(node), node v26.13.1, npm 11.20.0, /app/src 쓰기 거부
$ docker run --rm --read-only --cap-drop ALL memoed-authority:local node --input-type=module -e "<src 11개 import>"
11 modules imported
$ docker run --rm --read-only --cap-drop ALL -e MEMOED_AUTHORITY_PORT=2630 memoed-authority:local node deploy/transport-smoke.mjs --self
ok   GET /v0/authority -> 405 {"error":"method_not_allowed"}
ok   POST /v0/authority -> 415 {"error":"invalid_content_type"}
ok   POST /v0/authority -> 401 {"error":"authentication_required"}
ok   GET /healthz -> 404 {"error":"route_not_found"}
$ docker run --rm memoed-authority:local            # 기본 CMD
Error: Cannot find module '/app/src/serve.mjs'
$ docker run --rm memoed-authority:local node -e "createDemoAuthorityService({projectId:'memoed-prod',…})"
{"projectId":"memoed-prod"} -> invalid_emulator_config
```

compose 수용은 이 `compose.yml`에 scratch override를 겹쳐 실행했다. override는 운영 진입점 대신 fail-closed HTTP 계층을 띄우고, Docker Desktop의 host 네트워크 대신 nginx 1.18.0 컨테이너가 서비스와 network namespace를 공유하게 했다. 비밀 파일은 합성 값이고 인증서는 1일 자체 서명이다.

```console
Container memoed-authority Healthy          # compose healthcheck = transport-smoke --probe, exit 0
nginx: configuration file /etc/nginx/nginx.conf test is successful
GET  /v0/authority -> 405 · POST (token 없음) -> 401 · POST /v0/android-question-verification -> 400
GET  /healthz -> 404 (nginx) · http:// -> 301 https://api.memoed.app/v0/authority · 70 KB 본문 -> 413 (nginx)
docker compose stop -> "closed on SIGTERM"
```

운영 Firebase·App Check·Cloudflare 경로와 emulator 통합 시험(`npm run test:emulator`, CI `authority-dependencies` job)은 이 검증에서 **NOT_RUN**이다.

## 배포 순서 (P0 해소 후)

저장소 루트, 배포할 커밋에서 실행한다.

```bash
SHA=$(git rev-parse --short=12 HEAD)
docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target test .
docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target runtime -t memoed-authority:$SHA --load .
docker run --rm memoed-authority:$SHA node deploy/transport-smoke.mjs --self
docker save memoed-authority:$SHA | gzip | ssh 49.247.9.193 'gunzip | docker load'
ssh 49.247.9.193 'mkdir -p ~/memoed-authority/secrets ~/memoed-authority/config && chmod 700 ~/memoed-authority/secrets'
scp deploy/server/compose.yml deploy/server/.env.example 49.247.9.193:memoed-authority/
scp deploy/server/nginx/api.memoed.app.conf 49.247.9.193:memoed-authority/
```

호스트에서:

```bash
cd ~/memoed-authority
cp .env.example .env && chmod 600 .env        # IMAGE_TAG=$SHA, PORT=2630, 프로젝트·앱 ID·키 ID 기입
# secrets/firebase-admin.json, secrets/relay-signing-key.pem, config/policies.json 배치 (chmod 600, uid 1000)
docker compose config --quiet
docker compose up -d --wait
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
curl -sk --resolve api.memoed.app:443:127.0.0.1 https://api.memoed.app/v0/authority   # {"error":"method_not_allowed"}
```

DNS와 확인:

1. Cloudflare DNS에 `A api → 49.247.9.193`, Proxied를 추가한다.
2. Rules → Configuration Rules에서 `http.host eq "api.memoed.app"` → SSL Full (strict)를 지정한다.
3. 로컬에서 `node deploy/server/transport-smoke.mjs --probe https://api.memoed.app`을 실행해 네 줄이 모두 `ok`인지 본다.

되돌리기: `docker compose down`, `sudo rm /etc/nginx/sites-enabled/api.memoed.app.conf && sudo nginx -t && sudo systemctl reload nginx`, DNS 레코드 삭제. 다른 vhost와 컨테이너는 건드리지 않는다.

## 미결 사항

- **결제 경계**: [계획 §10.1](../../docs/product/plan.md#101-실제-결제-경계)은 결제 gate가 닫힌 동안 "서버 제어/relay가 필요한 통합"을 NOT_RUN으로 둔다. 자체 호스트와 Spark 요금제 Auth·Firestore 조합은 결제 계정 연결 없이 가능하지만, 이 해석은 제품 결정으로 기록해야 한다. sync 원본 저장(Cloud Storage)은 Blaze가 필요하므로 gate 안에 남는다.
- **Firebase 자격**: 운영 프로젝트(비 `demo-*`), Auth 공급자, Firestore Native 기본 DB와 위치, `server/firestore.rules`(클라이언트 전면 거부) 배포, App Check 앱 등록(Web 공급자·Android Play Integrity)이 필요하다. 서비스 계정에는 Firestore 읽기·쓰기와 Auth 사용자 조회(`checkRevoked`) 권한이 필요하다. 조직 정책 `iam.disableServiceAccountKeyCreation`이 걸려 있으면 JSON 키를 만들 수 없다. App Check Web 공급자별 결제 요구는 확인하지 않았다.
- **호스트**: Ubuntu 20.04.6은 표준 지원이 끝났고 livepatch만 돈다. 메모리 31 GiB 중 swap 8.9/11 GiB를 쓰고 있고 컨테이너 55개와 memoed CI runner 3개가 같은 호스트에 있다.
- **host 네트워크**: 컨테이너가 호스트 네트워크 namespace를 공유한다. listen 주소를 설정 가능하게 바꾸면 bridge 네트워크와 `127.0.0.1:2630:2630` 게시로 좁힐 수 있다.
