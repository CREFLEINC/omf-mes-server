import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { translateMessage } from '../../common/errors/message-locale';
import { HttpStatus } from '@nestjs/common';
import { InventoryPostingService } from '../../core/inventory-posting';
import { PostingInput } from '../../core/inventory-posting/posting.types';
import { ShipmentCreateWrite, ShipmentWrite, postShipment } from './shipment-posting';

/** ⭐ 표마다 값을 벌린다 — 다 같으면 칸을 뒤바꿔도 초록이다(README §6-3 ⑴). */
const SHIPMENT_ID = 90001n;
const ISSUE_ID = 70002n;
const REQUEST_ID = 401;
const REQUEST_LINE_ID = 402;
const WAREHOUSE_ID = 21;
const LOCATION_ID = 34;
const LOT_A = 501;
const LOT_B = 502;
const ITEM_A = 601n;
const ITEM_B = 602n;
const UOM_ID = 13;
const USER_ID = 9;
const SHIPMENT_NO = 'SH-20260910-0001';
const ISSUE_NO = 'GI-20260910-0001';
const RECEIPT_NO = 'GR-20260910-0001';
const DAY = '2026-09-10';
/** ⭐ 영업일과 «다른 날»의 시각이다 — 두 축을 섞으면 RED. */
const AT = '2026-09-12T02:00:00.000Z';

type Row = Record<string, unknown>;

type SqlFragment = { strings: readonly string[]; values: unknown[] };
const isFragment = (value: unknown): value is SqlFragment =>
  typeof value === 'object' && value !== null && Array.isArray((value as SqlFragment).values);

/**
 * ⭐ 중첩된 `Prisma.sql` 조각까지 펴서 «값»을 본다. `lockBalances` 는 키 전건을
 * `Prisma.join(...)` 한 «한 조각»으로 넘기므로, 안 펴면 bigint 가 하나도 안 보이고 가짜가
 * 0행을 내어 판정이 통째로 뭉개진다(첫 작성에서 실제로 그랬다).
 */
function flatValues(values: unknown[]): unknown[] {
  return values.flatMap((value) => (isFragment(value) ? flatValues(value.values) : [value]));
}

interface Recorded {
  order: string[];
  issue: Row[];
  issueLines: Row[];
  shipment: Row[];
  shipmentLines: Row[];
  allocations: Row[];
  receipt: Row[];
  receiptLines: Row[];
  posted: PostingInput[];
  consumed: unknown[];
}

interface Seed {
  /** LOT 별 잔액 행 수 — 0행·2행+ 판정을 흔든다. */
  balanceRows?: Record<number, number>;
  /** 재고 이동이 남긴 보유 0 `IN_TRANSIT` 행을 LOT 마다 하나 더 세운다(#233). */
  emptyTransitRow?: boolean;
  lotStatus?: Record<number, string>;
  missingLot?: number;
  /** LOT 별 그 창고의 피킹분 — 없으면 넉넉하다. */
  picked?: Record<number, number>;
  /** LOT 별 «다른» 창고의 피킹분 — 창고 조건 없이 읽으면 이 값이 섞인다. */
  pickedElsewhere?: Record<number, number>;
  /** 출고 코어가 소진에서 던질 400 — 경로를 출하 본문으로 옮기는지 본다. */
  consumeError?: ContractException;
}

