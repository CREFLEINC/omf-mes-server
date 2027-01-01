# POP 투입 — 봉지를 지정하지 않고 입하 LOT 으로 선입선출 (계약안)

⛔ 2절의 자동 반납(2번)과 자동 이관(4 · 5번)은 사용자 결정 2027-01-01 로 없앴다 — 생산 창고 봉지는 투입 스캔으로 출고만 하고, 다른 W/O 로 나간 봉지는 거절한다. 지금 규칙은 계약 `POST /production/material-consumptions` 를 본다.

상태: 사용자 승인 2026-12-23. 구현 완료(PR ①~④).
근거: 사용자 결정 2026-12-23 「자재LOT 단위로 pop 투입스캔을 막거나 지정하지 말고 입하 LOT 단위로 선입선출되게 해」, 맞바꿔 기록 · 안내만 하는 방식 승인. 자재 창고 봉지는 받지 않는다. 생산 창고 봉지는 PDA 출고가 없어도 받는다.

## 1. 범위

- 대상: 자재 LOT(`MATERIAL`)의 POP 투입 등록과 투입 미리 판정.
- 그대로: 반제품 · 생산 LOT, 추적 시스템 연동 W/O(PL13), 「자재 투입 스캔」을 끈 공정, BOM 품목 검사, LOT 상태 검사, 최종 마감 검사.

## 2. 스캔한 봉지 S 의 처리

W/O 가 가진 봉지 = 출고 · 받은 이관 (지금과 같다). U = 이 W/O 가 가졌지만 투입 · 투입 확인 · 반납 · 폐기 · 퍼지 · 이관이 없는 같은 품목 봉지.

| # | S 의 상태 | 서버가 하는 일 |
|---|---|---|
| 1 | 이 W/O 가 가진 봉지 | 지금과 같다 |
| 2 | 같은 공장 생산 창고 재고 · U 있음 | S 를 이 W/O 로 출고하고 U 를 생산 창고로 반납 |
| 3 | 같은 공장 생산 창고 재고 · U 없음 | S 를 이 W/O 로 추가 출고 |
| 4 | 다른 W/O 가 가졌고 아직 안 씀 · U 있음 | S 를 이 W/O 로, U 를 그 W/O 로 이관 |
| 5 | 다른 W/O 가 가졌고 아직 안 씀 · U 없음 | S 만 이 W/O 로 이관 |
| 6 | 재고가 없고 가진 W/O 도 없음 | 거절 「남은 수량이 없는 자재입니다. 다른 자재를 스캔하세요.」 |
| 7 | 다른 W/O 가 이미 씀. 투입 스캔을 쓰지 않는 공정 · 최종 마감된 W/O 가 가진 봉지 포함 | 거절 「다른 작업지시에서 이미 쓴 자재입니다. 다른 자재를 스캔하세요.」 |
| 8 | 자재 창고 재고 · 이동 중 | 거절 「아직 생산 창고로 옮기지 않은 자재입니다. 자재 창고에 이동 처리를 요청하세요.」 |
| 9 | 다른 출고로 피킹만 해 둔 봉지 | 거절 「다른 출고로 피킹한 자재입니다. 다른 자재를 스캔하세요.」 |

- 새 기록 종류를 만들지 않는다. 2 · 3 은 출고와 반납, 4 · 5 는 이관 기록을 서버가 만든다. 반납 · 마감 · 추적 · 소모 조정이 이미 이 기록을 읽는다.
- S 는 투입 수량과 관계없이 남은 양 전부를 W/O 로 가져온다. 봉지가 통째로 설비 앞에 있기 때문이다.
- U 고르기: 남은 양이 S 와 같은 봉지 먼저, 그다음 늦게 출고된 봉지. S 의 양만큼만 내놓고, U 가 더 크면 나머지는 W/O 에 남는다. S 가 더 크면 U 를 더 고르고, 그래도 모자란 만큼은 추가 출고다.
- 생산 창고 재고와 다른 W/O 몫이 함께 있으면 생산 창고 재고를 먼저 본다.
- 자동 출고(2 · 3)는 안 쓴 봉지 U 가 S 의 양만큼 있으면 맞바꾼다. 출고 요청 · 피킹 · 출고를 새로 만들고 원래 출고 요청은 그대로 둔다.
- U 가 모자라면 아직 덜 나간 원래 출고 요청을 채운다(사용자 결정 2026-12-23). 새 피킹 지시서가 원래 요청의 줄을 가리킨다. 요청의 남은 양을 넘는 만큼만 U 를 되돌린다.
  - 남은 양 = 요청 − 피킹한 양 − 받은 이관 · 이관 예정. PDA 가 이미 집은 봉지는 건드리지 않는다.
  - 요청이 다 채워지면 출고 완료가 되고, 아무것도 집지 않은 지시서는 취소된다. 배포 전 대기 요청도 채우며, 배포할 때 나머지만 지시한다.
  - 덜 나간 요청이 없으면 요청을 새로 만든다.
