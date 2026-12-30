import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { DocumentStateService, TRANSITIONS } from '../../core/document-state';
import { ConsumeMove, InventoryPostingService } from '../../core/inventory-posting';
import { PostingInput } from '../../core/inventory-posting/posting.types';
import { GoodsIssueLineWriteInput, PostIssueInput, postIssue } from './issue-posting';
import { splitIssueLines } from './issue-split';

// 피킹 봉지 줄 검사는 e2e(`logistics-picking-issue` 「피킹 때 나눈 봉지 출고」)가 본다 — 이 가짜 DB 에 피킹 라인·출고 줄 표가 없다.
jest.mock('./issue-pick-bags', () => ({ assertPickBagLines: jest.fn() }));
// 분할 자체는 `issue-split.spec.ts` 와 e2e 가 본다 — 여기서는 받은 조각을 출고 줄로 적는 것만 본다.
jest.mock('./issue-split', () => ({ ...jest.requireActual('./issue-split'), splitIssueLines: jest.fn() }));

const LE = 1n;
const BU = 2n;
const PLANT = 3n;
const WH = 10n;
const LOC = 20n;
const DEST_WH = 11n;
const DEST_LOC = 21n;
const ITEM = 30n;
const LOT = 40n;
const UOM = 5n;
const ISSUE_ID = 700n;
const DAY = '2026-05-04';
const AT = new Date('2026-05-04T02:00:00.000Z');

type Row = Record<string, unknown>;

interface BalanceSeed extends Row {
  legalEntityId: bigint;
  businessUnitId: bigint;
  plantId: bigint;
  warehouseId: bigint;
  locationId: bigint;
  itemId: bigint;
  lotKey: bigint;
  quality_status_code: string;
  inventory_status_code: string;
  ownership_type_code: string;
  owner_partner_id: bigint | null;
  on_hand_qty: Prisma.Decimal;
  available_qty: Prisma.Decimal | null;
}

const balance = (over: Partial<BalanceSeed> = {}): BalanceSeed => ({
  legalEntityId: LE,
  businessUnitId: BU,
  plantId: PLANT,
  warehouseId: WH,
  locationId: LOC,
  itemId: ITEM,
  lotKey: LOT,
  quality_status_code: 'NORMAL',
  inventory_status_code: 'AVAILABLE',
  ownership_type_code: 'OWNED',
  owner_partner_id: null,
  on_hand_qty: new Prisma.Decimal(100),
  available_qty: new Prisma.Decimal(100),
  ...over,
});

const line = (over: Partial<GoodsIssueLineWriteInput> = {}): GoodsIssueLineWriteInput => ({
  goodsIssueLineId: 900n,
  itemId: ITEM,
  lotId: LOT,
  issueQty: new Prisma.Decimal(10),
  uomId: UOM,
  sourceLocationId: LOC,
  ...over,
});

interface Seed {
  balances?: BalanceSeed[];
  /** 원장이 되돌려 주는 라인 수 — 안 주면 요청 라인 수와 같다. */
  ledger?: number;
  absorbed?: boolean;
  /** LOT 40n 부터 차례로 붙는 상태값이다. */
  lotStatuses?: string[];
  heldLots?: bigint[];
  /** 원장 줄을 실은 출고 라인 수 — 안 주면 보낸 줄 전부다. */
  written?: number;
}

