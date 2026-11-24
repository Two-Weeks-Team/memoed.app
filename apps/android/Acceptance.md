# Android 첫 가치 수용

## UI 준비 근거

독립 UI 준비 기준은 `36d17827395692a75f92623c5cc4ba615c40923d`다. 임시 패키지 `co.twoweeks.memoed.uiprep`에서 검증한 결과를 기록한다. M2-02 제품 검증은 M2-01 정식 수용 후 진행한다. iOS 첫 가치와 실기기 검증 분모를 비교할 때 제품 source의 보고서를 사용한다. [iOS 기준](https://github.com/Two-Weeks-Team/memoed.app)

| 과업 | 실행 분모 | 관측 상태 |
|---|---|---|
| 첫 화면과 탭 복귀 | `기억 / 준비` · 영어/한국어 · Android Views · 기기 및 AVD · 프로세스 재실행 | API 36 arm64 Galaxy S23 Ultra에서 영어·한국어 탐색과 재실행 뒤 선택 탭 복구를 확인했다. 한국어에서 글자 배율 2.0 조건을 적용했다. AVD 탐색 증거도 있다. |
| 보호 저장과 원본 | 메모·웹 발췌·사진·음성·영상 · 비어 있음/미분석/사용 불가 · 재실행 · NFC/NFD·emoji | 제품 진입점, M1 Store·검색·원본 anchor 연결과 검증이 필요하다. |
| 캡처와 선택 | 마이크 허용/거부/중단 · 시스템 picker 취소/가져오기 · 접근 상실 · 잠금·백그라운드 | 실제 제품 앱에서 검증한다. |
| 질문·준비·정정 | 텍스트·음성 · 탭/hold 대체 · 재실행 · 관련/무관 정정 · 늦은 효과 | 기존 JNI 런타임·Store의 제품 연결 후 같은 과업을 수행한다. |
| 목적별 동의와 연결 상태 | Sync·CloudAI·Share 8조합 · 거절/철회 · 오프라인/재연결 · 합성 권위/실제 서버 경로 | 합성 Core 회귀와 기기의 실제 서비스 경로를 따로 기록한다. |
| 지원 SDK와 실기기 | 앱 minSdk 26 · compile/targetSdk 37 · 실제 API/ABI·SDK/model/locale | Galaxy S23 Ultra(SM-S918N)의 Google Play AICore 페이지에 이 기기에서 설치할 수 없다는 표시가 나왔다. 물리 Nano 지원 호스트와 승인된 App Check·실추론 경로가 필요하다. |
| 동등성과 접근성 | 한국어/영어 · 큰 글씨/회전 · TalkBack · 키보드·포커스 · 실제 조작 수 | 탐색 준비에서 한국어 큰 글씨와 회전을 확인했다. 제품 전체 과업과 TalkBack은 미실행이다. |

원문 UI·설치·재실행 로그는 이 준비 작업공간의 `tmp/m2-02/`에 있다.

## 제품 메모 경로

선행 수용 기준은 main `e356c9affd682ed5af533c9c918ce85520c0a8ac`이다. 제품 Debug 앱 `co.twoweeks.memoedagent.debug`에서 실제 화면으로 합성 메모를 저장하고, M1 보호 Store와 JNI를 통해 검색해 원문을 열었다. 같은 설치의 보호 Store를 닫고 다시 열어 검색하는 테스트와 원본 바이트 비교도 실행했다.

| 관측 범위 | 결과 |
|---|---|
| Galaxy S23 Ultra · Android API 36 · ARM64 | 영어 글자 배율 1.0과 한국어 2.0에서 각각 탐색 1/1, 제품 메모 여정 3/3 |
| 전용 AVD · Android API 36 · ARM64 | 같은 두 조건에서 각각 탐색 1/1, 제품 메모 여정 3/3 |
| 앱 JVM 단위 테스트 | UTF-8 크기·제어 문자 검사 2/2 |
| APK와 병합 매니페스트 | Debug와 서명 전 Release의 설치 ID, launcher, minSdk 26, targetSdk 37, ARM64 JNI SHA 일치, 예상 권한 및 Google Services 설정 부재를 확인했다. 제품 매니페스트에 M1 Store XML이 병합됐고 `allowBackup=false`다. |

동일 APK의 SHA-256은 다음과 같다.

- Debug `4c4cac795b0d57809e9c482d10a1a63a30fd695bbc5937c68c5397c64542a8c3`
- Debug AndroidTest `0cf102ef7f3e36af738092cef2ee26c80a01688ccd58636e26db13fb7bff79b0`
- Release(unsigned) `7bdc645c1c3b6ba2a785e361d3936ebc88a8dc60c919ffacd118af61e8e6fa7a`

로컬 실행 도구는 Temurin 17.0.18+8, Rust 1.100.0, NDK r30 30.0.16248370, Gradle 9.9.1, AGP 9.5.1, Kotlin 2.4.21이다. 2026-11-22 공식 자료의 새 Gradle 패치는 9.9.2이며 작업은 기존 9.9.1 pin을 사용했다. Firebase BoM 35.2.0과 AI Logic 18.2.0을 조립했고, On-Device 16.0.0-beta08은 미리보기 의존성이다. [Gradle 릴리스](https://gradle.org/releases/) · [Kotlin 릴리스](https://kotlinlang.org/docs/releases.html) · [Rust 릴리스](https://blog.rust-lang.org/releases/) · [Firebase 릴리스](https://firebase.google.com/support/release-notes/android)

위 APK로 Galaxy와 전용 AVD에서 각각 제품을 강제 종료한 다음 새 프로세스로 시작해 직전에 저장한 메모를 찾고 원문을 비교했다. 한국어 입력기가 변환한 문자열을 원문으로 읽어 비교했다. 영어 입력을 그대로 기대했던 계측의 최초 실패도 보존했다.

이후 인계 후보에서는 참고 발췌·준비·정정, Activity 재생성의 초안 유지, 중간 staging의 같은 run 복구, 기존 앱 프로세스의 누락 색인 재구축을 추가했다. 이 코드와 앞선 실기기 APK의 실행 범위는 [M2-02 인계 기록](../../docs/execution/v5.5/reports/M2-02.md)에 기록한다.

## #142 Android 후속 1 — 빠른 기록과 최신 기록 1건

기준은 #141을 병합한 main `5397ce7c65fa328b12bc25a8096e2abe8f494e8a`다. 기본 **기억** 탭에서 메모·음성 기록·사진/영상 가져오기·검색을 바로 사용할 수 있다. 최신 기록 영역은 현재 로컬 개인 기록 1건의 종류와 시각만 표시한다. 원본 열기는 보호 Store의 현재 세대·revision·접근 상태와 원본 무결성을 확인한다. 검색 결과의 인용 구절 열기는 변경하지 않았다.

- 오프라인 API 36 AVD 1대의 제품 진입점 계측: `OK (36 tests)`. 새 회귀는 진입점, 최신 메모 전체 원문, 합성 picker 결과를 통한 사진 교체, 공급자 사본 제거 뒤 보호 사진의 픽셀 확인, 닫기, Activity 재실행, 정정·철회 후 원문 0을 확인했다.
- 같은 AVD에서 강제 종료 전후 서로 다른 앱 프로세스가 같은 합성 최신 메모를 열고 닫으면 원문을 제거함을 확인했다. 보호 Store 기존 원본 집중 회귀는 `OK (4 tests)`였다.
- Strict Debug·Release·AndroidTest 빌드와 JVM 3/3 완료. 두 제품 APK 검사 모두 `"pass": true`; 병합 매니페스트 검사 완료. 첫 컴파일 실패는 `Unresolved reference 'openLatest'.`였고, 첫 전체 실행에 `Timed out waiting for memory_result`가 있었다. 메모 저장 완료 안내를 최신 기록 갱신 뒤로 옮겨, 안내 직후 검색이 무시되는 경합을 없앴다.
- 이 후속의 음성 버튼은 진입점 노출을 확인했다. 새 마이크 센서 입력, 실제 picker 조작, 수동 시각 검사, TalkBack, Fold8, 운영 네트워크, OS 백업·복원은 이 후보에서 검증하지 않았다. 카메라, 통합 피드, 범위 필터, 이름 있는 준비 계획은 별도 후속이다.

## #142 Android 후속 2 — 시스템 카메라

기억 첫 화면에서 **사진 촬영**과 **영상 촬영**을 누르면 시스템 카메라를 연다. 카메라가 없거나 열리지 않으면 기존 보관함 선택기로 이어진다. 촬영 취소는 저장하지 않으며, 결과 파일이 비어 있거나 저장할 수 없으면 오류를 표시하고 보관함을 계속 제공한다. 정상 촬영은 보호 Store에 원본을 저장하고 최신 기록에서 다시 열 수 있다. 새 런타임 권한은 없다.

합성 수용 시험 `CameraNavigationTest`는 별도 UID의 테스트 카메라가 사진에는 쓰기만, 영상에는 `openFileDescriptor(uri, "rw")`를 사용할 수 있는지 확인한다. 각 요청의 새 빈 파일에만 접근을 부여하고, 반환·취소·실패 후 회수한다. 촬영 성공·취소·미지원 대체·빈 출력 처리 뒤 임시 파일이 없는지 확인한다. 사진과 영상은 최신 카드에서 열고, 프로세스를 강제 종료한 뒤 별도 계측 `CameraProcessReadbackTest`에서 보호 원본의 크기·SHA-256·전체 바이트를 재확인한다.

프로세스 중단 회귀는 일반 제품 APK와 별도로 `-I "$PWD/apps/android/camera-lifecycle.init.gradle"`을 붙여 Debug 및 AndroidTest APK를 빌드한다(출력: `apps/android/app/build/camera-lifecycle/outputs/apk/`). 이 시험 빌드는 카메라 인텐트의 수신자만 지정한다. 일회용 AVD에 두 APK를 설치한 뒤 `python3 apps/android/test_camera_lifecycle.py --serial emulator-PORT --clear-fixtures`를 실행한다. Android가 저장한 요청을 복원하면 같은 파일로 완료하고, 복원할 요청이 없으면 첫 앱 실행에서 임시 파일을 즉시 지우며 아무 원본도 저장하지 않는다. 앱에서 저장 중인 출력도 정리 대상이 아니다. 시험은 두 Debug 패키지의 데이터를 지운다. API별 실행과 한계는 [M2-02 인계 기록](../../docs/execution/v5.5/reports/M2-02.md)에 있다. 통합 피드와 범위 필터는 이 후속에 포함되지 않는다.

## #142 Android 후속 3 — 통합 시간순 기억 피드

기억 화면의 시간순 목록은 로컬 메모·참고 발췌·사진·영상·음성을 함께 표시한다. 보호 Store는 기록 시각 내림차순, 같은 시각은 소스 ID 오름차순으로 128건씩 반환한다. **이전 기억 더 보기**를 누를 때 이미 읽은 범위가 정정·철회·세대 변경으로 달라졌으면 현재 첫 페이지로 돌아간다. 검색의 최근 128건 범위는 그대로다.

원본을 열 때 현재 버전과 Store 접근 권한을 다시 확인한다. 원본 창을 닫으면 아래 목록의 같은 행과 위치로 돌아가며 행에 포커스가 돌아온다. 표시된 정정은 원본을 덮어쓰지 않는다. 범위 필터, 준비 계획, 스키마와 시스템 권한은 변경하지 않았다. 실행 근거는 [M2-02 인계 기록](../../docs/execution/v5.5/reports/M2-02.md)에 분리해 기록한다.

## M2-02 Cloud AI 질문 경로와 한계

텍스트 질문의 경로는 질문을 시작할 때 기기 모델이 준비됐는지로 앱이 고른다. SDK가 실행 중에 기기에서 cloud로 자동 전환하는 것이 아니다. 준비됐으면 기기 경로로 답하고 서버 scope를 열지 않는다. 준비되지 않았으면 다음 조건을 모두 갖춘 경우에만 서버에 결속된 route를 연다. Cloud AI 동의, 등록된 기기, 검증된 원본 1개 이상이다. 이 route는 `prefer_on_device`(기기 허용·미준비)로 구성된다. Core는 그중 서버가 허가한 `ONLY_IN_CLOUD` 부분집합만 dispatch한다. 공식 SDK의 PREFER_ON_DEVICE 분기(HY-02)는 실행하지 않았으며 **NOT_RUN**이다.

- 원본 결속: 질문 검색 결과(최대 8건) 가운데 기기에서 다시 검증한 활성·로컬·비샘플 원본만 grant와 scope에 ID·버전으로 결속한다. 철회되었거나 질문과 무관한 원본은 서버나 모델로 가지 않는다. 원본 본문은 모델 요청에 들어가지 않는다. ID·종류·작성 시각 메타데이터는 Gemini로, 버전과 내용 digest는 서버로 간다.
- 결론: plan이 결속 원본을 읽으면 기기 경로와 같이 원문 인용을 결론(`grounded_evidence`)으로 보이고, 인용 원본을 열면 바이트가 일치한다. 이 경우 유료 호출은 plan 1회다. plan이 아무 원본도 읽지 않으면 설명을 모델로 보내지 않고 '근거 부족'으로 끝낸다. 이 경우 검색으로 찾은 로컬 원본 목록은 실행 직후 화면에서만 보인다. 앱 복귀(onResume)나 재시작 뒤 복원된 답에서는 인용이 없으므로 목록이 0개가 된다. 복원 후에도 목록을 유지하는 것은 후속 이슈로 남긴다. 원본이 하나도 없으면 cloud를 열지 않고 기기 경로나 분석 대기로 둔다.
- 서버의 원본 최신성: Android 로컬 원본은 서버가 독립적으로 최신성을 검증하지 않는다. 서버는 요청 기기가 결속한 grant 버전을 신뢰한다. 기기는 dispatch 직전과 답을 표시·복원하기 전에 원본이 바뀌지 않았는지 다시 확인한다.
- 복원: 설명을 모델 없이 만든 실행은 기기가 저장 직후 `settle_question`을 보내 완료로 기록하고, 이후 읽기 전용 스냅샷으로 복원된다. settle에는 재시도가 없다. 실패하면 서버는 질문 기한(시작 후 45초)이 지난 뒤에 완료 스냅샷을 연다. 조건은 측정·예약한 단계가 모두 정산된 것이다. 따라서 settle이 실패한 답을 기한 안에 앱 복귀(onResume)나 재시작으로 다시 확인하면 철회된 것으로 보인다. 그 화면은 다음 재시작까지 유지된다. 기한 뒤의 재시작에서는 근거 답으로 복원된다(서버 단위·Emulator 시험으로 확인했고, 앱 화면 회복은 코드 판독 기준이며 실행으로 확인하지 않았다). 이 기한 경로는 정산되지 않은 단계가 있는 실행과 다른 요청자에게는 열리지 않고, 음성 실행에는 적용되지 않는다.
- 음성 질문 한계: 음성 Cloud 질문의 scope에는 원본이 0개다. 가치는 전사다. 전사 뒤 plan·explain 유료 2회가 만드는 답은 '근거 부족'(`no_read_sources`)이며, 근거 있는 답변이 아니다. iOS M2-01의 음성 질문과 같은 한계다.
- 질문 검색은 질문의 모든 단어가 들어 있는 메모만 찾는다. 따라서 자연어 질문은 결속 원본이 0개가 되어 cloud를 열지 않는 경우가 많을 수 있다. 실제 도달률은 측정하지 않았다.
- 등록 파일 이름은 기존 설치 때문에 `memoed-voice-registration-v1.json`으로 유지한다. schemaVersion 1(음성)과 2(음성·텍스트)를 모두 담는다. v1을 v2로 바꾸면 등록 digest가 바뀌어, 이전 음성 Cloud 답변은 복원되지 않고 철회 상태로 보인다.
- 실기기 ML Kit 준비 상태, 실제 Firebase·Gemini 호출, 과금은 검증하지 않았다. 위 동작은 합성 authority·provider와 오프라인 API 36 에뮬레이터, Firestore/Auth Emulator로만 확인했다.
