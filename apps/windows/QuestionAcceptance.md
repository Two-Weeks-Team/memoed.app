# M2-05 Windows 질문과 독립 검토 보정

2026-11-24 KST. `ComBba/memoed-v55-m205-windows`의 재검토 기준 commit `a3208fd22a24e8f4788567f9430a046e6681a410`, tree `bd231ab641f106514b69525b9d00f53d9fcadf43`. 일반 Windows 정정 경로, 질문 authority·mailbox, 서버 패키지 기본 시험을 보정했다.

## 제품 여정

Windows 앱에서 승인된 workspace를 연결하고 질문을 입력한다. 현재 검색 결과에서 검증 가능한 텍스트 원본 하나를 선택할 수 있다. 동의 화면에서 목적지와 workspace, 질문, 전송을 허용할 원본 내용을 확인한다. 입력은 UTF-8 1,024바이트, 선택 원본은 UTF-8 2,048바이트로 제한한다.

기존 Core Runtime이 실행 순서를 만든다. 요청자 호스트는 on-demand scope와 lease, 검증 원본의 revision과 해시를 확인하고 Chrome mailbox의 `measure_input` 및 `invoke_sdk`, M1-03 `reserve`를 해당 Core effect에 연결한다. scope에 읽은 원본으로 결정론적 설명을 만들 수 있으면 Core가 Explain 모델 단계를 건너뛴다. 답변과 함께 검증된 인용을 표시하고, 사용자가 인용을 열 때 현재 scope와 원본 anchor를 다시 확인한다.

Core snapshot, outbox claim과 적용할 outcome은 Windows 보호 Store의 암호화 행에 CAS로 기록한다. 정상 완료된 질문은 현재 권한과 원본 revision을 확인한 뒤 복원한다. 결과가 불확실한 작업은 중단 상태와 입력을 보여준다. 복원 동작에서 SDK와 실행권을 다시 요청하지 않는다.

## 검토 보정

