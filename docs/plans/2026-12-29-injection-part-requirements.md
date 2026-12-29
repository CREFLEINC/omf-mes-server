# 사출 필요량 표와 사출기 나눠 맡기기 — 계약안 (2026-12-29)

상태: 승인(2026-12-29). DB 변경 없음.

조립 계획마다 사내에서 만드는 부품(사출품)이 얼마나, 언제까지 필요한지와 부품이 끊기지 않는 가장 이른 조립 시작 시각을 낸다. 순서는 계획 담당자가 정한다. 서버는 계획을 바꾸지 않는다.

## 정한 규칙 (사용자 결정 2026-12-29)

- 사출품은 LOT 단위로 조립에 넘어간다. 조립은 첫 LOT 이 나온 뒤에 시작한다.
- 조립라인은 하루에도 여러 모델을 번갈아 만든다. 부품을 기다리는 동안 부품이 준비된 다른 모델을 만든다.
- 조립의 모델 교체 시간은 0분으로 둔다. 계획의 `setupMinutes` 로 바꿀 수 있다.

## 확인한 기준정보 (현장 DB, 2026-12-29)

| 항목 | 값 |
|---|---|
| 조립 품목이 쓰는 사내 생산 부품 | 281개 |
| 부품 아래에 다시 사내 생산 부품이 있는 경우 | 0건 (로컬 DB) |
| 둘 이상의 품목이 함께 쓰는 부품 | 77개 |
| 조립보다 느리게 나오는 부품(표준 C/T · 캐비티 반영, 라인 한 대) | 281쌍 중 199쌍, 가운데 값 2.1배 |
| LOT 크기(`defaultProductionLotSize`)가 있는 부품 | 281개 중 2개 |

## API

`GET /planning/part-requirements`

- 질의: `plantId`(필수), `plannedLineId`(조립 라인, 생략하면 전부), `planDateFrom`, `planDateTo`(31일 이하)
- 권한·거절: `GET /planning/line-schedules` 와 같다. 화면 W-02-02.
- 대상: BOM 의 바로 아래 구성품 가운데 같은 공장의 확정 기본 Routing 이 있는 품목이 하나라도 있는 살아 있는 계획. 끝난 계획과 `isStale` 계획은 뺀다.

응답 `{ calculatedAt, items }`. `items` 는 조립 계획마다 하나이고 라인, 만드는 차례 순이다.

| 칸 | 뜻 |
|---|---|
| `productionPlanId` `planNo` `productionLineId` `itemId` `remainingQty` `expectedStartAt` `expectedEndAt` | `line-schedules` 와 같은 값 |
| `statusCode` | `READY` 끊기지 않음 · `LATE` 부품이 늦음 · `SHORT` 만들 계획이 모자람 · `UNKNOWN` 계산할 수 없음 |
| `earliestStartAt` | 부품이 끊기지 않는 가장 이른 조립 시작. `SHORT`·`UNKNOWN` 이면 null |
| `waitMinutes` | `earliestStartAt` 이 `expectedStartAt` 보다 늦은 시간(분). 아니면 0 |
| `swapPlanIds` | 같은 라인에서 뒤에 있고 아직 시작하지 않았으며, 이 계획의 `expectedStartAt` 에 바로 시작해도 부품이 끊기지 않는 계획 |
| `parts[]` | 부품마다 한 줄 |

`parts[]`

| 칸 | 뜻 |
|---|---|
| `itemId` `itemCode` `itemName` `uomCode` `lotSize` | 부품 |
| `requiredQty` | 남은 조립 수량에 필요한 양 |
| `stockQty` | 이 계획 몫으로 잡힌 재고(이미 이 W/O 에 투입하고 안 쓴 양 포함) |
| `shortageQty` | 재고와 사출 계획으로도 모자라는 양 |
| `neededAt` | 재고가 떨어져 새 부품이 필요한 시각. 재고로 충분하면 null |
| `earliestStartAt` | 이 부품만 볼 때 가장 이른 조립 시작 |
| `latestStarts[]` | 모자라는 양을 사출라인 n대에서 동시에 만들 때 늦어도 준비를 시작할 시각 `{ lineCount, startAt }`. 1대부터 싣고, 한 대를 더해도 늦춰지지 않으면 멈춘다(최대 5대). 모자라지 않으면 빈 배열 |
| `unknownReasonCode` | `LOT_SIZE_MISSING` · `CYCLE_TIME_MISSING` · `SCHEDULE_UNKNOWN` · null |
| `supplies[]` | 이 계획 몫을 만드는 사출 계획: `productionPlanId` `planNo` `productionLineId` `qty` `firstLotAt` `expectedEndAt` `latestStartAt`(조립을 안 끊으려면 늦어도 생산을 시작할 시각. 이미 시작했으면 null) |

## 계산