- 자동 반납은 봉지를 출고했던 위치로 넣는다. 그 위치를 쓸 수 없으면 S 가 있던 위치로 넣는다.
- 사람이 이관해 준 봉지는 U 로 고르지 않는다. 작업 시작이 투입으로 적기 때문이다.
- 투입과 자동 기록은 한 트랜잭션이다. 하나라도 실패하면 투입도 서지 않는다.
- 원장 영업일은 투입 시각의 공장 현지 날짜다(재공 투입과 같다).
- 맞바꾸기만 하면 출고 요청의 「덜 나간 양」은 앞뒤가 같다.
- 4 · 5 의 자동 이관은 같은 라인 조건을 보지 않는다. 사람이 하는 이관의 조건은 그대로다.
- 투입을 취소해도 자동 기록은 되돌리지 않는다. S 는 안 쓴 봉지로 이 W/O 에 남고, 지금의 반납 · 이관으로 처리한다. 자동 이관 하나만 따로 취소할 수 없다(409).
- 자동 출고의 취소는 출고 취소의 기존 조건을 따른다. 자동 반납으로 U 를 내놓은 원래 출고는 지금처럼 반납이 있어 취소할 수 없다.
- W/O 출고와 반납은 ERP 에 따로 보내지 않는다. 소모는 지금처럼 최종 마감 때 보낸다.

## 3. 선입선출 안내

- 입하 묶음: LOT(분할이면 위로 거슬러 올라간 LOT)의 입하 LOT. 순서는 입하일.
- 입하 LOT 이 없는 LOT(재고 직접 등록): 처음 등록한 LOT 의 등록일(공장 현지 날짜)로 묶는다.
- 유효기한 관리 품목(FEFO)은 유효기한이 먼저고 그다음 입하일이다.
- 세는 재고: 이 W/O 가 가진 안 쓴 봉지 + 같은 공장 생산 창고의 정상 · 가용 재고.
- 더 이른 묶음이 남아 있어도 막지 않는다. 안내만 낸다.
- 입하일(유효기한 관리 품목은 유효기한과 입하일)이 같은 묶음끼리는 어느 쪽을 먼저 써도 된다.

## 4. API

### `POST /production/material-consumptions`
요청 · 응답 모양 그대로. 2절의 2~5 를 받는다. 거절은 지금처럼 400 `INVALID` · `lotId`.

### `GET /production/work-orders/{workOrderId}/input-check`
2절과 같은 판정. `InputCheckResult` 에 선택 칸 추가:

```yaml
remainingQty: number     # 투입하면 이 W/O 가 갖게 되는 그 봉지의 양 — 화면이 투입 수량을 채운다
uomCode: string
earlierStock:            # 더 이른 입하 묶음이 남아 있을 때만
  receivedDate: date     # 먼저 쓸 묶음의 입하일(또는 등록일)
  inboundLotNo: string   # 직접 등록이면 없음
  expiryDate: date       # 유효기한 관리 품목만
  remainingQty: number
  uomCode: string
```

### `GET /production/work-orders/{workOrderId}/issued-lots`
응답에 필수 배열 `inboundGroups` 추가. 품목마다 먼저 쓸 순서:

```yaml
inboundGroups:
  - itemId: int64
    receivedDate: date
    inboundLotNo: string   # 직접 등록이면 없음
    expiryDate: date       # 유효기한 관리 품목만
    remainingQty: number
    uomCode: string
    lotCount: integer
```