- 자격증명 대상은 관리자가 별도 설치한 HKLM 등록의 HTTPS 경로, Chrome 경로, workspace, owner 및 requester session에 결속한다. 사용자가 두 URL이 같은 JSON을 붙여 넣어 실행하는 진입점은 제거했다. 앱은 등록과 Credential Manager의 결속이 유효할 때에만 실행을 준비한다.
- 원본 열기는 기존 descriptor·generation·인증 암호문 검사를 거친 뒤 원본 SHA-256을 대조한다. 손상된 원본은 평문을 반환하기 전에 버퍼를 지운다. macOS 합성에서 텍스트, 사진, 음성 payload의 해시 실패와 메모리 지우기를 검사했다. Windows 전용 Store 회귀에 descriptor 손상과 잘못된 generation 및 원본 변조 세 유형을 추가하고 빌드했다.
- 녹음 백그라운드 worker는 WinMM 이벤트 입력, 고정 6,400바이트 버퍼 두 개, monotonic 120초 중지와 최대 1,920,000개 mono PCM 샘플 상한을 사용한다. 잠금·절전·종료는 WPF 정리 전에 worker에 직접 중지를 알린다. deadline과 중지 뒤 반환된 버퍼는 저장하지 않는다. 이 변경은 M3 결합 ContextSet을 추가하지 않는다. [WaveIn 이벤트 방식](https://learn.microsoft.com/en-us/windows/win32/api/mmeapi/nf-mmeapi-waveinopen) · [WaveIn 리셋](https://learn.microsoft.com/en-us/windows/win32/api/mmeapi/nf-mmeapi-waveinreset) · [버퍼 소유권 반환](https://learn.microsoft.com/en-us/windows/win32/api/mmeapi/nf-mmeapi-waveinunprepareheader)
- 마이크 등록, `waveInOpen`, `waveInStart`는 잠금·절전·종료 상태와 중지 요청을 공통 gate에서 확인한다. 등록 전 잠금은 다음 요청까지 적용된다. 장치를 여는 동안 도착한 중지 요청은 gate를 얻기 전에 먼저 상태를 기록해 WinMM 시작을 막는다. 기록 중 중지는 worker 취소를 계속 사용한다.
- 원본 삭제 및 철회는 source tombstone과 같은 보호 Store 트랜잭션에서 의존 질문 행과 해당 최신 포인터를 삭제한다. 별도 포맷 번호가 없는 기존 질문 행에서도 pinned scope와 evidence로 의존을 찾는다. 제거된 행에는 generation과 run ID 해시만 남겨 오래된 CAS, 대기 중인 결과, 같은 실행의 첫 저장이 행을 되살리는 것을 막는다. 현재 원본의 revision과 access epoch도 매 읽기와 쓰기에 대조한다.
- 정정은 로컬 저장에 앞서 같은 원본을 선택한 활성 질문만 멈춘다. bridge nonce 취소와 별도 제한시간의 scope 철회를 시작하고, 로컬 저장은 원격 확인을 기다리지 않는다. 앱은 서버가 철회를 확인한 경우와 확인이 끊긴 경우를 구분한다. 이미 admit된 호출은 실행됐을 수 있다. 늦은 결과는 저장하거나 표시하지 않고, 다른 원본과 그 scope는 유지한다.

## 승인 워크스페이스 검증 포트

앱은 기존 `/v0/authority`로 등록, lease, snapshot, 예약, capability 및 mailbox를 호출한다. 같은 등록 origin의 `POST /v0/windows-question-verification`은 실제 서버 진입점에서 같은 Auth·App Check·device challenge로 받은 정확한 body 바이트 서명과 등록된 Windows requester를 확인한다. 응답은 `result.verified`, `result.runId`, `result.scopeDigest`, 필요한 경우 `result.effectId`를 결속한다.

| 검사 | 승인 서비스의 책임 |
|---|---|
| `question_scope_ready` | 신뢰 workspace 정책과 등록 사용자·기기에서 독립 확인한 소유 원본 버전을 검사한다. 선택 원본은 이 트랜잭션에서 질문 전용 제어 버전으로 처음 기록할 수 있다. actor·run·정책 ID와 digest·scope digest·기한을 scope와 lease에 결속한다. |
| `question_verify_measurement` | 실제 발급 claim, 단발 mailbox admit/accept, 현재 scope와 독립 영수증 관측을 대조한 뒤 M1-03 측정을 확인한다. |
| `question_verify_invocation` | 같은 결속으로 검증한 클라우드 소비 1회와 환불 0회를 M1-03에 적용한다. dispatch permit 안에 admit된 호출은 mailbox 결과 기한까지 적용할 수 있다. 관측 ID 사용은 같은 트랜잭션에 기록한다. |
| `/v0/authority`의 `revoke`와 `windowsQuestion: true` | 서명된 requester의 동일 run을 대상으로 한다. grant가 생기기 전에도 해당 actor·run의 철회를 기록한다. 이미 존재하는 grant와 scope를 철회하고 같은 run의 slot을 한 트랜잭션에서 제거한다. admit 여부를 별도로 반환하며 workspace sequence의 변경 없이 해당 scope의 epoch만 갱신한다. |

질문 승인 시 요청 기한은 서버 시각으로부터 최대 95초다. 앱은 90초를 사용한다. 선택 원본의 제어 행과 grant의 보존 마커는 승인 트랜잭션의 서버 시각에 24시간을 더해 기록한다. 동일 승인 재조회는 보존을 연장하지 않는다.

승인 경로는 제어 ID·버전·digest만 받는다. 관리자가 제품 Plan·Explain을 서버 카탈로그에 보호 정책으로 등록한다. 해당 정책의 일반 authority 경로도 신뢰 grant를 요구한다. 서버에 신뢰 정책과 관측 포트를 함께 설정하지 않으면 503을 반환한다. demo에서는 별도 신뢰 원장으로 소유 원본의 메타데이터와 결과 관측을 합성했다. 실제 로컬 원본의 독립 provenance 연동, 운영 provider 관측, Firebase, 실제 App Check, 배포된 TTL 처리, Windows 실기기 및 Nano는 **NOT_RUN → M4-01**이다. [서버 승인 계약](../../server/authority/windows-question.md)

## 로컬 증거

macOS 27.2 arm64, .NET SDK 11.0.100, 기존 Rust 1.100.0 Core DLL(호스트용 dylib), Node 26.13.1. 기존 공통 companion/서버 락과 새 배포 경로의 변경은 없다.

| 검증 | 관측 |
|---|---|
| Windows 질문·검토 합성 14개 시나리오 | 실제 Core ABI와 제품 `QuestionHost`·`QuestionWorkflow`·`QuestionJournal`을 실행했다. 호스트와 CAS 저장 backend는 합성이다. 근거 질문은 Plan의 measure/reserve/invoke 뒤 검증 원본 read와 결정론적 설명을 완료했다. 무근거 질문은 Core가 낸 Plan 및 Explain 각각의 measure/reserve/invoke를 따라갔다. |
| 철회·만료·재시작 | 권한 철회, 분석 중 원본 변경, 기한 경계, 취소 및 영수증 변조 이후 새 SDK 호출이 없었다. 합성 디스크 CAS 행을 새 runtime에서 다시 열어 완료된 답변과 불확실한 작업을 검사했다. SDK 호출을 반복하지 않았다. |
| 등록 교체 후 복원 (2026-11-25, main `cca53da` 기준 보정. 실행 기록은 `docs/execution/v5.5/reports/M2-05.md`의 해당 절) | 질문 scope digest(`memoed-windows-question-scope@2`)는 owner, 전체 등록 지문, 로컬 binding, run, 입력 해시, 원본 버전에 결속한다. 복원은 runtime이나 gateway를 호출하기 전에 저장된 digest를 현재 등록으로 다시 계산해 비교한다. 목적지·workspace·requester·session·정책·model profile을 바꾼 등록 여섯 가지에서 (교체 목적지가 승인된 scope로 snapshot에 응답해도) 새 목적지로 가는 control·verify·relay 요청 0건, 이전 답변 미표시(`invalidated`)를 확인했다. 결속이 없는 이전 형식 행도 요청 0건으로 무효 처리한다. 같은 등록(키 순서만 다른 JSON 포함)의 복원은 그대로 답변을 보인다. 무효 처리된 행도 사용자의 입력은 로컬에서 다시 보여 준다. 수정 전 main 코드에서는 첫 교체에서 요청 1건이 나갔다(RED). |
| 등록·원본·오디오 | 다른 HTTPS 목적지, workspace 또는 만료된 credential의 launch 및 전송 건수 0. 원본 해시 변조와 앱 버퍼 제거, 100회 PCM 압력에서 저장 3,840,000바이트 한계와 정확한 WAV 데이터 길이, deadline 이후와 정지 신호 이후 수용 0건을 확인했다. |
| 마이크 시작 경계 | 합성 7/7. 등록 전 잠금, 잠금과 절전 중첩, 등록 후 열기 전 잠금, 시작 직전 중지, native 열기 중 도착한 중지, 시작 후 절전, 종료를 각각 확인했다. 120초·최대 표본 수·반환 버퍼 검사는 기존 질문·검토 시나리오에 포함돼 있다. |
| 서버 단위와 demo HTTP | `npm test` 42/42. 기본 `npm run test:emulator` 82/82로 Windows 승인 15개를 실행했다. 로컬 추가 옵션을 준 같은 명령은 83/83으로 .NET requester의 device-proof mailbox도 실행했다. 신규 메모·웹은 .NET 제품 호스트의 합성 요청 JSON에 demo 식별자·시각을 넣어 Node에서 서명하고 HTTP로 전송했다. Windows 앱·Chrome·실제 provider를 연결한 실행은 M4-01에 남는다. |
| 정정과 보존 | .NET 합성 3/3에서 평범한 정정 시 사용하는 제품 코드와 Core 질문 흐름을 실행했다. 합성 저장은 원격 회신 전에 완료했고, 관련 질문의 늦은 반환과 journal 결과는 숨겼으며 관련 없는 원본은 유지했다. 독립 demo HTTP에서 기존 head를 바꾸지 않고 대상 slot의 신규 forwarding 0건, 이미 admit된 실행의 늦은 반환 거절, 승인 중 및 grant 확정 직후의 경합, 95초 상한과 서버 기준 24시간 마커를 확인했다. |
| 미승인 정책과 지연 결과 | grant 부재·거절 및 기존 generic scope/lease/서명 nonce의 Plan·Explain 우회는 forwarding 0건과 추가 예산 0건이었다. 이미 admit한 호출은 dispatch permit 이후 mailbox 기한에 앞서 정확히 한 번 정산됐다. 타 actor, 변경된 receipt, 두 번째 mailbox accept와 기한 이후 검증은 거절됐고 현재 receipt 조회는 관측 호출을 반복하지 않았다. effect·evidence의 `deleteAfterMs` 값을 Firestore에서 검증했다. |
| Windows 전용 Store | `Memoed.Store.Tests.csproj` 잠금 복원 빌드 종료 0. Windows SQLite/DPAPI 회귀에 로컬 삭제·철회·복구 3개 분기를 추가했다. 보호 DB에서 dependents와 최신 포인터가 물리적으로 삭제되고, 삭제 전에 읽은 CAS worker와 늦은 결과를 차단하는 시험이다. 이 호스트에서 해당 native 회귀는 0/3 실행, entrypoint는 Windows 플랫폼 제한으로 77을 반환했다. |
| 교차 빌드 | .NET 11 프로젝트의 `win-x64` WPF publish 종료 0, PE32+ x86-64 GUI 확인. Rust Core ABI는 macOS용 dylib로 시험했다. Windows용 Rust DLL 패키징, Win32 장치와 Credential Manager 실행은 M4-01에 남는다. |
| Windows companion | WebCrypto 5/5. .NET 실행이 생성한 암호문을 별도 JavaScript 실행에서 검증했다. |

이전 후보의 진단에는 초기 승인 경로 404, 타 actor fixture의 입구 400, 설치 의존성이 없는 repo 위치에서 단위 실행의 모듈 미발견 및 CLI RID 강제 때문에 발생한 잠금 복원 NU1004가 있다. 이번에는 격리 scratch와 프로젝트의 `RuntimeIdentifier=win-x64`를 사용했다.

```sh
scratch=/tmp/memoed-validation
repo="$PWD"
sdk="$scratch/dotnet/dotnet"
(cd apps/windows && "$sdk" publish Memoed.Windows.csproj -c Release -p:RestoreLockedMode=true -o "$scratch/win-question-r5-x64")
(cd apps/windows && DYLD_LIBRARY_PATH="$scratch/target/debug" "$sdk" run --project tests/ProtocolTests.csproj -c Release -p:RestoreLockedMode=true -- tests/mailbox-vector.json "$scratch/question-result-r5.json" "$scratch/question-wire-r5.json")
"$sdk" build adapters/windows/store/Tests/Memoed.Store.Tests.csproj -c Release -p:RestoreLockedMode=true
"$sdk" adapters/windows/store/Tests/bin/Release/net11.0/Memoed.Store.Tests.dll
cp -R server/src server/authority server/tests server/package.json "$scratch/server/"
export JAVA_HOME=/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home
export PATH="/tmp/memoed-validation"
MEMOED_COMPANION_DEPS="$scratch/apps/companion" node apps/windows/companion/build.mjs
MEMOED_DOTNET_BOX="$scratch/question-result-r5.json" node --test apps/windows/tests/companion.test.mjs
cd "$scratch/server"
node "$scratch/npm-11.20.0/bin/npm-cli.js" test
env -u MEMOED_DOTNET_HOST -u MEMOED_DOTNET_MAILBOX_TEST -u MEMOED_WINDOWS_QUESTION_WIRE \
  node "$scratch/npm-11.20.0/bin/npm-cli.js" run test:emulator
MEMOED_DOTNET_HOST="$sdk" \
  MEMOED_DOTNET_MAILBOX_TEST="$repo/apps/windows/tests/bin/Release/net11.0/ProtocolTests.dll" \
  MEMOED_WINDOWS_QUESTION_WIRE="$scratch/question-wire-r5.json" \
  node "$scratch/npm-11.20.0/bin/npm-cli.js" run test:emulator
```

로컬 로그는 scratch의 `question-r5-unit.log`, `question-r5-emulator-default.log`, `question-r5-emulator-dotnet.log`, `question-r5-windows.log`, `question-r5-companion.log`, `question-r5-win-x64.log`, `question-r5-store-build.log`, `question-r5-store-platform.log`, `question-r5-dependencies.log`다. Windows 전용 Store 플랫폼 검사는 종료 77로 기록했다. Rust 빌드와 잠금 의존성 설치, 44324–44328 전용 포트 절차는 기존 보고서를 따른다. 운영 provider와 실제 Firebase·Spark·Billing 접근 및 배포 TTL은 M4-01에 남는다. GitHub push·PR·merge는 진행하지 않았다. dispatch가 만료된 packet의 pair 슬롯이 최대 5분간 유지되는 점과 일시적 오류 후 companion 취소 관측이 멈출 수 있는 점은 이전 Minor 후속이다. [기존 mailbox 검증](../../docs/execution/v5.5/reports/M2-05.md)
