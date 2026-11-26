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

## M2-02 범위 필터와 늦은 원본 거부

검색과 시간순 기억은 **전체 / 내 기록 / 저장한 글**을 각각 고른다. 두 선택은 서로 독립이다. 앱을 새로 열면 전체로 시작하고, 회전이나 OS의 화면 복원에서는 고른 범위를 유지한다. 보호 Store는 웹 소스와 참고 목적의 소스를 저장한 글로 분류한다. 최신 기록 바로가기와 질문의 로컬 원본 검색은 범위와 관계없이 전체를 쓴다.

원본을 여는 동안 시간순 기억의 범위를 바꾸면 그 요청은 원본을 열지 않는다. 늦게 도착한 Store 거부는 Store가 그 출처의 현재 기록이 없다고 확인하거나, `STALE_ORIGINAL`에서 거부한 버전보다 새 버전을 확인하면 적용한다. 이때 새 범위의 목록·최신 기록·검색 미리보기와, 낡은 버전(기록이 없으면 모든 버전)에 고정된 질문 원본에서 그 출처를 지우고 목록을 다시 읽는다. 원본 파일 손상이나 같은 버전의 `STALE_ORIGINAL`처럼 현재 기록이 그대로인 거부는 화면을 바꾸지 않고 다음에 원본을 열 때 다시 확인한다. 실행 근거는 [M2-02 인계 기록](../../docs/execution/v5.5/reports/M2-02.md)의 "#147 대체"에 있다.

## M2-02 Cloud AI 질문 경로와 한계

텍스트 질문의 경로는 질문을 시작할 때 기기 모델이 준비됐는지로 앱이 고른다. SDK가 실행 중에 기기에서 cloud로 자동 전환하는 것이 아니다. 준비됐으면 기기 경로로 답하고 서버 scope를 열지 않는다. 준비되지 않았으면 다음 조건을 모두 갖춘 경우에만 서버에 결속된 route를 연다. Cloud AI 동의, 등록된 기기, 검증된 원본 1개 이상이다. 이 route는 `prefer_on_device`(기기 허용·미준비)로 구성된다. Core는 그중 서버가 허가한 `ONLY_IN_CLOUD` 부분집합만 dispatch한다. 공식 SDK의 PREFER_ON_DEVICE 분기(HY-02)는 실행하지 않았으며 **NOT_RUN**이다.