function fake(seed: Seed = {}): {
  tx: Prisma.TransactionClient;
  posting: InventoryPostingService;
  recorded: Recorded;
} {
  const recorded: Recorded = {
    order: [], issue: [], issueLines: [], shipment: [], shipmentLines: [],
    allocations: [], receipt: [], receiptLines: [], posted: [], consumed: [],
  };
  let issueLineSeq = 0n;
  let shipmentLineSeq = 0n;
  let receiptLineSeq = 0n;
  /**
   * ⭐ 원장 되짚기 조회가 «방금 전기한» 라인 수만큼 돌려줘야 한다. 긴급 직행은 전기가 둘(입고 ·
   * 출고)이라 출고 라인 수로 고정하면 입고 쪽 되짚기가 「라인 수가 다르다」로 던진다.
   */
  let lastPostedLines = 0;

  const tx = {
    lot: {
      findMany: ({ where }: { where: { lot_id: { in: bigint[] } } }) =>
        Promise.resolve(
          where.lot_id.in
            .filter((id) => Number(id) !== seed.missingLot)
            .map((id) => ({
              lot_id: id,
              lot_no: `LOT-${String(id)}`,
              item_id: Number(id) === LOT_A ? ITEM_A : ITEM_B,
              status_code: seed.lotStatus?.[Number(id)] ?? 'NORMAL',
            })),
        ),
    },
    inventory_balance: {
      findMany: ({ where }: { where: { warehouse_id?: bigint; lot_id: { in: bigint[] } } }) => {
        const rows = where.lot_id.in.flatMap((id) => [
          { warehouse_id: BigInt(WAREHOUSE_ID), lot_id: id, picked_qty: new Prisma.Decimal(seed.picked?.[Number(id)] ?? 1000) },
          ...(seed.pickedElsewhere?.[Number(id)] === undefined ? [] : [
            { warehouse_id: BigInt(WAREHOUSE_ID + 1), lot_id: id, picked_qty: new Prisma.Decimal(seed.pickedElsewhere[Number(id)]) },
          ]),
        ]);
        return Promise.resolve(rows
          .filter((row) => where.warehouse_id === undefined || row.warehouse_id === where.warehouse_id)
          .map(({ lot_id, picked_qty }) => ({ lot_id, picked_qty })));
      },
    },
    warehouse: {
      findUniqueOrThrow: () =>
        Promise.resolve({ business_unit_id: 2n, plant_id: 3n, plant: { legal_entity_id: 1n } }),
      // 긴급 직행의 입고 — 재공창고가 아니고 재공 W/O 의 LOT 도 아니다(아래 `work_order`).
      findUnique: () => Promise.resolve({ warehouse_type_code: 'PRODUCT' }),
    },
    work_order: { findMany: () => Promise.resolve([]) },
    goods_issue: {
      create: ({ data }: { data: Row }) => {
        recorded.order.push('goods_issue.create');
        recorded.issue.push(data);
        return Promise.resolve({ goods_issue_id: ISSUE_ID });
      },
    },
    goods_issue_line: {
      create: ({ data }: { data: Row }) => {
        recorded.order.push('goods_issue_line.create');
        recorded.issueLines.push(data);
        issueLineSeq += 1n;
        return Promise.resolve({ goods_issue_line_id: 800000n + issueLineSeq });
      },
    },
    // 출고 라인에 원장 줄을 싣는 한 문장 — 실은 줄 수를 돌려준다.
    $executeRaw: (_sql: TemplateStringsArray, lineIds: bigint[]) => {
      recorded.order.push('goods_issue_line.update');
      return Promise.resolve(lineIds.length);
    },
    goods_receipt: {
      create: ({ data }: { data: Row }) => {
        recorded.order.push('goods_receipt.create');
        recorded.receipt.push(data);
        return Promise.resolve({ goods_receipt_id: 50001n, warehouse_id: BigInt(WAREHOUSE_ID) });
      },
    },
    goods_receipt_line: {
      create: ({ data }: { data: Row }) => {
        recorded.order.push('goods_receipt_line.create');
        recorded.receiptLines.push(data);
        receiptLineSeq += 1n;
        return Promise.resolve({ goods_receipt_line_id: 600000n + receiptLineSeq });
      },
      update: () => Promise.resolve({}),
    },
    shipment: {
      create: ({ data }: { data: Row }) => {
        recorded.order.push('shipment.create');
        recorded.shipment.push(data);
        return Promise.resolve({ shipment_id: SHIPMENT_ID });
      },
    },
    shipment_line: {
      create: ({ data }: { data: Row }) => {
        recorded.order.push('shipment_line.create');
        recorded.shipmentLines.push(data);
        shipmentLineSeq += 1n;
        return Promise.resolve({ shipment_line_id: 900000n + shipmentLineSeq });
      },
    },
    shipment_lot_allocation: {
      create: ({ data }: { data: Row }) => {
        recorded.order.push('shipment_lot_allocation.create');
        recorded.allocations.push(data);
        return Promise.resolve({});
      },
    },
    putaway_task: { findMany: () => Promise.resolve([]) },
    picking_line: { findMany: () => Promise.resolve([]) },
    inventory_transaction_line: {
      findMany: () =>
        Promise.resolve(
          Array.from({ length: lastPostedLines }, (_, index) => ({
            inventory_transaction_line_id: 1000n + BigInt(index),
          })),
        ),
    },
    /**
     * 잔액 잠금 — `lockBalancesByItemLot`(LOT 하나)과 `postIssue` 의 `lockBalances`(키 전건)가
     * 둘 다 이걸 탄다. ⭐ 뒤엣것은 «키마다» 한 행을 내야 한다 — 하나만 내면 둘째 LOT 이 0행이
     * 되어 판정이 뭉개진다.
     */
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      // 생산 LOT 의 입고 상한(`produced-qty-limit.ts`)이 볼 LOT 없음 — 그 판정은 e2e 가 본다.
      if (sql.includes('FOR NO KEY UPDATE OF l')) return Promise.resolve([]);
      const bulk = sql.includes('IN (VALUES');
      recorded.order.push(bulk ? 'lockBalances' : 'lockByItemLot');
      const seen = flatValues(values).filter(
        (value) => typeof value === 'bigint' && [LOT_A, LOT_B].includes(Number(value)),
      ) as bigint[];
      const lots = bulk ? [...new Set(seen.map(Number))] : [Number(seen[seen.length - 1] ?? LOT_A)];
      const rowOf = (lotId: number): Row => ({
        legalEntityId: 1n, businessUnitId: 2n, plantId: 3n,
        warehouseId: BigInt(WAREHOUSE_ID), locationId: BigInt(LOCATION_ID),
        itemId: lotId === LOT_A ? ITEM_A : ITEM_B,
        lotKey: BigInt(lotId), lotId: BigInt(lotId),
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE',
        ownership_type_code: 'OWNED', owner_partner_id: null,
        on_hand_qty: new Prisma.Decimal(1000),
        available_qty: new Prisma.Decimal(1000),
      });
      const empty = { inventory_status_code: 'IN_TRANSIT', on_hand_qty: new Prisma.Decimal(0), available_qty: new Prisma.Decimal(0) };
      return Promise.resolve(
        lots.flatMap((lotId) =>
          [
            ...(seed.emptyTransitRow === true ? [{ ...rowOf(lotId), ...empty }] : []),
            ...Array.from({ length: seed.balanceRows?.[lotId] ?? 1 }, () => rowOf(lotId)),
          ],
        ),
      );
    },
  } as unknown as Prisma.TransactionClient;

  const posting = {
    consume: (_tx: unknown, moves: unknown) => {
      recorded.order.push('posting.consume');
      recorded.consumed.push(moves);
      return seed.consumeError === undefined ? Promise.resolve() : Promise.reject(seed.consumeError);
    },
    post: (_tx: unknown, posted: PostingInput) => {
      recorded.order.push('posting.post');
      recorded.posted.push(posted);
      lastPostedLines = posted.lines.length;
      return Promise.resolve({ inventoryTransactionId: 77n, businessDate: posted.businessDate, alreadyPosted: false });
    },
  } as unknown as InventoryPostingService;

  return { tx, posting, recorded };
}