1. 조립과 사출 계획의 예상 시각은 `line-schedules` 와 같은 함수로 낸다. 물은 기간 밖의 계획도 부품을 쓰고 만드는 것으로 센다.
2. 부품은 예상 시작이 빠른 조립 계획부터 나눠 갖는다. 재고를 먼저 쓰고, 다음은 먼저 나오는 LOT 이다.
3. 재고는 자재창고·생산창고·재공창고의 쓸 수 있는 잔액이다(`boms:material-availability` 와 같은 조건). 완제품 창고의 재고, 보류·불량·검사 대기 LOT 은 세지 않는다.
4. 사출 계획의 남은 수량은 LOT 크기마다 나온다. 마지막 LOT 은 나머지 수량이다. 사출라인의 준비 시간·휴식·휴일·예상 중단 비율이 들어간다.
5. 조립은 예상 시작부터 끝까지 고르게 부품을 쓴다. LOT 마다 「나오는 시각 ≤ 쓰기 시작하는 시각」이 되는 가장 이른 시작을 구하고, 그중 가장 늦은 시각이 `earliestStartAt` 이다. 부품이 여럿이면 가장 늦은 부품을 따른다.
6. 같은 부품을 여러 사출라인에서 만들면 라인마다 자기 예상 시각으로 LOT 이 나오고, 나오는 시각 순으로 합친다.
7. `parts[].latestStarts` 는 공장의 사출 교대, 라인마다 금형 교체와 퍼징 전부, 중단 0% 로 센다.
8. LOT 크기는 배포한 W/O 의 값, 품목의 기본값, 그 품목을 마지막으로 배포한 W/O 의 값 순으로 찾는다. 셋 다 없으면 시각을 내지 않고 `LOT_SIZE_MISSING` 으로 알린다. 수량(`requiredQty`·`stockQty`·`shortageQty`)은 낸다.
9. 이미 시작한 조립은 남은 수량을 잇는 시각부터 센다. `waitMinutes` 도 그때부터다. 그 W/O 로 이미 나간 부품에서 실적(불량 포함)으로 쓴 양을 빼고 재고로 센다.
10. 사출 계획은 물은 기간 뒤 7일까지 본다. `isStale` 인 사출 계획은 부품을 만드는 것으로 세지 않는다.

계산 예: A 1,000개, 부품 LOT 200개, 조립 시간당 100개, 사출기 한 대가 시간당 50개, 0시부터 사출.

| 경우 | 가장 이른 조립 시작 |
|---|---|
| 사출기 2대 | 4시 |
| 사출기 1대 | 12시 |
| 사출기 1대, 재고 400개 | 4시 |

조립이 12시에 시작하고 1,000개가 모두 모자랄 때 늦어도 사출 생산을 시작할 시각: 1대 0시, 2대 8시, 3대 8시(첫 LOT 에 4시간이 걸려 더 늦출 수 없다).

순서를 바꾼 결과는 `POST /planning/production-plans:reorder` 로 저장한 뒤 다시 읽어 본다.

## 사출기 나눠 맡기기 (PR ④~⑤)

필요량 표에서 모자란 부품을 고르고 쓸 사출라인을 고르면, LOT 을 나눠 맡긴 결과와 조립이 끊기는지를 낸다. 저장하지 않는다. 저장은 화면이 응답의 `drafts` 를 `POST /planning/production-plans` 로 한 건씩 보낸다(자동 분배와 같은 방식). 작성중 계획이라 확정 전에는 고치거나 지울 수 있다.

`POST /planning/part-requirements:distribute`

- 본문 `{ productionPlanId, itemId, lineIds? }`: 조립 계획, 부품, 쓸 사출라인. `lineIds` 를 비우면 서버가 고른다.
- 권한·범위: 필요량 표와 같다.
- 나누는 양은 그 조립 계획의 `shortageQty` 다.

| 응답 칸 | 뜻 |
|---|---|
| `shortageQty` `lotSize` | 나눌 양과 LOT 크기 |
| `lines[]` | 그 부품을 만들 수 있는 사출라인 모두: `productionLineId` `freeAt`(준비를 시작할 수 있는 때) `selected` `qty` `setupStartAt` `startAt` `endAt` `lots[]{ qty, readyAt }`. 맡지 않은 라인은 `qty` 0, 시각 null |
| `unneededLineIds` | 고른 라인 가운데 하나를 빼도 조립이 끝나는 시각이 같은 라인 |
| `unplacedQty` | 가동 시간을 아는 31일 안에 넣을 자리가 없어 맡기지 못한 양 |
| `assembly` | `expectedEndAt` `waitMinutes` `waits[]{ from, to }`: 부품을 기다리는 구간 |
| `orders[]` | 그 부품의 ERP W/O 와 이번에 쓸 양: `productionOrderId` `productionOrderNo` `qty` |
| `orderShortageQty` | ERP W/O 의 남은 수량으로도 모자라는 양. 0 보다 크면 생산 오더를 먼저 등록해야 한다 |
| `drafts[]` | `ProductionPlanCreate` 그대로의 본문 |