- 원본 결속: 질문 검색 결과(최대 8건) 가운데 기기에서 다시 검증한 활성·로컬·비샘플 원본만 grant와 scope에 ID·버전으로 결속한다. 철회되었거나 질문과 무관한 원본은 서버나 모델로 가지 않는다. 원본 본문은 모델 요청에 들어가지 않는다. ID·종류·작성 시각 메타데이터는 Gemini로, 버전과 내용 digest는 서버로 간다.
- 결론: plan이 결속 원본을 읽으면 기기 경로와 같이 원문 인용을 결론(`grounded_evidence`)으로 보이고, 인용 원본을 열면 바이트가 일치한다. 이 경우 유료 호출은 plan 1회다. plan이 아무 원본도 읽지 않으면 설명을 모델로 보내지 않고 '근거 부족'으로 끝낸다. 이 경우 검색으로 찾은 로컬 원본 목록은 실행 직후 화면에서만 보인다. 앱 복귀(onResume)나 재시작 뒤 복원된 답에서는 인용이 없으므로 목록이 0개가 된다. 복원 후에도 목록을 유지하는 것은 후속 이슈로 남긴다. 원본이 하나도 없으면 cloud를 열지 않고 기기 경로나 분석 대기로 둔다.
- 서버의 원본 최신성: Android 로컬 원본은 서버가 독립적으로 최신성을 검증하지 않는다. 서버는 요청 기기가 결속한 grant 버전을 신뢰한다. 기기는 dispatch 직전과 답을 표시·복원하기 전에 원본이 바뀌지 않았는지 다시 확인한다.
- 복원: 설명을 모델 없이 만든 실행은 기기가 저장 직후 `settle_question`을 보내 완료로 기록하고, 이후 읽기 전용 스냅샷으로 복원된다. settle에는 재시도가 없다. 실패하면 서버는 질문 기한(시작 후 45초)이 지난 뒤에 완료 스냅샷을 연다. 조건은 측정·예약한 단계가 모두 정산된 것이다. 따라서 settle이 실패한 답을 기한 안에 앱 복귀(onResume)나 재시작으로 다시 확인하면 철회된 것으로 보인다. 그 화면은 다음 재시작까지 유지된다. 기한 뒤의 재시작에서는 근거 답으로 복원된다(서버 단위·Emulator 시험으로 확인했고, 앱 화면 회복은 코드 판독 기준이며 실행으로 확인하지 않았다). 이 기한 경로는 정산되지 않은 단계가 있는 실행과 다른 요청자에게는 열리지 않고, 음성 실행에는 적용되지 않는다. 설명을 측정만 하고 예약하지 않은 실행과 전사까지 정산된 음성 실행이 기한 뒤에도 거절되는 것도 서버 단위·Emulator 시험으로 확인했다.
- 오프라인 복귀: 보이던 Cloud AI 답(원본을 결속한 텍스트 답과 음성 답)은 오프라인으로 앱에 돌아오면 숨긴다. 이 답은 내부적으로 재확인 대기 상태가 되며, 화면 문구는 기존 철회 화면과 같다. 재확인은 앱에 다시 돌아올 때(onResume)나 재시작할 때만 일어난다. 앱이 앞에 있는 동안 연결만 복구되면 재확인하지 않는다. 재확인에서는 서버의 완료 스냅샷과 동의·원본 검사를 먼저 통과해야 답을 다시 보인다. 온라인인데 서버 확인이 실패(시간 초과·서버 오류)하면 재시작 전까지 숨긴다. 오프라인 중에 Cloud AI를 철회했거나, 재확인이 진행되는 동안 철회했거나, 원본이 바뀌었거나, 서버가 scope를 삭제·철회했으면 다시 보이지 않는다. 화면을 철회 상태와 구별해 '오프라인 · 마지막 확인 시각'으로 표시하는 것은 문구와 레이아웃 변경이 필요하므로 후속으로 남긴다.
- 동의 저장: Sync·Cloud AI·Share 동의 변경은 화면이 아니라 앱 범위에서 저장한다. 변경은 누른 순서대로 대기열에 들어가고, 그 뒤에 Store 잠금을 얻는 모든 사용보다 먼저 적용된다(이미 진행 중인 질문이 잠금 밖에서 읽는 동의 값은 기존과 같다). 재확인이 Store를 쥔 동안 Cloud AI를 철회하고 바로 화면을 다시 만들어도(회전·접기) 철회는 저장된다. 새 화면은 철회된 답을 복원하지 않고 설정에서도 Cloud AI를 허용 안 함으로 보인다(합성 authority와 오프라인 API 36 에뮬레이터 시험). 이전에는 이 경우 화면 취소로 저장이 사라졌다. 저장 전에 앱 프로세스가 종료되면 대기 중인 변경은 남지 않는다.
- 음성 질문 한계: 음성 Cloud 질문의 scope에는 원본이 0개다. 가치는 전사다. 전사 뒤 plan·explain 유료 2회가 만드는 답은 '근거 부족'(`no_read_sources`)이며, 근거 있는 답변이 아니다. iOS M2-01의 음성 질문과 같은 한계다.
- 질문 검색은 질문의 모든 단어가 들어 있는 메모만 찾는다. 따라서 자연어 질문은 결속 원본이 0개가 되어 cloud를 열지 않는 경우가 많을 수 있다. 실제 도달률은 측정하지 않았다.
- 등록 파일 이름은 기존 설치 때문에 `memoed-voice-registration-v1.json`으로 유지한다. schemaVersion 1(음성)과 2(음성·텍스트)를 모두 담는다. v1을 v2로 바꾸면 등록 digest가 바뀌어, 이전 음성 Cloud 답변은 복원되지 않고 철회 상태로 보인다.
- 실기기 기기 경로: Fold8(SM-F971N, API 37)에 `adafc49`의 제품 Kotlin·Core를 격리 Debug 패키지로 설치해 확인했다. 이 패키지는 앱과 계측에서 INTERNET 권한을 뺐고 합성 Firebase 설정을 쓴다. D-20 이전 코드(ML Kit Prompt API 직접 호출)로 실제 Gemini Nano 텍스트 질문 1건을 실행했고 1/1이 기기 안(`on_device`)에서 답했다. Cloud 측정·호출은 0회였다. 결론은 근거 있는 답(`grounded_evidence`)이었고, 인용 원본을 다시 열면 바이트가 일치했다. 합성 provider·authority와 로컬 경로를 쓰는 회귀 37건을 포함해 같은 묶음 38/38이 통과했다.
- 앱 전경 필요: AICore는 앱이 전경에 있을 때만 이 모델을 쓰게 한다. 앱이 배경이면 토큰 측정을 `[ErrorCode 30] Background usage is blocked`로 거절한다(Fold8 진단에서 관측). 앱은 이 거절을 일반 실패와 구별한다. 질문은 분석 대기(`deferred`, 사유 `sdk_input_measurement_unavailable`)로 저장되고, 예약·호출은 하지 않는다. 화면은 기존 저장 상태 문구("텍스트 질문을 저장했어요. 이 기기에서는 질문 분석을 제공하지 않아요.")를 그대로 쓴다. 이 문구는 배경 거절에는 정확하지 않으며, 문구 변경은 후속으로 남긴다. 전경에서 같은 질문을 다시 하면 답한다. 이 분류는 합성 예외로 JVM과 오프라인 API 36 에뮬레이터에서 확인했고, 실기기에서 다시 재현하지는 않았다. 배경에서 돌아올 때 안내하거나 자동으로 다시 시도하는 기능은 없다.
- 실제 Firebase·Gemini Cloud 호출, App Check, 과금은 검증하지 않았다. Cloud AI 경로의 동작은 합성 authority·provider와 오프라인 API 36 에뮬레이터, Firestore/Auth Emulator로만 확인했다.

