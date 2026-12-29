# 생산 LOT 을 실적 저장 때 만들기 — 계약안 (2026-12-29)

상태: ①~⑦은 머지. ⑧은 개발 승인(2026-12-29).

## 정한 규칙 (사용자 결정 2026-12-29)

- 앞 W/O 가 채우다 만 LOT 은 다음 W/O 의 실적으로 이어 채운다(①).
- 덜 찬 LOT 은 완료하기 전까지 제품 입고를 막는다. 마감된 W/O 의 LOT 도 사유를 주고 미달로 완료한다(②).
- LOT 에는 LOT 크기까지만 담는다. 생산 수량이 넘으면 LOT 을 더 만든다. 마지막 LOT 이 모자라거나 포장 단위가 바뀔 수는 있다.
- 생산 LOT 은 배포할 때 미리 만들지 않고 실적을 저장할 때 하나씩 만든다.

LOT 크기만 W/O 에 저장한다. LOT 은 채우던 것이 없을 때 새로 만들고, 마지막 LOT 도 LOT 크기로 만든다.

## PR 순서

| PR | 내용 | DB | 짝이 되는 화면 |
|---|---|---|---|
| ③ | W/O 에 LOT 크기 저장 · LOT 크기 바꾸기 | 칸 하나(커밋 분리) | POP |
| ④ | 실적·정정에서 새 LOT 만들기 | 없음 | POP · 관리웹 수동 실적 |
| ⑤ | 마감 사유 「교대 종료」 | 코드값 한 줄(커밋 분리) | POP 마감 |
| ⑥ | LOT 추적에 이어 채운 W/O 모두 | 없음 | 없음 |
| ⑦ | 배포가 LOT 을 만들지 않음 · LOT 없는 양품 거절 | 없음 | 새 POP 필수 · 관리웹 배포 화면 |
| ⑧ | LOT 크기를 넘는 실적 거절 | 없음 | 새 POP 필수 |

③~⑥은 옛 POP 이 있어도 지금처럼 동작한다. ⑦·⑧은 새 POP 이 모든 단말에 깔린 뒤에 올린다. 스위치는 두지 않는다.
⑦ 전에 배포한 W/O 는 대기 LOT 을 그대로 쓴다. 대기 LOT 을 다 쓴 뒤에는 새 LOT 을 만든다.

배포 전 확인: 현장 DB 에서 「마감된 W/O 의 LOT · 미완료 · 미입고」 건수를 읽어 사용자에게 알린다. 그 LOT 은 같은 라인·품목의 다음 W/O 에 채우던 LOT 으로 나오고, 완료하거나 다 채울 때까지 새 LOT 을 만들지 못한다.

## ③ W/O 에 LOT 크기 저장 · 바꾸기

DB: `production.work_order.lot_size numeric(20,6) NULL`, 0 보다 크다는 CHECK. 이미 배포한 W/O 는 자기 LOT 가운데 가장 큰 `initial_qty` 로 채운다. 마감된 W/O 는 DB 가 수정을 막으므로 비워 둔다.

- `POST /production/work-orders/{workOrderId}:release` — 받은 `lotSize` 를 저장한다.
- `WorkOrder` 응답에 `lotSize`(배포 전이거나 이 칸이 생기기 전에 마감됐으면 칸이 없다) — 목록·상세·배포 응답.

`POST /production/work-orders/{workOrderId}/lots:resize`

- 본문 `{ lotSize, currentLotId? }` · 헤더 `Idempotency-Key`, `X-Worker-No`
- 응답 200 `{ lotSize, items: [{ lotId, lotNo, initialQty }] }` — `items` 는 크기가 바뀐 LOT
- 권한: 실적 등록과 같다(POP 단말 + 사번).
- 대상: W/O 의 `lotSize` 와, 이 W/O 의 완료·폐번되지 않은 LOT. `currentLotId` 가 이어받은 앞 W/O 의 LOT 이면 그 LOT 도 바꾼다. `currentLotId` 는 채우던 LOT 이 있으면 필수다.
- 바꾸지 않는 것: 완료한 LOT, 품목 기준정보, 지시수량
- W/O 의 `versionNo` 가 오른다.
- 기록: W/O 에 감사 기록 하나, 바뀐 LOT 마다 하나(`LOT_RESIZED` · 앞뒤 크기 · 사번 · 단말 · 시각)