const input = (over: Partial<ShipmentCreateWrite> = {}): ShipmentCreateWrite => ({
  shipmentRequestId: REQUEST_ID,
  warehouseId: WAREHOUSE_ID,
  businessDate: DAY,
  occurredAt: AT,
  lines: [
    {
      shipmentRequestLineId: REQUEST_LINE_ID,
      shippedQty: 10,
      uomId: UOM_ID,
      allocations: [{ lotId: LOT_A, allocatedQty: 10, uomId: UOM_ID }],
    },
  ],
  ...over,
});

const write = (over: Partial<ShipmentCreateWrite> = {}): ShipmentWrite => ({
  input: input(over),
  shipmentNo: SHIPMENT_NO,
  goodsIssueNo: ISSUE_NO,
  itemIdByLine: [ITEM_A, ITEM_B],
  appUserId: USER_ID,
});

const caught = async (run: () => Promise<unknown>): Promise<ContractException> => {
  try {
    await run();
  } catch (error) {
    return error as ContractException;
  }
  throw new Error('던지지 않았다');
};

describe('postShipment — 출하·출고 전표·원장이 한 트랜잭션이다', () => {
  it('⭐ 출고 전표를 «만든다» — 판별자가 원장 enum 5값 안에 들어가는 유일한 길(자리 ①)', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, write());

    expect(recorded.issue[0]).toMatchObject({
      goods_issue_no: ISSUE_NO,
      issue_type_code: 'SHIPMENT',
      source_document_type_code: 'SHIPMENT',
      // ⭐ 짝 id 는 «이 출하»다 — 초판은 여기에 출하작업지시 id 를 넣었고 이 단언이 그것을
      //   못 박고 있었다(유령 참조). A-10: 판별자 SHIPMENT 의 짝은 logistics.shipment 의 id.
      source_document_id: SHIPMENT_ID,
      source_warehouse_id: BigInt(WAREHOUSE_ID),
      status_code: 'POSTED',
    });
    // ⭐ 원장 쪽은 `GOODS_ISSUE` 다 — 전표의 원천 유형과 «다른 축»이다.
    expect(recorded.posted[0]).toMatchObject({
      sourceDocumentTypeCode: 'GOODS_ISSUE',
      sourceDocumentId: Number(ISSUE_ID),
      transactionNo: ISSUE_NO,
      businessDate: DAY,
    });
  });

  it('⛔ 영업일은 본문 값 그대로다 — 서버가 occurredAt 에서 도출하지 않는다(C-8)', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, write());

    // 두 축이 «다른 날»이라 섞으면 여기서 드러난다.
    expect(recorded.posted[0].businessDate).toBe(DAY);
    expect(recorded.posted[0].occurredAt).toEqual(new Date(AT));
  });

  it('⭐⭐ 피킹분을 «소진한다» — 안 하면 정상 출하가 언제나 400 이다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, write());

    // `CONSUMES_PICKED` 에 SHIPMENT 가 없으면 이 호출이 통째로 사라진다(변이 대상).
    expect(recorded.consumed).toHaveLength(1);
    expect(recorded.order.indexOf('posting.consume')).toBeLessThan(
      recorded.order.indexOf('posting.post'),
    );
  });

  it('⛔ 원장 라인에 from 만 있고 to 는 «없다» — 고객에게 나가 없어진다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, write());

    const line = recorded.posted[0].lines[0];
    expect(line.from).toMatchObject({ warehouseId: WAREHOUSE_ID, locationId: LOCATION_ID });
    expect(line).not.toHaveProperty('to');
  });

  it('⭐ 출하는 UNCONFIRMED 로 선다 — 계약이 「확정하지 않는다」로 못 박았다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, write());

    expect(recorded.shipment[0]).toMatchObject({
      shipment_no: SHIPMENT_NO,
      status_code: 'UNCONFIRMED',
      expedited: false,
    });
  });

  it('⭐ 되짚기 — shipment_line.goods_issue_line_id 가 자기 «첫» 출고 라인을 가리킨다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(
      tx,
      posting,
      write({
        lines: [
          {
            shipmentRequestLineId: REQUEST_LINE_ID,
            shippedQty: 10,
            uomId: UOM_ID,
            allocations: [
              { lotId: LOT_A, allocatedQty: 6, uomId: UOM_ID },
              { lotId: LOT_B, allocatedQty: 4, uomId: UOM_ID },
            ],
          },
          {
            shipmentRequestLineId: REQUEST_LINE_ID + 1,
            shippedQty: 5,
            uomId: UOM_ID,
            allocations: [{ lotId: LOT_A, allocatedQty: 5, uomId: UOM_ID }],
          },
        ],
      }),
    );

    // ⭐ 배분이 셋이라 출고 라인도 셋이다. 둘째 출하 라인은 «셋째» 출고 라인을 가리켜야 한다 —
    //   커서를 배분 수만큼 안 밀면 여기서 드러난다(둘 다 첫 줄을 가리킨다).
    expect(recorded.issueLines).toHaveLength(3);
    expect(recorded.shipmentLines.map((row) => row.goods_issue_line_id)).toEqual([
      800001n,
      800003n,
    ]);
    expect(recorded.allocations).toHaveLength(3);
  });

  it('⛔ Release 가 아닌 LOT 은 400 STATE_LOCKED — 전기 «전»에 막는다(결정 10)', async () => {
    const { tx, posting, recorded } = fake({ lotStatus: { [LOT_A]: 'DEFECTIVE' } });

    const failure = await caught(() => postShipment(tx, posting, write()));

    expect(failure.getStatus()).toBe(400);
    expect(failure.errors[0]).toMatchObject({
      field: 'lines[0].allocations[0].lotId',
      code: 'STATE_LOCKED',
    });
    // ⭐ 출하도 전표도 원장도 «안» 섰다 — 게이트가 맨 앞이다.
    expect(recorded.order).not.toContain('shipment.create');
    expect(recorded.order).not.toContain('goods_issue.create');
    expect(recorded.posted).toHaveLength(0);
  });

  it('⛔ 그 창고에 잔액 행이 0행이면 400 NEGATIVE_BALANCE 다', async () => {
    const { tx, posting } = fake({ balanceRows: { [LOT_A]: 0 } });

    const failure = await caught(() => postShipment(tx, posting, write()));

    expect(failure.errors[0]).toMatchObject({
      field: 'lines[0].allocations[0].lotId',
      code: 'NEGATIVE_BALANCE',
    });
  });

  it('⛔ 잔액 차원이 2행+ 면 400 INVALID — 계약이 품질·재고 상태 칸을 안 싣는다', async () => {
    const { tx, posting } = fake({ balanceRows: { [LOT_A]: 2 } });

    const failure = await caught(() => postShipment(tx, posting, write()));

    expect(failure.errors[0]).toMatchObject({
      field: 'lines[0].allocations[0].lotId',
      code: 'INVALID',
    });
  });

  it('재고 이동이 남긴 보유 0 IN_TRANSIT 행은 빼고 AVAILABLE 행에서 낸다(#233)', async () => {
    const { tx, posting, recorded } = fake({ emptyTransitRow: true });

    await postShipment(tx, posting, write());

    expect(recorded.posted[0].lines[0].from).toMatchObject({ inventoryStatusCode: 'AVAILABLE' });
  });

  it('⭐ 없는 LOT 은 400 INVALID 이고, 오류를 «전건» 모아 한 봉투로 던진다', async () => {
    const { tx, posting } = fake({ missingLot: LOT_B, balanceRows: { [LOT_A]: 0 } });

    const failure = await caught(() =>
      postShipment(
        tx,
        posting,
        write({
          lines: [
            {
              shipmentRequestLineId: REQUEST_LINE_ID,
              shippedQty: 10,
              uomId: UOM_ID,
              allocations: [
                { lotId: LOT_A, allocatedQty: 6, uomId: UOM_ID },
                { lotId: LOT_B, allocatedQty: 4, uomId: UOM_ID },
              ],
            },
          ],
        }),
      ),
    );

    expect(failure.errors.map((item) => item.field)).toEqual([
      'lines[0].allocations[0].lotId',
      'lines[0].allocations[1].lotId',
    ]);
  });

  it('⭐⭐ 출하 헤더가 출고 전표보다 «먼저» 선다 — 원천 id 가 그것이다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, write());

    expect(recorded.order.indexOf('shipment.create')).toBeLessThan(
      recorded.order.indexOf('goods_issue.create'),
    );
  });

  it('⭐ 잔액을 «먼저» 잠근 뒤에 쓴다 — 순서가 불변식이다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, write());

    expect(recorded.order.indexOf('lockByItemLot')).toBeLessThan(
      recorded.order.indexOf('goods_issue.create'),
    );
  });
});