규칙
1. 만들 수 있는 라인: 품목-생산라인 연결이 있으면 그 라인, 없으면 품목-설비 연결의 설비가 있는 라인, 그것도 없으면 부품 Routing 공정의 설비가 있는 라인. 사용 중인 맨 아래 라인만.
2. 라인은 지금부터 첫 빈 시간에 넣는다. 준비 시간과 LOT 하나가 들어가야 빈 시간이다. 다음 계획을 밀지 않는다. 이 부품이 끼어 다음 계획의 준비가 길어지면 그만큼 더 비운다. 다 들어가지 않으면 나머지는 다음 빈 시간에서 다시 준비해 만든다.
3. LOT 은 가장 먼저 끝낼 수 있는 라인에 하나씩 맡긴다. 준비 시간은 라인마다 앞 계획의 품목과 금형으로 정한다.
4. `lineIds` 를 비우면 조립이 가장 일찍 끝나는 조합 가운데 라인 수가 가장 적은 것을 고른다. 한 대씩 더해 보고 끝나는 시각이 당겨지지 않으면 멈춘다.
5. 초안은 라인·교대마다 하나다. LOT 은 만들기 시작한 교대에 들어가고, 준비부터 하는 LOT 은 준비를 시작한 교대에 들어간다. ERP W/O 가 둘로 갈리면 초안도 갈린다.
6. ERP W/O 는 먼저 받은 것부터 남은 수량만큼 쓴다. `orderShortageQty` 만큼은 초안에 넣지 않는다.
7. 조립의 다른 부품은 이미 계획된 LOT 만 본다. 모자라거나 나오는 때를 모르는 것은 제때 온다고 본다.

거절
| 거절 | 응답 |
|---|---|
| 없는 계획 · 범위 밖 공장 · 끝난 계획 | 400 `productionPlanId` INVALID |
| 그 조립의 사내 생산 부품이 아님 | 400 `itemId` INVALID |
| 만들 수 없는 라인 | 400 `lineIds` INVALID |
| LOT 크기나 표준 C/T 가 없음 | 400 `itemId` STATE_LOCKED 「LOT 크기가 없습니다.」 / 「표준 C/T 가 없습니다.」 |

모자란 것이 없으면 `shortageQty` 0, `drafts` 빈 배열이다.

시험
- 1호기만, 1·3호기, 1·3·4호기를 골랐을 때 조립이 4시간, 0시간, 0시간 기다리고 셋째에서 빼도 되는 라인이 나온다.
- 라인을 비우면 두 대를 고른다.
- 앞 계획이 도는 라인은 그 끝 뒤부터, 두 계획 사이의 빈 시간에는 들어가는 만큼만 맡긴다.
- 야간으로 넘어가는 LOT 은 시작한 교대의 초안에 들어간다.
- 응답의 `drafts` 를 그대로 `POST /planning/production-plans` 에 보내면 저장되고, 다시 읽은 필요량 표에서 모자란 양이 0 이 된다.
- ERP W/O 의 남은 수량이 모자라면 `orderShortageQty` 가 나오고 초안의 합이 남은 수량을 넘지 않는다.

## 넣지 않는 것

- 아직 계획하지 않은 ERP W/O 의 필요량
- 다른 공장에서 만드는 부품

## PR

| PR | 내용 |
|---|---|
| ① | 부품 나누기와 시각 계산(순수 함수) · 단위 시험 |
| ② | 계획·BOM·재고·LOT 크기 읽기 |
| ③ | 계약 · 컨트롤러 · e2e |
| ④ | 라인의 빈 시간에 LOT 나눠 맡기기(순수 함수) · 단위 시험 |
| ⑤ | 나눠 맡기기 계약 · 읽기 · 컨트롤러 · e2e |

③ 뒤에 관리웹에 필요량 표를, ⑤ 뒤에 나눠 맡기기 화면을 요청한다.

## 시험

단위
- 사출기 1대·2대·재고 400개에서 위 표의 시각이 나온다.
- 휴식과 교대 사이가 끼면 그만큼 건너뛴 시각이 나온다.
- 부품이 둘이면 늦은 부품을 따른다.
- 같은 부품을 쓰는 조립 계획 둘은 먼저 시작하는 쪽이 재고를 갖는다.
- 모자라는 양이 있으면 `SHORT` 이고 대수별 늦어도 시작할 시각이 위 예에서 준비 시간만큼 앞선다. 2대에서 멈춘다.
- 라인 두 대가 서로 다른 때 시작해도 LOT 이 나오는 순서로 합쳐 센다.

e2e
- B 와 C 는 재고가 있고 A 는 사출 중일 때 A 가 `LATE`, `swapPlanIds` 에 B 와 C 가 나온다. 순서를 B, C, A 로 바꾸면 모두 `READY` 다.
- 사출 실적을 넣으면 재고가 늘고 남은 사출 수량이 줄어 같은 부품을 두 번 세지 않는다.
- 조립에 이미 투입한 부품을 다시 필요하다고 하지 않는다.
- 보류한 LOT 은 재고에서 빠진다.
- LOT 크기가 없으면 `LOT_SIZE_MISSING` 이고 수량은 나온다.
- 사출 계획만 있는 라인과 다른 공장의 계획은 나오지 않는다.
