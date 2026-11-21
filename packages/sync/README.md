# 선택 동기화 수신 계약

[제품 명세 §11](../../docs/product/plan.md)과 [M1-04 구현 계획](../../docs/execution/v5.5/pr-plan.md#m1-04--선택-동기화충돌tombstone)을 따른다. Sync는 같은 계정의 지정한 다른 기기로 사용자가 검토한 컬렉션 C·발췌 q·별도 선택한 원본 S를 전달한다. CloudAI, Share와 임시 relay 결과는 각각의 권한을 사용한다.

## 송신 및 수신

1. 송신 Shell은 Core가 만든 `dispatch_transfer`의 effect ID와 정확한 manifest UTF-8 digest를 서버 선택 scope에 결속한다. 승인된 commit의 receipt ID와 server sequence만 `sync_committed`에 전달한다. 더 새로운 권한 seq가 관측되어도 실제 commit seq는 같은 effect의 영수증에 남는다. 다른 ID나 seq로 같은 commit을 바꿀 수 없다. 영수증은 수신/외부 전달을 보증하지 않는다.
2. 수신 Shell은 인증한 owner·workspace·송신/수신 기기·scope와 재접속 뒤의 신뢰된 snapshot을 지정한다. 서버가 보유한 consent epoch·manifest digest·commit·모든 의존 revision/접근 상태가 계약의 `authority`에 들어간다. 비동기화 모델 요청, relay, 외부 export는 이 수신 schema로 열리지 않는다.
3. `source_sync_receive`는 manifest와 receipt가 서버의 현재 commit에 속하는지 확인한다. 이전의 authority seq와 동일 seq의 다른 내용은 거부한다. 새 seq를 확인하면 콘텐츠 조회가 보류되거나 stale publication을 거부한 뒤에도 `observedWatermark`를 보호 Store에 단조롭게 기록한다. q/C/S의 별도 보기를 반환할 수 없는 상태에서는 `plan`이 없다. 오프라인에 보유한 개인 원본·마지막 확인 시각은 Shell의 기존 로컬 화면이 표시한다.
4. `apply_required`의 `plan`은 해당 수신 scope를 교체하는 보호 Store 작업이다. 권한/최신 snapshot을 Store 잠금 안에서 다시 확인하고, 제외된 사본과 파생물을 먼저 비활성화한다. `authorityWatermark`와 `receipt`를 실제 적용·purge와 함께 보존한다. Core는 그 Store에서 읽은 동일한 영수증과 현재 권한을 확인해 `current` 또는 `unavailable`을 반환한다. 앱은 `apply_required`의 본문을 표시하지 않는다.
5. 똑같은 scope/순서라도 S는 파일 staging과 manifest commit을 따로 대사한다. `pending`·`uploaded` 파일은 사용할 수 없다. `local`이 있는 적용 계획은 Store가 정확한 원본 사본의 byte 수와 prepared SHA-256을 직접 검증한 뒤 적용해야 한다. S의 중지·제거는 q 범위를 유지할 수 있다. q의 철회는 해당 발췌와 그 발췌가 선택된 C를 내린다. 정정·삭제로 바뀐 source revision/epoch는 이전 C/q/S에 재사용되지 않는다.

[수신 schema](contract.schema.json)는 JSON 모양을 검사한다. Core가 UTF-8 바이트 한도, 동결 digest, 수신 기기, snapshot 및 Store 적용 영수증 불변조건을 검사한다. 실제 서버 발급 및 Store 증명의 신뢰성은 각 어댑터가 확인한다. 합성 [재접속 행렬](tests/reconnect-cases.json)은 Core의 송신·수신·오프라인·부분 업로드 96개 조합을 구동한다.

## demo 제어 정본과 Web Store

- [서버 제어 포트](../../server/src/sync.mjs)는 이미 검증된 owner·등록 기기·명시 승인에만 사용하는 내부 함수다. Firebase Admin emulator transaction은 두 기기의 정확한 선택과 송신 기기의 동일 Core effect ID를 선택 범위 하나에 기록하고, workspace sequence와 동일한 Source revision을 사용한다. 이전 demo 범위의 효과 인덱스가 비어 있거나 불일치하면 새 게시를 거부하고 수신 범위를 닫는다. 등록 기기 증명과 이용자 동의의 실제 연결은 앱 쪽 소유다.
- 실제 파일은 제어 DB transaction 밖에서 처리한다. 검증한 파일의 digest·byte 수를 기록한 뒤에만 별도 활성화를 허용한다. 중지·권한 철회 때는 먼저 읽기를 차단하고, blob port의 제거 증거로 `removed`를 기록한다. 이 모듈은 실제 클라우드 파일의 물리 삭제를 수행하지 않는다.
- 발췌 철회는 공유본에서 발췌와 의존 C를 제외한다. 별도 승인한 S는 유지할 수 있다. 변경한 수신 manifest와 seq를 발급하되 송신의 이전 영수증은 그대로 대사한다. 정정·삭제로 종전 선택이 오래되면 수신 전에 원문과 파생 접근을 닫고 수신 가능한 payload를 제거한다.
- [Web 수신 포트](../../adapters/web/store/protected-store.mjs)는 늘 보호 Store 안의 watermark와 receipt를 읽는다. workspace와 scope의 진행을 먼저 내구화하고, 현재 scope의 이전 ciphertext를 삭제한다. 일반 Store의 Source tombstone은 같은 Source에 의존한 수신 사본에도 적용한다. 원본 검증과 보호 Store publication은 그 다음이다. 수신 포트는 연결할 때 Store 작업 세대를 고정한다. 전체 삭제 이후에는 이전 scope를 다시 게시할 수 없다. 파일 검증이나 본문 파싱이 실패해도 이미 관측한 새 권한을 보존하며, 파일 준비가 끝난 뒤 transaction 전에 다시 권한 유효 시간을 검사한다. 수신 원문과 영수증은 같은 IndexedDB transaction에 쓰며, 파일 열기 시 다시 digest를 확인한다. 부분 복원에서 오래된 파생본은 버리고 최신 권한과 영수증으로 재생성한다.
