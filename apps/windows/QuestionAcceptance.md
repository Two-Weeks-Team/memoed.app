# M2-05 Windows 질문과 독립 검토 보정

2026-11-24 KST. 기준 commit `cab02f1f3afd1f20823c6157bd1c7604f9ecb6bb`, tree `ba5ac877c4ae00586a11f2a88fd81d85e3db4e5d`. 변경은 `apps/windows/**`와 `adapters/windows/**`에 있다.

## 제품 여정

Windows 앱에서 승인된 workspace를 연결하고 질문을 입력한다. 현재 검색 결과에서 검증 가능한 텍스트 원본 하나를 선택할 수 있다. 동의 화면에서 목적지와 workspace, 질문, 전송을 허용할 원본 내용을 확인한다. 입력은 UTF-8 1,024바이트, 선택 원본은 UTF-8 2,048바이트로 제한한다.

기존 Core Runtime이 실행 순서를 만든다. 요청자 호스트는 on-demand scope와 lease, 검증 원본의 revision과 해시를 확인하고 Chrome mailbox의 `measure_input` 및 `invoke_sdk`, M1-03 `reserve`를 해당 Core effect에 연결한다. scope에 읽은 원본으로 결정론적 설명을 만들 수 있으면 Core가 Explain 모델 단계를 건너뛴다. 답변과 함께 검증된 인용을 표시하고, 사용자가 인용을 열 때 현재 scope와 원본 anchor를 다시 확인한다.

Core snapshot, outbox claim과 적용할 outcome은 Windows 보호 Store의 암호화 행에 CAS로 기록한다. 정상 완료된 질문은 현재 권한과 원본 revision을 확인한 뒤 복원한다. 결과가 불확실한 작업은 중단 상태와 입력을 보여준다. 복원 동작에서 SDK와 실행권을 다시 요청하지 않는다.

## 검토 보정