describe('postShipment — 긴급 직행(expedited)', () => {
  const expedited = (over: Partial<ShipmentCreateWrite> = {}): ShipmentWrite => ({
    ...write({ expedited: true, expediteReason: '고객 라인 정지', ...over }),
    goodsReceiptNo: RECEIPT_NO,
    receiptLocationId: BigInt(LOCATION_ID),
  });

  it('⭐⭐ 입고 전기가 출고 전기보다 «먼저»다 — 대상 LOT 에 잔액 행이 아직 없다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, expedited());

    expect(recorded.posted.map((posted) => posted.sourceDocumentTypeCode)).toEqual([
      'GOODS_RECEIPT',
      'GOODS_ISSUE',
    ]);
    expect(recorded.order.indexOf('goods_receipt.create')).toBeLessThan(
      recorded.order.indexOf('goods_issue.create'),
    );
  });

  it('⭐ 입고의 원천은 «이 출하»다 — 유형 PRODUCT · 짝 id 는 출하 id(A-10)', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, expedited());

    expect(recorded.receipt[0]).toMatchObject({
      goods_receipt_no: RECEIPT_NO,
      receipt_type_code: 'PRODUCT',
      source_document_type_code: 'SHIPMENT',
      source_document_id: Number(SHIPMENT_ID),
    });
    // 헤더가 입고보다도 먼저다 — 원천 id 가 그것이다.
    expect(recorded.order.indexOf('shipment.create')).toBeLessThan(
      recorded.order.indexOf('goods_receipt.create'),
    );
  });

  it('⭐⭐ 피킹분을 «소진하지 않는다» — 피킹을 건너뛰어 picked 가 0 이다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, expedited());

    // 평시처럼 SHIPMENT 축을 넘기면 소진이 0행이 되어 긴급 본길이 언제나 400 이다.
    expect(recorded.consumed).toHaveLength(0);
  });

  it('⭐ 입고 위치와 출고 위치가 «같다» — 다르면 입고분이 유령 잔액으로 남는다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, expedited());

    expect(recorded.receiptLines[0].destination_location_id).toBe(LOCATION_ID);
    expect(recorded.issueLines[0].source_location_id).toBe(BigInt(LOCATION_ID));
  });

  it('⛔ 긴급도 품질 게이트를 건너뛰지 않는다 — 입고 전표조차 안 선다', async () => {
    const { tx, posting, recorded } = fake({ lotStatus: { [LOT_A]: 'DEFECTIVE' } });

    const failure = await caught(() => postShipment(tx, posting, expedited()));

    expect(failure.errors[0]).toMatchObject({ code: 'STATE_LOCKED' });
    expect(recorded.order).not.toContain('goods_receipt.create');
  });

  it('평시에는 입고 전표가 «0건»이고 전기가 하나다', async () => {
    const { tx, posting, recorded } = fake();

    await postShipment(tx, posting, write());

    expect(recorded.receipt).toHaveLength(0);
    expect(recorded.posted).toHaveLength(1);
  });
});