| 거절 | 응답 |
|---|---|
| 0 이하 · 단위의 소수 자리를 넘음 | 400 `lotSize` RANGE |
| 대상 중 이미 담긴 양품보다 작음 | 400 `lotSize` RANGE 「이미 {0}개가 담긴 LOT 이 있어 그보다 작게 바꿀 수 없습니다.」 |
| `currentLotId` 가 대상이 아님 · 채우던 LOT 이 있는데 비움 | 400 `currentLotId` INVALID 「LOT 이 바뀌었습니다. 현재 LOT 을 다시 불러와 주세요.」 |
| 배포 전 · 마감 · 취소 · 원래 LOT 을 쓰는 재작업 · flowtrack W/O | 400 `workOrderId` STATE_LOCKED |

`feat/resize-lots` 에 만들어 둔 코드와 시험(6건)을 고쳐 쓴다.

시험
- 완료 1개·진행 1개·대기 2개에서 뒤의 3개와 W/O 크기가 바뀐다. 기록에 앞뒤 값과 사번이 남는다.
- 채우던 LOT 이 없을 때는 W/O 크기만 바뀐다.
- 이어받은 LOT 도 함께 바뀌고 그 앞 W/O 의 크기와 다른 LOT 은 그대로다.
- 담긴 수량보다 작으면 W/O 크기도 바뀌지 않는다.
- 마이그레이션 뒤 이미 배포한 W/O 의 크기가 맞다.

## ④ 실적·정정에서 새 LOT 만들기

`POST /production/production-results`

- 본문에 `newLot`(boolean, 생략 가능). true 면 서버가 LOT 을 만들어 `goodQty` 전부를 담는다. `lotAllocations` 와 함께 보내지 않는다.
- LOT 크기는 보내지 않는다. 서버가 W/O 의 `lotSize` 로 만든다.
- LOT 은 실적과 같은 트랜잭션에서 만들고 바로 진행 중(ACTIVE)이 된다. 응답 `lotAllocations` 에 새 `lotId`·`lotNo` 가 온다.
- 품질 상태는 지금 실적을 처음 담을 때와 같다. PQC 가 합격했거나 PQC 가 없으면 정상, 아니면 검사 대기다.
- LOT 번호 규칙은 그대로이고 날짜는 실적 시각의 공장 현지 날짜다. 지금은 배포한 날이다.
- 같은 `Idempotency-Key` 로 다시 보내면 처음 응답을 돌려주고 LOT 을 만들지 않는다.

`POST /production/production-results/{productionResultId}:correct`

- 본문에 `newLot`. 양품이 없던 실적에 양품을 넣을 때만 받는다(지금 `lotId` 를 받는 자리). 불량만 등록한 첫 실적을 양품으로 재판정하면 고를 LOT 이 없기 때문이다.

| 거절 | 응답 |
|---|---|
| 채우던 LOT 이나 대기 LOT 이 있음(이어받을 앞 W/O 의 LOT 포함) | 400 `newLot` STATE_LOCKED 「채우던 LOT 이 있습니다. 현재 LOT 을 다시 불러와 주세요.」 |
| `lotAllocations`(정정은 `lotId`)와 함께 보냄 · 양품이 0 | 400 `newLot` INVALID |
| W/O 에 LOT 크기가 없음 | 400 `newLot` STATE_LOCKED 「LOT 크기가 없습니다. LOT 크기를 먼저 정해 주세요.」 |
| 원래 LOT 을 쓰는 재작업 · flowtrack W/O | 400 `newLot` STATE_LOCKED |

「채우던 LOT」은 `GET /trace/lots?workOrderId=…&currentOnly=true` 가 돌려주는 LOT 이다. 서버는 다 차서 남는 수량을 다음 LOT 으로 나누지 않는다.

시험
- LOT 이 없는 W/O 에 `newLot` 으로 저장하면 LOT 하나가 크기·순번·종류·BOM 이 맞게 생기고 양품이 담긴다. 라벨도 발행된다.
- 마지막 LOT 을 완료한 뒤 저장하면 다음 순번이 생긴다. ⑦ 전에 배포한 W/O 도 같다.
- 두 단말이 같은 W/O 에 동시에 보내면 하나만 저장된다. 서로 다른 W/O 면 번호가 다른 LOT 이 둘 생긴다.
- 같은 멱등 키로 두 번 보내면 LOT 은 하나다.
- 대기 LOT 이나 이어받을 LOT 이 있으면 아무것도 저장하지 않는다.
- PQC 합격 뒤에 만든 LOT 은 정상, 불합격 뒤에 만든 LOT 은 검사 대기다.
- 재공창고가 있는 공장은 새 LOT 의 재공 재고가 맞다.
- 불량만 등록한 실적을 양품으로 정정하면서 LOT 을 만든다.

## ⑤ 마감 사유 「교대 종료」