- 자격증명 대상은 관리자가 별도 설치한 HKLM 등록의 HTTPS 경로, Chrome 경로, workspace, owner 및 requester session에 결속한다. 사용자가 두 URL이 같은 JSON을 붙여 넣어 실행하는 진입점은 제거했다. 앱은 등록과 Credential Manager의 결속이 유효할 때에만 실행을 준비한다.
- 원본 열기는 기존 descriptor·generation·인증 암호문 검사를 거친 뒤 원본 SHA-256을 대조한다. 손상된 원본은 평문을 반환하기 전에 버퍼를 지운다. macOS 합성에서 텍스트, 사진, 음성 payload의 해시 실패와 메모리 지우기를 검사했다. Windows 전용 Store 회귀에 descriptor 손상과 잘못된 generation 및 원본 변조 세 유형을 추가하고 빌드했다.
- 녹음 백그라운드 worker는 WinMM 이벤트 입력, 고정 6,400바이트 버퍼 두 개, monotonic 120초 중지와 최대 1,920,000개 mono PCM 샘플 상한을 사용한다. 잠금·절전·종료는 WPF 정리 전에 worker에 직접 중지를 알린다. deadline과 중지 뒤 반환된 버퍼는 저장하지 않는다. 이 변경은 M3 결합 ContextSet을 추가하지 않는다. [WaveIn 이벤트 방식](https://learn.microsoft.com/en-us/windows/win32/api/mmeapi/nf-mmeapi-waveinopen) · [WaveIn 리셋](https://learn.microsoft.com/en-us/windows/win32/api/mmeapi/nf-mmeapi-waveinreset) · [버퍼 소유권 반환](https://learn.microsoft.com/en-us/windows/win32/api/mmeapi/nf-mmeapi-waveinunprepareheader)

## 승인 워크스페이스 검증 포트

M1-03은 일반 클라이언트에게 `confirmMeasurement`와 `reconcile`을 공개하지 않는다. 앱은 기존 `/v0/authority`로 등록, lease, snapshot, 예약, capability 및 mailbox를 호출한다. 같은 등록 origin의 `POST /v0/windows-question-verification`은 승인 서비스가 구현할 검증 포트다. 요청자는 기존 device challenge에 실제 body digest를 서명한다. 응답은 `result.verified`, `result.runId`, `result.scopeDigest`, 필요한 경우 `result.effectId`를 결속한다.

| 검사 | 승인 서비스의 책임 |
|---|---|
| `question_scope_ready` | 승인된 요청자·workspace와 source metadata 및 정책을 확인한다. Source 등록이 필요하면 기존 신뢰된 서버 포트로 처리한다. |
| `question_verify_measurement` | 해당 run·effect·claim과 암호화된 응답의 로컬 검증 영수증 digest를 독립적으로 확인할 수 있는 provider 관측에 대조한다. 측정 확인을 M1-03에 적용한다. |
| `question_verify_invocation` | 같은 결속으로 실제 소비 관측을 검사하고 M1-03에 대사한다. 클라이언트가 자체 보고한 사용량으로 실행권을 해제하거나 환불하지 않는다. |

질문·원본 본문·SDK 응답은 이 검증 포트의 입력에 포함되지 않는다. 승인 포트가 아직 공급되지 않은 workspace에서는 질문 여정이 승인 단계에서 멈춘다. 운영 승인 서비스, Firebase, 실제 App Check, Windows 실기기 및 Nano는 **NOT_RUN → M4-01**이다. 실기기에서 WinMM의 장치 권한, native 콜백과 잠금·절전은 별도로 검증한다.

## 로컬 증거

macOS 27.2 arm64, .NET SDK 11.0.100, 기존 Rust 1.100.0 Core DLL(호스트용 dylib), Node 26.13.1. 기존 공통 companion/서버 락과 새 배포 경로의 변경은 없다.

| 검증 | 관측 |
|---|---|
| Windows 질문·검토 합성 13개 시나리오 | 실제 Core ABI와 제품 `QuestionHost`·`QuestionWorkflow`·`QuestionJournal`을 실행했다. 호스트와 CAS 저장 backend는 합성이다. 근거 질문은 Plan의 measure/reserve/invoke 뒤 검증 원본 read와 결정론적 설명을 완료했다. 무근거 질문은 Core가 낸 Plan 및 Explain 각각의 measure/reserve/invoke를 따라갔다. |
| 철회·만료·재시작 | 권한 철회, 분석 중 원본 변경, 기한 경계, 취소 및 영수증 변조 이후 새 SDK 호출이 없었다. 합성 디스크 CAS 행을 새 runtime에서 다시 열어 완료된 답변과 불확실한 작업을 검사했다. SDK 호출을 반복하지 않았다. |
| 등록·원본·오디오 | 다른 HTTPS 목적지, workspace 또는 만료된 credential의 launch 및 전송 건수 0. 원본 해시 변조와 앱 버퍼 제거, 100회 PCM 압력에서 저장 3,840,000바이트 한계와 정확한 WAV 데이터 길이, deadline 이후와 정지 신호 이후 수용 0건을 확인했다. |
| 기존 검사 | .NET ABI·암호 15/15, Windows companion WebCrypto 5/5, 서버 단위 41/41. demo Auth/Firestore 전체 68/68에 실제 .NET requester의 device-proof mailbox 검사를 포함했다. 이 검사는 제품 질문 검증 포트의 서비스 실행과 별개다. |
| 교차 빌드 | .NET 11 `win-x64` WPF publish 종료 0. Windows 보호 Store 테스트 프로젝트 빌드 종료 0. Win32 장치와 Credential Manager의 실제 실행은 미실시다. |

실패 기록은 합성 인용 범위를 원본 문장 전체로 비교한 초기 단언, 합성 JSON 숫자 타입 차이와 Core Explain 생략 경로의 과대 기대를 포함한다. PCM 시험에서 WAV data 길이 필드 누락으로 실패한 뒤 헤더의 실제 PCM 길이를 기록하도록 수정했다.

```sh
(cd apps/windows && dotnet publish Memoed.Windows.csproj -c Release -p:RestoreLockedMode=true -o "$scratch/win-question-x64")
(cd apps/windows && DYLD_LIBRARY_PATH="$scratch/target/debug" dotnet run --project tests/ProtocolTests.csproj -c Release -p:RestoreLockedMode=true -- tests/mailbox-vector.json "$scratch/question-result.json")
dotnet build adapters/windows/store/Tests/Memoed.Store.Tests.csproj -c Release -p:RestoreLockedMode=true
node apps/windows/companion/build.mjs
MEMOED_DOTNET_BOX="$scratch/question-result.json" node --test apps/windows/tests/companion.test.mjs
node --test server/tests/authority.test.mjs server/tests/mailbox.test.mjs
```

호스트 Rust 빌드, 별도 scratch 프로젝트, 44324–44328의 demo Auth/Firestore 실행 절차는 [기존 mailbox 검증](../../docs/execution/v5.5/reports/M2-05.md)에 있다. 로컬 원시 로그는 `/tmp/memoed-validation `question-final.log`, `question-server-unit.log`, `question-emulator.log`다. 독립 검토의 Minor 두 건은 남았다. 아직 발행된 packet의 dispatch 만료가 pair 슬롯을 최대 5분 보유할 수 있고, 일시적 통신 오류 뒤 companion이 취소 관측을 멈출 수 있다. GitHub와 결합 수용은 총괄 배정에 남는다.
