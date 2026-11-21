# iOS 첫 가치 수용

제품 앱의 동일 source에서 확인한다. 합성 입력의 앱 실행, iPhone에서의 실제 실행, 실제 SDK/원격 통신 결과는 각각 기록한다.

| 과업 | 분모 | 기대 결과 | 상태 |
|---|---|---|---|
| 앱 시작과 저장 | iOS 26.5 Simulator / 지원 물리 iPhone / 한국어·영어 / 새 Store·재시작 | 빈 기억에서 직접 새 메모 저장. 보호 파일과 Core 영수증이 일치. 재시작 후 같은 원본 열기 | iOS 26.5 Simulator에서 합성 메모 및 재실행 확인. 물리 기기 대기 |
| 목적 있는 회수와 원본 | 메모·웹 원문·사진·음성·영상 / 검색 결과 있음·없음·미분석 / Unicode·emoji / 같은 기기 및 원본 없음 | 정확한 위치·원문·시각. 결과 없음과 원본 접근 실패를 구별 | Simulator 텍스트와 합성 WAV 원본 확인. 시스템 picker로 사진 저장·재실행·원본 열기 확인. 영상 선택·재생과 물리 기기 대기 |
| 준비와 정정 | 두 출처 / 준비 선택·재실행 / 관련·무관 정정 / 늦게 도착한 결과·삭제 | 관련 준비는 최신 화면에서 제거. 무관 준비와 원본 보존 | Source 1개 정정·원본 보존·stale 입력 거부와 Store 재열기 뒤 동일 초안 ID의 중복 방지 확인. 복수 Source 대기 |
| 미디어와 권한 | 마이크 거절·허용·중단, OS picker 취소·성공, 분석 불가 | 확보 원본은 보호 저장. 정지나 취소 뒤 추가 입력 없음 | Simulator에서 마이크 거부 뒤 텍스트 저장과 합성 입력 16 MiB 초과 차단 확인. 물리 캡처·중단 및 picker 취소 대기 |
| 요청 복구 | 같은 requestKey·서로 다른 runId / 동시에 두 Store 연결 / 프로세스 재실행 / 새 키·다른 owner | 최초 run에 결속. 같은 요청에서 새 예산 없음 | 동일 요청의 두 macOS Store 경합·재열기와 iOS Simulator의 실제 Native Core 시작·복구를 합성 authority로 확인. 제품 질문 버튼·물리 기기는 대기 |
| 접근성 | 큰 글씨 / VoiceOver / 색을 보지 않는 조작 / 키보드 탐색 / hold 대체 | 이름, 상태, 조작 및 복귀 위치를 인지 | NOT_RUN |
| 동의와 SDK | Sync·CloudAI·Share 8개 조합 / off·fail·revoked·reconnect / 실제 supported SDK 및 언어 | 독립 동의, 새 권한 검증, CloudAI=false 원격 AI payload 0 | NOT_RUN |

물리 기기에는 설치 전에 소유권과 현재 사용 상태를 확인한다. 원격 서비스·App Check·모델 실행은 실제 승인된 환경과 별도 증거를 사용한다. [M2-01 계획](../../docs/execution/v5.5/pr-plan.md#m2-01--ios-첫-가치-제품-앱)