function fake(seed: Seed = {}) {
  const raws: { sql: string; values: unknown[] }[] = [];
  /** 문장 순서가 불변식이다 — 잠금 → consume → post(I-8.md R-6). */
  const order: string[] = [];
  const backfilled: Row[] = [];
  const created: Row[] = [];
  const lotWrites: Row[] = [];
  const touched = new Set<string>();
  let requested = 0;

  const models: Row = {
    lot: {
      findMany: async () =>
        (seed.lotStatuses ?? ['NORMAL']).map((status_code, index) => ({
          lot_id: LOT + BigInt(index),
          status_code,
        })),
    },
    lot_hold: { findMany: async ({ where }: { where: { lot_id: { in: bigint[] }; released_at: null } }) => {
      expect(where.released_at).toBeNull();
      order.push('hold-check');
      return where.lot_id.in.filter((lotId) => seed.heldLots?.includes(lotId)).map((lot_id) => ({ lot_id }));
    } },
    warehouse: {
      findUniqueOrThrow: async ({ where }: { where: { warehouse_id: bigint } }) => ({
        business_unit_id: BU,
        plant_id: where.warehouse_id === DEST_WH ? PLANT : PLANT,
        plant: { legal_entity_id: LE },
      }),
    },
    location: {
      findUniqueOrThrow: async () => ({ warehouse_id: DEST_WH }),
    },
    inventory_transaction_line: {
      findMany: async () =>
        Array.from({ length: seed.ledger ?? requested }, (_, index) => ({
          inventory_transaction_line_id: BigInt(5000 + index),
        })),
    },
    goods_issue_line: {
      aggregate: async () => ({ _max: { line_no: 1 } }),
      // 돌려주는 순서를 뒤집는다 — 줄을 자리로 짝지으면 분할 LOT 이 남의 줄을 가리킨다.
      createManyAndReturn: async ({ data }: { data: Row[] }) => {
        created.push(...data.map((row) => ({ data: row })));
        return data.map((row, index) => ({ goods_issue_line_id: 901n + BigInt(index), line_no: row.line_no })).reverse();
      },
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (!strings.join('?').includes('UPDATE logistics.goods_issue_line')) return void lotWrites.push({ sql: strings.join('?'), values });
      // 줄마다 첫 조각을 한 문장으로 싣는다 — 칸마다 배열이라 줄 단위로 펴서 본다.
      const [lineIds, ledgerLineIds, lotIds, qtys] = values as [bigint[], bigint[], bigint[], string[]];
      backfilled.push(...lineIds.map((lineId, index) => ({
        where: { goods_issue_line_id: lineId },
        data: { inventory_transaction_line_id: ledgerLineIds[index], lot_id: lotIds[index], issue_qty: new Prisma.Decimal(qtys[index]) },
      })));
      return seed.written ?? lineIds.length;
    },
    // 적치 지시 정리(12-13 S-2)는 e2e 가 본다 — 남은 잔액을 다시 읽어야 판정된다.
    putaway_task: { findMany: async () => [] },
    picking_line: { findMany: async () => [] },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      raws.push({ sql: strings.join('?'), values });
      if (strings.join('').includes('FROM trace.lot')) {
        order.push('lot-lock');
        return (seed.lotStatuses ?? ['NORMAL']).map((status_code, index) => ({ lot_id: LOT + BigInt(index), item_id: ITEM, status_code }));
      }
      order.push('lock');
      return seed.balances ?? [balance()];
    },
  };
  const tx = new Proxy(models, {
    get: (target: Row, prop: string | symbol) => (touched.add(String(prop)), target[String(prop)]),
  }) as unknown as Prisma.TransactionClient;

  const posted: PostingInput[] = [];
  const consumed: ConsumeMove[][] = [];
  const posting = {
    consume: async (_tx: Prisma.TransactionClient, moves: ConsumeMove[]) => {
      order.push('consume');
      consumed.push(moves);
    },
    post: async (_tx: Prisma.TransactionClient, input: PostingInput) => {
      order.push('post');
      posted.push(input);
      requested = input.lines.length;
      return {
        inventoryTransactionId: 77n,
        businessDate: input.businessDate,
        alreadyPosted: seed.absorbed === true,
      };
    },
  } as unknown as InventoryPostingService;

  return { tx, posting, posted, consumed, order, raws, backfilled, created, lotWrites, touched };
}

const input = (over: Partial<PostIssueInput> = {}): PostIssueInput => ({
  header: {
    goodsIssueId: ISSUE_ID,
    goodsIssueNo: 'GI-20260504-0001',
    issueTypeCode: 'OTHER',
    sourceDocumentTypeCode: 'GOODS_RECEIPT',
    sourceDocumentId: 600n,
    sourceWarehouseId: WH,
    destinationTypeCode: null,
    destinationId: null,
  },
  lines: [line()],
  businessDate: DAY,
  occurredAt: AT,
  ...over,
});

/** 던진 `ContractException` 을 집어 온다 — 상태와 코드를 둘 다 봐야 하기 때문이다. */
const thrown = (run: () => Promise<unknown>): Promise<ContractException> =>
  run().then(
    () => {
      throw new Error('예외가 나지 않았다');
    },
    (error: ContractException) => error,
  );