## 5. 마이그레이션 (선행 커밋)

자동으로 만든 기록을 사람이 만든 것과 구분하고 투입에서 찾아가는 칸. 셋 다 NULL 허용이라 하위 호환이다.

```sql
ALTER TABLE logistics.goods_issue
  ADD COLUMN auto_consumption_id bigint REFERENCES production.material_consumption (material_consumption_id);
ALTER TABLE production.material_return
  ADD COLUMN auto_consumption_id bigint REFERENCES production.material_consumption (material_consumption_id);
ALTER TABLE production.work_order_close_adjustment
  ADD COLUMN auto_consumption_id bigint REFERENCES production.material_consumption (material_consumption_id);
CREATE INDEX ix_goods_issue_auto_consumption ON logistics.goods_issue (auto_consumption_id) WHERE auto_consumption_id IS NOT NULL;
CREATE INDEX ix_material_return_auto_consumption ON production.material_return (auto_consumption_id) WHERE auto_consumption_id IS NOT NULL;
CREATE INDEX ix_wo_close_adjustment_auto_consumption ON production.work_order_close_adjustment (auto_consumption_id) WHERE auto_consumption_id IS NOT NULL;
```

「W/O 가 같은 LOT 을 한 번만 이관」 유일 인덱스는 사람이 한 이관에만 건다. 같은 봉지가 두 W/O 사이를 여러 번 오갈 수 있다.

## 6. 테스트 이름

`test/input-any-bag.e2e-spec.ts`
1. 생산 창고의 다른 봉지를 스캔하면 안 쓴 출고 봉지와 맞바뀌고 창고 총재고가 같다
2. 안 쓴 봉지가 없으면 추가 출고로 기록한다
3. 봉지 크기가 다르면 S 의 양만큼만 맞바꾼다
4. 다른 W/O 의 안 쓴 봉지를 스캔하면 두 W/O 의 봉지가 서로 바뀌고 재고는 움직이지 않는다
5. 다른 W/O 가 이미 투입한 봉지는 거절한다
6. 재고가 없는 봉지 · 자재 창고 봉지 · 피킹해 둔 봉지는 저마다의 문구로 거절한다
7. 맞바꾼 뒤 출고 요청의 덜 나간 양이 그대로다 · 요청을 채우는 경우는 `test/input-fill-open-request.e2e-spec.ts`
8. 두 W/O 가 같은 봉지를 동시에 스캔하면 하나만 받는다
9. 같은 멱등 키로 다시 보내면 한 번만 맞바뀐다
10. 투입을 취소하면 봉지가 안 쓴 채 W/O 에 남고 반납할 수 있다
11. 맞바꾼 W/O 를 최종 마감하면 계보가 실제 스캔한 봉지로 이어진다
12. 추적 시스템 연동 W/O 와 반제품 투입은 전과 같다

`test/input-inbound-fifo.e2e-spec.ts`
1. 더 이른 입하 묶음이 남아 있으면 받으면서 earlierStock 을 낸다
2. 가장 이른 묶음이면 earlierStock 이 없다
3. 분할 봉지는 원래 입하 LOT 의 묶음에 든다
4. 직접 등록 재고는 등록일로 묶고 inboundLotNo 가 없다
5. 유효기한 관리 품목은 유효기한이 이른 묶음이 먼저다

`production-input-check.e2e-spec.ts` 에 추가: 미리 판정과 등록이 2절의 아홉 경우에 같은 답을 낸다.

## 7. PR 나누기 (각 400줄 이하)

| PR | 내용 |
|---|---|
| ① | 마이그레이션(따로 커밋) + 자동 기록 구분 + 자동 출고 · 반납 함수 |
| ② | 계약 + 판정 + 생산 창고 봉지 · 다른 W/O 봉지 받기 |
| ③ | ②의 나머지 e2e |
| ④ | 선입선출 안내(`inboundGroups` · `earlierStock`) |

클라이언트(POP): 「투입 대기 LOT」 자리에 봉지 번호 대신 입하 묶음과 남은 양을 보이고, `earlierStock` 이 있으면 안내를 띄운다.