- `WORK_ORDER_COMPLETION_VARIANCE_REASON` 에 `SHIFT_END`(교대 종료 · Kết thúc ca)를 넣는다. 마이그레이션과 시드 둘 다 넣는다.
- `suggestedVarianceReasonCode` 에 `SHIFT_END` 를 더한다. 미달이고 이 W/O 에 채우다 만 미완료 LOT 이 있으면 `PLAN_CHANGE`·`OTHER` 보다 먼저 고른다.
- 같은 코드 그룹을 쓰는 LOT 미달 사유 목록에도 나온다.

시험: 400/672 에서 `SHIFT_END`, LOT 이 딱 떨어진 미달은 지금 규칙 그대로, 초과는 `OVER_PRODUCTION`.

## ⑥ LOT 추적

- LOT 에 실적을 담은 W/O 를 모두 잇는다. 역추적은 주간·야간 W/O 와 각각의 투입 자재를 내고, 정추적은 야간 자재에서도 그 LOT 에 닿는다.
- 한쪽 W/O 만 최종 마감됐으면 투입 자재가 다 나온 것으로 표시하지 않는다.
- 생산 LOT 의 수량은 담긴 양품으로 보여 준다.
- 400줄을 넘으면 역추적과 정추적으로 나눈다.

시험: 두 W/O 가 채운 LOT 에서 자재 둘 다 나옴, 야간 자재에서 정추적, 한쪽만 최종 마감.

## ⑦ 배포가 LOT 을 만들지 않음

- `POST /production/work-orders/{workOrderId}:release` — 생산 LOT 을 만들지 않는다. 본문은 그대로다.
- flowtrack W/O 는 지금처럼 배포할 때 LOT 하나를 만든다. flowtrack 실적이 W/O 에 LOT 이 하나 있어야 들어온다.
- 재작업 W/O 도 지금처럼 배포할 때 LOT 을 만든다. 재작업 실적 화면은 있는 LOT 에서 고르게 하고 `newLot` 을 보내지 않는다. OQC 불합격에서 난 재작업 W/O 는 원래 LOT 을 쓰므로 만들지 않는다.
- `POST /production/production-results` — 양품이 있는데 `lotAllocations` 도 `newLot` 도 없고 W/O 에 LOT 이 없으면 400 `lotAllocations` REQUIRED. 지금은 LOT 에 담지 않고 받는다.
- `WorkOrder.preIssuedLots` 는 그때까지 만든 LOT 을 센다. 배포 직후에는 0 이다.
- 마감 때 폐번은 실적을 취소해 0 이 된 LOT 과 ⑦ 전에 배포한 W/O 의 대기 LOT 에만 일어난다.

시험
- 배포 뒤 LOT 이 0 개다. 자재 요청·PQC 의뢰는 그대로 생긴다.
- 2,700개를 672 씩 채우면 LOT 다섯 개이고 마지막은 12개로 미달 완료한다. 마감은 정상 판정이다.
- LOT 없이 온 양품을 거절한다. 불량만 있는 실적은 받는다.
- flowtrack 실적과 마감 보고가 지금처럼 된다.
- 실적 없이 작업 시작 취소·W/O 취소·마감이 된다.

## ⑧ LOT 크기를 넘는 실적 거절

- `POST /production/production-results` — 담긴 양품 합이 LOT 크기를 넘으면 400 `lotAllocations` RANGE 「이 수량을 담으면 LOT 크기를 넘습니다. 더 담을 수 있는 수량은 {0}입니다.」(이미 다 찼으면 「이 LOT 은 다 찼습니다. 더 만든 수량은 새 LOT 에 담아 주세요.」) `newLot` 이면 필드는 `goodQty` 다.
- `:correct` — 정정으로 양품이 늘어 LOT 크기를 넘으면 400 `goodQty` RANGE. 이미 넘은 LOT 이라도 줄이는 정정은 받는다.
- 이미 넘겨 저장한 실적과 완료한 LOT 은 그대로 둔다.
- 서버는 오프라인에 모아 둔 실적도 똑같이 거절한다.

시험: 672 까지는 받고 673 은 거절, 이미 넘은 LOT 의 줄이는 정정, 크기를 바꾼 뒤 받음, 동시에 담아 합이 넘으면 하나만, 크기 줄이기와 실적 등록이 겹쳐도 담긴 수량이 크기를 넘지 않음.

## 남은 질문

- 없음. POP 은 거절된 실적의 수량을 입력칸에 남긴다(client#3175). ⑦·⑧은 그 POP 이 모든 단말에 깔린 뒤에 현장에 올린다.