describe('postShipment — 피킹분 확인과 출하 본문 경로', () => {
  const twoAllocations = (first: number, second: number, lotB = LOT_A) => write({
    lines: [{
      shipmentRequestLineId: REQUEST_LINE_ID, shippedQty: first + second, uomId: UOM_ID,
      allocations: [
        { lotId: LOT_A, allocatedQty: first, uomId: UOM_ID },
        { lotId: lotB, allocatedQty: second, uomId: UOM_ID },
      ],
    }],
  });

  it('남은 피킹분이 없는 LOT 은 그 배분의 allocatedQty 를 짚고 M-04-01 조치를 싣는다 — 출고 전표를 세우기 전이다', async () => {
    const { tx, posting, recorded } = fake({ picked: { [LOT_A]: 0 } });

    const failure = await caught(() => postShipment(tx, posting, write()));

    expect(failure.getStatus()).toBe(400);
    expect(failure.errors).toEqual([expect.objectContaining({
      field: 'lines[0].allocations[0].allocatedQty', code: 'NEGATIVE_BALANCE',
      message: expect.stringMatching(/^LOT LOT-501: 남은 피킹분이 없습니다\(아직 피킹하지 않았거나 이미 출하에 썼습니다\)\. .*M-04-01/),
    })]);
    expect(recorded.order).not.toContain('goods_issue.create');
  });

  it('같은 LOT 을 나눠 배분하면 합으로 보고, 합이 피킹분을 넘긴 배분 하나만 짚는다', async () => {
    const { tx, posting } = fake({ picked: { [LOT_A]: 6 } });

    const failure = await caught(() => postShipment(tx, posting, twoAllocations(4, 3)));

    expect(failure.errors).toEqual([expect.objectContaining({
      field: 'lines[0].allocations[1].allocatedQty',
      message: expect.stringContaining('LOT LOT-501: 피킹된 수량(6)보다 많이 배분했습니다(배분 7)'),
    })]);
  });

  it('다른 창고의 피킹분은 세지 않는다 — 이 창고에 피킹분이 없으면 막는다', async () => {
    const { tx, posting } = fake({ picked: { [LOT_A]: 0 }, pickedElsewhere: { [LOT_A]: 100 } });

    const failure = await caught(() => postShipment(tx, posting, write()));

    expect(failure.errors).toEqual([expect.objectContaining({ field: 'lines[0].allocations[0].allocatedQty' })]);
  });

  it('피킹분 안의 배분은 통과한다 — 경계값(같은 양)도', async () => {
    const { tx, posting, recorded } = fake({ picked: { [LOT_A]: 10 } });

    await postShipment(tx, posting, write());

    expect(recorded.order).toContain('posting.post');
  });

  it('긴급 직행은 피킹분을 보지 않는다 — 피킹을 건너뛰는 경로다', async () => {
    const { tx, posting, recorded } = fake({ picked: { [LOT_A]: 0 } });

    await postShipment(tx, posting, { ...write({ expedited: true, expediteReason: '고객 라인 정지' }), goodsReceiptNo: RECEIPT_NO, receiptLocationId: BigInt(LOCATION_ID) });

    expect(recorded.order).toContain('posting.post');
  });

  it('출고 코어의 400 은 출고 줄 경로를 배분 경로로 옮기고 보유 수량 문구에 조치를 붙인다', async () => {
    const consumeError = new ContractException(HttpStatus.BAD_REQUEST, [
      field('lines[1].issueQty', ERROR_CODE.NEGATIVE_BALANCE, '보유 수량보다 많이 낼 수 없습니다.'),
      field('lines[0].lotId', ERROR_CODE.INVALID, '재고 차원이 둘 이상이라 어느 것을 낼지 정할 수 없습니다.'),
    ]);
    const { tx, posting } = fake({ consumeError });

    const failure = await caught(() => postShipment(tx, posting, twoAllocations(4, 3, LOT_B)));

    expect(failure.errors).toEqual([
      expect.objectContaining({
        field: 'lines[0].allocations[1].allocatedQty',
        message: '보유 수량보다 많이 낼 수 없습니다. 관리웹 제품 재고 관리에서 LOT LOT-502 의 이 창고 가용 수량을 확인하고 배분 수량을 줄이세요.',
      }),
      expect.objectContaining({ field: 'lines[0].allocations[0].lotId', message: '재고 차원이 둘 이상이라 어느 것을 낼지 정할 수 없습니다.' }),
    ]);
    expect(translateMessage(failure.errors[0].message, 'vi')).toBe(
      'Không thể xuất nhiều hơn số lượng đang giữ. Hãy kiểm tra số lượng khả dụng của LOT LOT-502 ở kho này tại «Quản lý tồn kho thành phẩm» trên Web quản trị rồi giảm số lượng phân bổ.',
    );
  });

  it('보유 수량 문구가 아닌 수량 칸 오류는 경로만 옮기고 문구는 그대로다', async () => {
    const consumeError = new ContractException(HttpStatus.BAD_REQUEST, [
      field('lines[0].issueQty', ERROR_CODE.NEGATIVE_BALANCE, '소진할 피킹분이 모자랍니다.'),
    ]);
    const { tx, posting } = fake({ consumeError });

    const failure = await caught(() => postShipment(tx, posting, write()));

    expect(failure.errors).toEqual([
      expect.objectContaining({ field: 'lines[0].allocations[0].allocatedQty', message: '소진할 피킹분이 모자랍니다.' }),
    ]);
  });
});