describe('출고 전기', () => {
  it('전기 — from 은 헤더 창고 + 라인 위치다', async () => {
    const { tx, posting, posted } = fake();

    await postIssue(tx, posting, input(), 1);

    expect(posted[0].lines[0].from).toEqual({
      warehouseId: Number(WH),
      locationId: Number(LOC),
      qualityStatusCode: 'NORMAL',
      inventoryStatusCode: 'AVAILABLE',
    });
    // ⚠ 소유 축도 계약에 없어 잔액 행에서 되읽는다(§3-2).
    expect(posted[0].lines[0].ownershipTypeCode).toBe('OWNED');
    expect(posted[0].lines[0]).not.toHaveProperty('ownerPartnerId');
  });

  it('전기 — to 는 destinationTypeCode 가 LOCATION 일 때만 실린다', async () => {
    const { tx, posting, posted } = fake({
      balances: [balance(), balance({ warehouseId: DEST_WH, locationId: DEST_LOC })],
    });

    await postIssue(
      tx,
      posting,
      input({
        header: {
          goodsIssueId: ISSUE_ID,
          goodsIssueNo: 'GI-20260504-0001',
          issueTypeCode: 'OTHER',
          sourceDocumentTypeCode: 'GOODS_RECEIPT',
          sourceDocumentId: 600n,
          sourceWarehouseId: WH,
          destinationTypeCode: 'LOCATION',
          destinationId: DEST_LOC,
        },
      }),
      1,
    );

    // 도착 두 칸은 `from` 과 같은 값이다 — 상태가 바뀌는 축이 계약에 없다.
    expect(posted[0].lines[0].to).toEqual({
      warehouseId: Number(DEST_WH),
      locationId: Number(DEST_LOC),
      qualityStatusCode: 'NORMAL',
      inventoryStatusCode: 'AVAILABLE',
    });
  });

  it('전기 — PARTNER·DISPOSAL_SITE·비움이면 to 가 없다(출고다)', async () => {
    for (const destinationTypeCode of ['PARTNER', 'DISPOSAL_SITE', null]) {
      const { tx, posting, posted } = fake();

      await postIssue(
        tx,
        posting,
        input({
          header: {
            goodsIssueId: ISSUE_ID,
            goodsIssueNo: 'GI-20260504-0001',
            issueTypeCode: 'OTHER',
            sourceDocumentTypeCode: 'GOODS_RECEIPT',
            sourceDocumentId: 600n,
            sourceWarehouseId: WH,
            destinationTypeCode,
            destinationId: destinationTypeCode === null ? null : 55n,
          },
        }),
        1,
      );

      expect(posted[0].lines[0]).not.toHaveProperty('to');
    }
  });

  it('전기 — 잔액 행이 0건이면 400 NEGATIVE_BALANCE 다(트리거가 500 으로 새지 않는다)', async () => {
    const { tx, posting, posted } = fake({ balances: [] });

    const error = await thrown(() => postIssue(tx, posting, input(), 1));

    expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(error.getResponse()).toMatchObject({
      errors: [{ field: 'lines[0].lotId', code: ERROR_CODE.NEGATIVE_BALANCE }],
    });
    // 원장을 열지 않았다 — 검사가 posting 앞이다.
    expect(posted).toHaveLength(0);
  });

  it('전기 — available_qty 보다 많이 내면 400 NEGATIVE_BALANCE 다(예약이 걸린 재고를 잠식하지 않는다)', async () => {
    // `on_hand` 는 100 인데 예약·피킹이 물려 가용이 9 다 — `on_hand` 만 보면 트리거가 500 을 낸다.
    const { tx, posting } = fake({ balances: [balance({ available_qty: new Prisma.Decimal(9) })] });

    const error = await thrown(() => postIssue(tx, posting, input(), 1));

    expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(error.getResponse()).toMatchObject({
      errors: [{ field: 'lines[0].issueQty', code: ERROR_CODE.NEGATIVE_BALANCE }],
    });
  });

  it('전기 — 잔액 차원이 둘 이상이면 400 INVALID 다(어느 것을 낼지 정하지 않는다)', async () => {
    const { tx, posting } = fake({
      balances: [balance(), balance({ quality_status_code: 'DEFECTIVE' })],
    });

    const error = await thrown(() => postIssue(tx, posting, input(), 1));

    expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(error.getResponse()).toMatchObject({
      errors: [{ field: 'lines[0].lotId', code: ERROR_CODE.INVALID }],
    });
  });

  it('전기 — 재고 이동이 남긴 보유 0 IN_TRANSIT 행은 빼고 AVAILABLE 행에서 낸다(#233)', async () => {
    const { tx, posting, posted } = fake({
      balances: [
        balance({ inventory_status_code: 'IN_TRANSIT', on_hand_qty: new Prisma.Decimal(0), available_qty: new Prisma.Decimal(0) }),
        balance(),
      ],
    });

    await postIssue(tx, posting, input(), 1);

    expect(posted[0].lines[0].from).toMatchObject({ inventoryStatusCode: 'AVAILABLE' });
  });

  it('전기 — 보유 0 행이 둘이면 지금처럼 400 INVALID 다', async () => {
    const empty = { on_hand_qty: new Prisma.Decimal(0), available_qty: new Prisma.Decimal(0) };
    const { tx, posting } = fake({
      balances: [balance(empty), balance({ ...empty, quality_status_code: 'DEFECTIVE' })],
    });

    const error = await thrown(() => postIssue(tx, posting, input(), 1));

    expect(error.getResponse()).toMatchObject({
      errors: [{ field: 'lines[0].lotId', code: ERROR_CODE.INVALID }],
    });
  });

  it('전기 — item.negative_stock_allowed 가 참이어도 막는다', async () => {
    const { tx, posting, touched } = fake({
      balances: [balance({ available_qty: new Prisma.Decimal(1) })],
    });

    const error = await thrown(() => postIssue(tx, posting, input(), 1));

    expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    // 품목 표를 «읽지도» 않는다 — 계약 「보유 수량 이하」에 예외가 없다(§3-3 · §8-1 ⓓ).
    expect(touched.has('item')).toBe(false);
  });

  it('전기 — 수량 비교를 Decimal 로 한다(끝자리에서 판정이 안 갈린다)', async () => {
    // 0.1 + 0.2 를 배정도로 더하면 0.30000000000000004 라 가용 0.3 을 넘겨 잘못 막는다.
    const { tx, posting, posted } = fake({
      balances: [balance({ available_qty: new Prisma.Decimal('0.3') })],
    });

    await postIssue(
      tx,
      posting,
      input({
        lines: [
          line({ goodsIssueLineId: 900n, issueQty: new Prisma.Decimal('0.1') }),
          line({ goodsIssueLineId: 901n, issueQty: new Prisma.Decimal('0.2') }),
        ],
      }),
      1,
    );

    expect(posted).toHaveLength(1);
  });

  it('전기 — 잔액을 inventory_balance_id 오름차순 한 문장으로 잠근다(교착 회피)', async () => {
    const { tx, posting, raws } = fake();

    await postIssue(tx, posting, input({ lines: [line(), line({ goodsIssueLineId: 901n })] }), 1);

    expect(raws).toHaveLength(1);
    expect(raws[0].sql).toContain('ORDER BY inventory_balance_id');
    expect(raws[0].sql).toContain('FOR UPDATE');
  });

  it('전기 — 잔액 잠금은 7칸 행생성자 한 문장이다(교차곱이 아니다)', async () => {
    const { tx, posting, raws } = fake();

    await postIssue(tx, posting, input(), 1);

    const columns = raws[0].sql.replace(/\s+/g, ' ');
    expect(columns).toContain(
      'WHERE (legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id, COALESCE(lot_id, 0)) IN (VALUES',
    );
    // ⛔ `= ANY(…)` 두 줄이면 라인 1 의 위치와 라인 2 의 LOT 이 짝지어진다(I-4.md R-1 ①).
    expect(columns).not.toContain('= ANY');
  });

  it('전기 — to 가 LOCATION 이면 도착 차원도 같은 문장으로 잠근다', async () => {
    const { tx, posting, raws } = fake({
      balances: [balance(), balance({ warehouseId: DEST_WH, locationId: DEST_LOC })],
    });

    await postIssue(
      tx,
      posting,
      input({
        header: {
          goodsIssueId: ISSUE_ID,
          goodsIssueNo: 'GI-20260504-0001',
          issueTypeCode: 'OTHER',
          sourceDocumentTypeCode: 'GOODS_RECEIPT',
          sourceDocumentId: 600n,
          sourceWarehouseId: WH,
          destinationTypeCode: 'LOCATION',
          destinationId: DEST_LOC,
        },
      }),
      1,
    );

    // 문장은 여전히 하나 — 도착 키가 같은 VALUES 목록에 붙는다(라인 1건 × 7칸 × 2 = 14).
    expect(raws).toHaveLength(1);
    const bound = (raws[0].values[0] as Prisma.Sql).values;
    expect(bound).toHaveLength(14);
    expect(bound).toContain(DEST_LOC);
  });

  it('전기 — 같은 위치·LOT 라인이 둘이면 합계로 검사한다', async () => {
    // 6 + 6 = 12 > 10. 라인별로 보면 둘 다 통과하고 둘째 UPDATE 에서 트리거가 500 이다.
    const { tx, posting } = fake({ balances: [balance({ available_qty: new Prisma.Decimal(10) })] });

    const error = await thrown(() =>
      postIssue(
        tx,
        posting,
        input({
          lines: [
            line({ goodsIssueLineId: 900n, issueQty: new Prisma.Decimal(6) }),
            line({ goodsIssueLineId: 901n, issueQty: new Prisma.Decimal(6) }),
          ],
        }),
        1,
      ),
    );

    expect(error.getResponse()).toMatchObject({
      errors: [{ field: 'lines[0].issueQty', code: ERROR_CODE.NEGATIVE_BALANCE }],
    });
  });

  it('전기 — available_qty 가 null 이면 던진다', async () => {
    // 생성 컬럼인데 Prisma 타입이 `Decimal?` 다 — 조용히 0 으로 두면 재고를 지어낸다.
    const { tx, posting } = fake({ balances: [balance({ available_qty: null })] });

    await expect(postIssue(tx, posting, input(), 1)).rejects.toThrow('available_qty');
  });

  it('전기 — 코어가 멱등키로 흡수하면 던져 되돌린다(잔액 없이 되짚기가 돌지 않는다)', async () => {
    const { tx, posting, backfilled } = fake({ absorbed: true });

    await expect(postIssue(tx, posting, input(), 1)).rejects.toThrow('원장이 이미 있다');
    expect(backfilled).toHaveLength(0);
  });

  it('전기 — 줄 여럿의 원장 줄을 한 문장으로 싣는다(줄마다 자기 원장 줄 · LOT 과 수량은 그대로)', async () => {
    const { tx, posting, backfilled } = fake();

    await postIssue(tx, posting, input({ lines: [line(), line({ goodsIssueLineId: 901n, issueQty: new Prisma.Decimal(4) })] }), 1);

    expect(backfilled).toEqual([
      { where: { goods_issue_line_id: 900n }, data: { inventory_transaction_line_id: 5000n, lot_id: LOT, issue_qty: new Prisma.Decimal(10) } },
      { where: { goods_issue_line_id: 901n }, data: { inventory_transaction_line_id: 5001n, lot_id: LOT, issue_qty: new Prisma.Decimal(4) } },
    ]);
  });

  it('전기 — 원장 줄을 못 받은 출고 라인이 있으면 던져 되돌린다', async () => {
    const { tx, posting } = fake({ written: 0 });

    await expect(postIssue(tx, posting, input(), 1)).rejects.toThrow('출고 라인 1개 중 0개만 원장 줄을 받았다');
  });

  it('전기 — 원장 라인 수가 출고 라인과 다르면 던져 되돌린다', async () => {
    const { tx, posting } = fake({ ledger: 0 });

    await expect(postIssue(tx, posting, input(), 1)).rejects.toThrow('원장 라인 수가');
  });

  it('전기 — sourceDocumentTypeCode 는 원장에서 GOODS_ISSUE 다(전표의 원천 유형이 아니다)', async () => {
    const { tx, posting, posted } = fake();

    await postIssue(tx, posting, input(), 1);

    expect(posted[0]).toMatchObject({
      sourceDocumentTypeCode: 'GOODS_ISSUE',
      transactionTypeCode: 'GOODS_ISSUE',
      transactionNo: 'GI-20260504-0001',
      idempotencyKey: 'GOODS_ISSUE:GI-20260504-0001',
      sourceDocumentId: Number(ISSUE_ID),
    });
  });

  it('전기 — businessDate·occurredAt 은 본문 값 그대로다(서버가 다시 잡지 않는다)', async () => {
    const { tx, posting, posted } = fake();

    await postIssue(tx, posting, input(), 1);

    expect(posted[0].businessDate).toBe(DAY);
    expect(posted[0].occurredAt).toBe(AT);
  });

  const picking = (lines = [line()]): PostIssueInput =>
    input({
      header: { ...input().header, issueTypeCode: 'PRODUCTION_ISSUE', sourceDocumentTypeCode: 'PICKING_ORDER' },
      lines,
    });

  it.each([
    ['DEFECTIVE', '불량'],
    ['INSPECTION_PENDING', '검사 대기'],
    ['SCRAPPED', '폐기'],
  ])(
    '전기 — 생산 투입 출고(피킹 지시 출처)는 %s LOT 이면 400 STATE_LOCKED 다(#240)',
    async (status, label) => {
      const { tx, posting, posted } = fake({ lotStatuses: [status] });

      const error = await thrown(() => postIssue(tx, posting, picking(), 1));

      expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(error.getResponse()).toMatchObject({
        errors: [
          {
            field: 'lines[0].lotId',
            code: ERROR_CODE.STATE_LOCKED,
            message: `정상이 아닌 LOT 은 생산 투입 출고할 수 없습니다(현재 상태: ${label}).`,
          },
        ],
      });
      expect(posted).toHaveLength(0);
    },
  );

  it('전기 — 생산 투입 출고는 정상 LOT 이 아닌 라인만 짚는다(#240)', async () => {
    const { tx, posting } = fake({ lotStatuses: ['NORMAL', 'DEFECTIVE'] });
    const lines = [line(), line({ goodsIssueLineId: 901n, lotId: LOT + 1n })];

    const error = await thrown(() => postIssue(tx, posting, picking(lines), 1));

    expect(error.getResponse()).toMatchObject({ errors: [{ field: 'lines[1].lotId' }] });
    expect((error.getResponse() as { errors: unknown[] }).errors).toHaveLength(1);
  });

  it('전기 — 생산 투입 출고도 정상 LOT 은 그대로 전기된다(#240)', async () => {
    const { tx, posting, posted } = fake({ lotStatuses: ['NORMAL'] });

    await postIssue(tx, posting, picking(), 1);

    expect(posted).toHaveLength(1);
  });

  it.each([
    ['공급사 반품', 'SUPPLIER_RETURN', 'GOODS_RECEIPT'],
    ['폐기', 'DISPOSAL', 'DISPOSITION_DECISION'],
  ])('전기 — %s 출고는 불량·검사 대기 LOT 도 막지 않는다(#240)', async (_name, issueTypeCode, sourceDocumentTypeCode) => {
    const { tx, posting, posted, touched } = fake({ lotStatuses: ['DEFECTIVE', 'INSPECTION_PENDING'] });

    await postIssue(
      tx,
      posting,
      input({ header: { ...input().header, issueTypeCode, sourceDocumentTypeCode } }),
      1,
    );

    expect(posted).toHaveLength(1);
    expect(touched.has('lot')).toBe(false);
  });

  it('정상 상태라도 미해제 보류 LOT 은 재고 잠금·피킹 소진·전기 전에 거절한다', async () => {
    const { tx, posting, posted, consumed, order } = fake({ heldLots: [LOT] });
    const error = await thrown(() => postIssue(tx, posting, picking(), 1));
    expect(error.getStatus()).toBe(400);
    expect(error.getResponse()).toMatchObject({ errors: [{ field: 'lines[0].lotId', code: ERROR_CODE.STATE_LOCKED, message: '보류된 LOT 은 생산 투입 출고할 수 없습니다.' }] });
    expect(order).toEqual(['lot-lock', 'hold-check']);
    expect(posted).toEqual([]);
    expect(consumed).toEqual([]);
  });

  it('여러 LOT 은 한 번에 정렬 잠금하고 보류된 라인만 거절한다', async () => {
    const { tx, posting, raws, consumed } = fake({ lotStatuses: ['NORMAL', 'NORMAL'], heldLots: [LOT + 1n] });
    const error = await thrown(() => postIssue(tx, posting, picking([line(), line({ lotId: LOT + 1n })]), 1));
    expect(error.getResponse()).toMatchObject({ errors: [{ field: 'lines[1].lotId', code: ERROR_CODE.STATE_LOCKED }] });
    expect(raws).toHaveLength(1);
    expect(raws[0].sql).toContain('ORDER BY lot_id');
    expect(raws[0].sql).toContain('FOR KEY SHARE');
    expect(consumed).toEqual([]);
  });

  it('상태 — document-post 가 transitions.ts 에 등록돼 있다(미등록이면 던진다)', () => {
    expect(TRANSITIONS['logistics.goods_issue.status_code']['document-post']).toMatchObject({
      from: ['REGISTERED'],
      to: 'POSTED',
      sourceOperation: 'POST /logistics/goods-issues/{goodsIssueId}:post',
    });
  });

  it('상태 — REGISTERED 가 아니면 400 STATE_LOCKED 다(409 가 아니다)', () => {
    const state = new DocumentStateService();

    let caught: ContractException | undefined;
    try {
      state.assertTransition(
        'logistics.goods_issue.status_code',
        'document-post',
        'POSTED',
        HttpStatus.BAD_REQUEST,
      );
    } catch (error) {
      caught = error as ContractException;
    }

    expect(caught?.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(caught?.getResponse()).toMatchObject({
      errors: [{ code: ERROR_CODE.STATE_LOCKED }],
    });
  });

  it('소진 — 헤더가 PICKING_ORDER 면 라인 전건을 consume 한다', async () => {
    const { tx, posting, consumed, order } = fake();

    await postIssue(
      tx,
      posting,
      input({
        header: {
          goodsIssueId: ISSUE_ID,
          goodsIssueNo: 'GI-20260504-0001',
          issueTypeCode: 'PRODUCTION',
          sourceDocumentTypeCode: 'PICKING_ORDER',
          sourceDocumentId: 600n,
          sourceWarehouseId: WH,
          destinationTypeCode: null,
          destinationId: null,
        },
        // ⭐ 축은 «헤더»다 — 되짚기 칸이 빈 라인도 소진 대상이다(I-8.md R-4).
        lines: [line({ pickingLineId: null })],
      }),
      1,
    );

    expect(consumed[0]).toHaveLength(1);
    expect(consumed[0][0]).toMatchObject({
      qty: new Prisma.Decimal(10),
      field: 'lines[0].issueQty',
    });
    expect(consumed[0][0].dimension).toMatchObject({ itemId: ITEM, lotId: LOT, locationId: LOC });
    // 잠금 → consume → post. 반대면 `available_qty` 가 피킹분을 빼고 재어 정상 출고가 400 이다.
    expect(order).toEqual(['lot-lock', 'hold-check', 'lock', 'consume', 'post']);
  });

  it('소진 — 헤더가 다른 유형이면 consume 을 부르지 않는다', async () => {
    const { tx, posting, consumed, order } = fake();

    // 회귀 — 피킹을 안 지난 출고는 `picked_qty` 를 건드릴 것이 없다.
    await postIssue(tx, posting, input({ lines: [line({ pickingLineId: 77n })] }), 1);

    expect(consumed).toEqual([]);
    expect(order).toEqual(['lock', 'post']);
  });
});

describe('출고 전기 — 집은 잔액 행마다 나눔(splitPickedRows)', () => {
  const pickingHeader = {
    goodsIssueId: ISSUE_ID,
    goodsIssueNo: 'GI-20260504-0001',
    issueTypeCode: 'PRODUCTION',
    sourceDocumentTypeCode: 'PICKING_ORDER',
    sourceDocumentId: 600n,
    sourceWarehouseId: WH,
    destinationTypeCode: null,
    destinationId: null,
  };
  const d = (n: number) => new Prisma.Decimal(n);
  const twoPicked = () => [
    balance({ on_hand_qty: d(6), available_qty: d(0), picked_qty: d(6) }),
    balance({ quality_status_code: 'INSPECTION_PENDING', on_hand_qty: d(4), available_qty: d(0), picked_qty: d(4) }),
  ];
  const pickedLine = line({ issueQty: d(10), pickingLineId: 77n });

  it('피킹 지시서 출처 · 집은 합 = 줄 양이면 행마다 소진·원장·출고 줄을 하나씩 만든다(각 행의 품질 그대로)', async () => {
    const { tx, posting, consumed, posted, backfilled, created, lotWrites } = fake({ balances: twoPicked() });

    await postIssue(tx, posting, input({ header: pickingHeader, lines: [pickedLine], splitPickedRows: true }), 1);

    expect(consumed[0].map((move) => [move.dimension.qualityStatusCode, move.qty.toNumber()])).toEqual([['NORMAL', 6], ['INSPECTION_PENDING', 4]]);
    expect(posted[0].lines.map((l) => [l.from?.qualityStatusCode, l.qty, l.lotId])).toEqual([['NORMAL', 6, Number(LOT)], ['INSPECTION_PENDING', 4, Number(LOT)]]);
    // 첫 조각은 원래 줄을 그 행의 양으로 고치고, 둘째 조각은 같은 피킹 줄·LOT·위치의 줄을 덧붙인다.
    expect(backfilled[0]).toMatchObject({ data: { inventory_transaction_line_id: 5000n, lot_id: LOT, issue_qty: d(6) } });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ data: { picking_line_id: 77n, lot_id: LOT, issue_qty: d(4), source_location_id: LOC, inventory_transaction_line_id: 5001n } });
    // 원래 LOT 조각이라 분할 LOT 원천을 옮기지 않는다.
    expect(lotWrites).toEqual([]);
  });

  it('분할 조각 셋 — 첫 조각은 원래 줄에, 나머지는 한 번에 덧붙이고, 덧붙인 분할 LOT 은 저마다 자기 줄을 가리킨다', async () => {
    const { tx, posting, backfilled, created, lotWrites } = fake({ balances: [balance({ on_hand_qty: d(100), available_qty: d(100) })] });
    jest.mocked(splitIssueLines).mockResolvedValueOnce(new Map([[0, [{ lotId: 91n, qty: d(30) }, { lotId: 92n, qty: d(30) }, { lotId: 93n, qty: d(10) }]]]));

    await postIssue(tx, posting, input({ header: pickingHeader, lines: [line({ issueQty: d(70), pickingLineId: 77n })], splitPartial: true }), 1);

    expect(backfilled[0]).toMatchObject({ data: { inventory_transaction_line_id: 5000n, lot_id: 91n, issue_qty: d(30) } });
    // 줄 번호는 지금 있는 마지막 번호(1) 다음부터 조각 순서대로다.
    expect(created.map((row) => row.data)).toMatchObject([
      { line_no: 2, lot_id: 92n, issue_qty: d(30), picking_line_id: 77n, inventory_transaction_line_id: 5001n },
      { line_no: 3, lot_id: 93n, issue_qty: d(10), picking_line_id: 77n, inventory_transaction_line_id: 5002n },
    ]);
    // LOT 과 계보를 한 문장씩 — 첫 조각(91)은 분할 때 받은 원래 줄 그대로라 옮기지 않는다.
    expect(lotWrites.map((write) => write.values)).toEqual([[[92n, 93n], [901n, 902n]], [[92n, 93n], [901n, 902n]]]);
    expect(String(lotWrites[0].sql)).toContain('UPDATE trace.lot AS l');
    expect(String(lotWrites[1].sql)).toContain('UPDATE trace.lot_relation AS r');
  });

  it('집은 양이 없는 행(같은 위치의 IN_TRANSIT 등)은 그대로 두고 집은 행에서만 낸다', async () => {
    const { tx, posting, consumed, posted, created } = fake({
      balances: [
        balance({ on_hand_qty: d(10), available_qty: d(0), picked_qty: d(10) }),
        balance({ inventory_status_code: 'IN_TRANSIT', on_hand_qty: d(5), available_qty: d(5), picked_qty: d(0) }),
      ],
    });

    await postIssue(tx, posting, input({ header: pickingHeader, lines: [pickedLine], splitPickedRows: true }), 1);

    expect(consumed[0]).toHaveLength(1);
    expect(posted[0].lines.map((l) => [l.from?.inventoryStatusCode, l.qty])).toEqual([['AVAILABLE', 10]]);
    expect(created).toEqual([]);
  });

  it('집은 합이 줄 양과 다르면 지금처럼 400 INVALID 다', async () => {
    const { tx, posting, posted } = fake({ balances: twoPicked() });

    const error = await thrown(() =>
      postIssue(tx, posting, input({ header: pickingHeader, lines: [line({ issueQty: d(9) })], splitPickedRows: true }), 1),
    );

    expect(error.getResponse()).toMatchObject({ errors: [{ field: 'lines[0].lotId', code: ERROR_CODE.INVALID }] });
    expect(posted).toEqual([]);
  });

  it('옵션이 꺼져 있으면 집은 합이 맞아도 지금처럼 400 INVALID 다', async () => {
    const { tx, posting } = fake({ balances: twoPicked() });

    const error = await thrown(() => postIssue(tx, posting, input({ header: pickingHeader, lines: [pickedLine] }), 1));

    expect(error.getResponse()).toMatchObject({ errors: [{ field: 'lines[0].lotId', code: ERROR_CODE.INVALID }] });
  });

  it('피킹 지시서 출처가 아니면(출하 등) 옵션이 켜져 있어도 400 INVALID 다', async () => {
    const { tx, posting } = fake({ balances: twoPicked() });

    const error = await thrown(() =>
      postIssue(tx, posting, input({ header: { ...pickingHeader, sourceDocumentTypeCode: 'SHIPMENT' }, lines: [pickedLine], splitPickedRows: true }), 1),
    );

    expect(error.getResponse()).toMatchObject({ errors: [{ field: 'lines[0].lotId', code: ERROR_CODE.INVALID }] });
  });

  it('splitWholeRows — 가용 전부를 내면 행마다 나눠 내고, 일부만 · 가진 것보다 많이 · 켜지 않았으면 400 INVALID 다', async () => {
    const rows = [balance({ on_hand_qty: d(6), available_qty: d(6) }), balance({ quality_status_code: 'INSPECTION_PENDING', on_hand_qty: d(4), available_qty: d(4) })];
    const header = { ...pickingHeader, issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION' };
    const { tx, posting, consumed, posted, backfilled, created } = fake({ balances: rows });

    await postIssue(tx, posting, input({ header, lines: [line({ issueQty: d(10) })], splitWholeRows: true }), 1);
    expect(consumed).toEqual([]);
    expect(posted[0].lines.map((l) => [l.from?.qualityStatusCode, l.qty])).toEqual([['NORMAL', 6], ['INSPECTION_PENDING', 4]]);
    expect(backfilled[0]).toMatchObject({ data: { inventory_transaction_line_id: 5000n, issue_qty: d(6) } });
    expect(created[0]).toMatchObject({ data: { picking_line_id: null, lot_id: LOT, issue_qty: d(4), inventory_transaction_line_id: 5001n } });

    for (const over of [6, 11].map((qty) => ({ lines: [line({ issueQty: d(qty) })], splitWholeRows: true })).concat({ lines: [line({ issueQty: d(10) })], splitWholeRows: false })) {
      const denied = await thrown(() => postIssue(tx, posting, input({ header, ...over }), 1));
      expect(denied.getResponse()).toMatchObject({ errors: [{ field: 'lines[0].lotId', code: ERROR_CODE.INVALID }] });
    }
  });

  it('같은 키를 두 줄이 쓰면 조각을 붙일 줄을 정할 수 없어 400 INVALID 다', async () => {
    const { tx, posting } = fake({ balances: twoPicked() });
    const half = line({ issueQty: d(5), pickingLineId: 77n });

    const error = await thrown(() =>
      postIssue(tx, posting, input({ header: pickingHeader, lines: [half, { ...half, goodsIssueLineId: 902n }], splitPickedRows: true }), 1),
    );

    expect(error.getResponse()).toMatchObject({ errors: [{ field: 'lines[0].lotId', code: ERROR_CODE.INVALID }] });
  });
});