## D-20 기기 내 생성의 Firebase AI Logic 경유 (2026-11-26)

해커톤 규정("All of your app's AI inference should go through Firebase AI Logic", "don't call other model APIs directly")에 맞춰, 텍스트 질문 plan의 기기 내 생성을 ML Kit Prompt API 직접 호출에서 Firebase AI Logic으로 옮겼다.

- 호출 경로: `QuestionTextSdk.kt`는 Firebase AI Logic `GenerativeModel`을 `OnDeviceConfig(mode = ONLY_ON_DEVICE, maxOutputTokens, candidateCount = 1)`로 만들고 `countTokens`와 `generateObject`를 부른다. 스키마는 `@Generable` data class에서 `firebase-ai-ksp-processor` 17.0.0이 만든 `firebaseAISchema()`다. 공식 문서상 기기·hybrid 구조화 출력에는 이 방식만 지원되고, 수동 `JsonSchema`/`responseSchema`는 `ONLY_IN_CLOUD` 전용이다. 앱 코드(`app/src/main`)는 ML Kit API를 부르지 않는다. ML Kit GenAI는 `firebase-ai-ondevice`의 전이 의존성으로만 남고, KSP가 생성한 `*_MlKitCompanion`·provider 코드는 SDK 처리기가 만든 것이다.
- SDK 내부 동작(16.0.0-beta08 바이트코드 확인): on-device `generateObject`는 ML Kit typed 요청을 `includeSchemaInPrompt = true`로 보낸다. 따라서 Core의 `promptVersion` 접미사 `mlkit-typed-schema-in-prompt@1`와 전송 ID `android-question-mlkit-typed-plan-v1`의 의미(ML Kit typed 스키마를 프롬프트에 포함)는 유지되어 Core·저장 데이터 호환을 위해 이름을 바꾸지 않았다. 원장·receipt의 `sdkVersion` `18.2.0+ondevice16.0.0-beta08`은 이제 실제 호출 SDK와 일치한다.
- 출처(provenance): dispatch 뒤 SDK가 `response.inferenceSource == ON_DEVICE`를 보고한 경우에만 typed plan 결과를 반환한다. 그 밖의 값이면 실패(`unknown`)로 끝나고 receipt의 provenance는 `unknown`이다.
- 배경 거절: Firebase On-Device는 AICore의 `[ErrorCode 30]`을 `FirebaseAIOnDeviceUnknownException`으로 감싼다. 앱은 원인 사슬의 AICore 메시지로 배경 거절을 구별하고, 기존처럼 분석 대기(`sdk_input_measurement_unavailable`)로 저장한다.
- 남은 차이: (1) on-device `countTokens`는 스키마 없이 프롬프트만 센다. 이전 ML Kit typed `countTokens`는 프롬프트에 포함되는 스키마까지 셌으므로, 측정값이 실제 입력보다 작을 수 있다(측정 방법 이름 `ml_kit_android_typed_plan_count_tokens_v1`은 Core 프로토콜 호환 때문에 유지). (2) on-device `generateObject`의 finish reason은 SDK가 항상 `STOP`으로 채운다. 실제 `MAX_TOKENS` 절단은 receipt의 `sdkFinish`로 드러나지 않는다.
- PREFER_ON_DEVICE 미사용: 텍스트 질문은 계속 앱이 시작 시점의 준비 여부로 경로를 고른다. Core는 기기 모델이 준비되고 Cloud AI가 허용되면 Android `prefer_on_device`를 공식 hybrid(`official_hybrid`)로 고르지만 그때 시도 2회(cloud 1회)를 예약하고 1회 bound는 거절한다(`crates/memoed-core/tests/android_hybrid_policy.rs`). 현재 서버는 Android 질문 정책을 단계당 `attempts = 1`, `cloudAttempts = 1`로만 허가하고(`server/src/authority.mjs` 정책 catalog·`reserve`), `text_goal` 목표 한도도 2회다. 따라서 이 경로를 열면 서버 grant·영수증 경로 밖의 cloud fallback 없이는 예약 단계에서 `policy_denied`가 된다. 서버 정책·한도 변경과 배포 전에는 SDK PREFER를 쓰지 않는다. 동의가 없으면 cloud 경로는 열리지 않고 `ONLY_ON_DEVICE`만 쓴다.
- 실기기: Galaxy S23 Ultra(SM-S918N, Android 16/API 36)에 Debug 빌드를 설치해 opt-in 계측(`-e firebaseOnDeviceProbe true`)을 실행했다. 이 기기에는 AICore 패키지가 없고 Firebase AI Logic의 `checkStatus()`는 `UNAVAILABLE`이었다. 생성된 스키마 provider 3개가 ServiceLoader로 등록된 것을 확인했다. 격리 Store에서 Cloud AI 동의 없이 질문하면 분석 대기(`cloud_not_allowed`)로 저장되고 측정·호출·cloud는 0회였다. 실제 기기 모델로 `generateObject`를 실행한 근거는 아직 없다(AICore 지원 기기 필요).
