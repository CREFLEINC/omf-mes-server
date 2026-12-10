/**
 * ERP 재고 송신 — 기타출고. 재고 전기 코어가 넣은 메시지를 바꾸개로 돌린다(로컬 DB). 만든 행은 실제 MSSQL 사본 표에
 * 넣어 본다(`ERP_RELAY_E2E=1`) — 중계 표의 NOT NULL·칸 길이가 여기서만 드러난다.
 */
import * as mssql from 'mssql';

import { IF_OTHER_ISSUE, OutboxService, outboxMessageKey } from '../src/core/outbox';
import { InventoryPostingService, PostingEndpoint } from '../src/core/inventory-posting';
import { OutboundMessage } from '../src/integration/erp/outbound-builder';
import { OutboundRows, RowDraft } from '../src/integration/erp/outbound-rows';
import { OTHER_ISSUE } from '../src/integration/erp/rcv-tables';
import { RelayClient } from '../src/integration/erp/relay-client';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { PrismaService } from '../src/prisma/prisma.service';
import { RELAY, connectSa, createCopy, describeRelay, dropCopy, ensurePlant } from './erp-relay.fixture';

const RUN = Date.now().toString(36).toUpperCase().slice(-5);
// 중계 표 SL_CD 는 7자다.
const WAREHOUSE = `E${RUN}`;
const DAY = '2026-12-11';

describe('ERP 재고 송신 — 기타출고 (e2e)', () => {
  let prisma: PrismaService;
  let posting: InventoryPostingService;
  const createdPlants: bigint[] = [];
  const ids: Record<string, bigint> = {};
  let here: PostingEndpoint;
  const drafts: Record<string, RowDraft[]> = {};

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    posting = new InventoryPostingService(new OutboxService());
    await ensurePlant(prisma, 'PL11', createdPlants);
    const plant = await prisma.plant.findFirstOrThrow({ where: { plant_code: 'PL11' } });
    const businessUnitId = plant.business_unit_id ?? (await prisma.business_unit.findFirstOrThrow()).business_unit_id;
    const uom = await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } });
    ids.uom = uom.uom_id;
    ids.plant = plant.plant_id;
    ids.item = (
      await prisma.item.create({
        data: { item_code: `E2E-OI-${RUN}`, item_name: '기타출고 송신 검사', item_type_code: 'RAW_MATERIAL', base_uom_id: uom.uom_id },
      })
    ).item_id;
    ids.warehouse = (
      await prisma.warehouse.create({
        data: {
          plant_id: plant.plant_id, business_unit_id: businessUnitId, warehouse_code: WAREHOUSE, warehouse_name: '기타출고 송신 검사',
          warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION',
        },
      })
    ).warehouse_id;
    ids.location = (
      await prisma.location.create({
        data: { warehouse_id: ids.warehouse, location_code: `${WAREHOUSE}-L`, location_name: '검사위치', location_type_code: 'BIN' },
      })
    ).location_id;
    here = { warehouseId: Number(ids.warehouse), locationId: Number(ids.location), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' };
    ids.adjustment = (
      await prisma.inventory_adjustment.create({
        data: { inventory_adjustment_no: `E2E-ADJ-${RUN}`, reason_code: 'TRANSPORT_DAMAGE', status_code: 'POSTED' },
      })
    ).inventory_adjustment_id;
  });

  afterAll(async () => {
    const messages = await prisma.integration_message.findMany({
      where: { interface_code: IF_OTHER_ISSUE, target_type_code: 'INVENTORY_TRANSACTION', target_id: { in: ledgers } },
      select: { integration_message_id: true },
    });
    const messageIds = messages.map((message) => message.integration_message_id);
    await prisma.erp_outbound_row.deleteMany({ where: { integration_message_id: { in: messageIds }, cancels_row_id: { not: null } } });
    await prisma.erp_outbound_row.deleteMany({ where: { integration_message_id: { in: messageIds } } });
    await prisma.integration_message.deleteMany({ where: { integration_message_id: { in: messageIds } } });
    // 원장은 지울 수 없다(트리거) — 기준정보도 원장이 가리켜 남긴다. 일꾼 DB 는 실행마다 새로 복사된다.
    // 조정 전표는 원장이 FK 없이 가리켜 지울 수 있다 — 남기면 조정 목록 시험에 섞인다.
    await prisma.inventory_adjustment.deleteMany({ where: { inventory_adjustment_id: ids.adjustment } });
    await prisma.$disconnect();
  });

  const ledgers: bigint[] = [];

  async function post(type: string, key: string, line: { from?: PostingEndpoint; to?: PostingEndpoint }, qty: number) {
    const result = await prisma.$transaction((tx) =>
      posting.post(tx, {
        businessDate: DAY, occurredAt: new Date('2026-12-11T02:00:00.000Z'), transactionTypeCode: type, transactionNo: `${key}-${RUN}`,
        statusCode: 'POSTED', plantId: Number(ids.plant), sourceDocumentTypeCode: type, sourceDocumentId: Number(ids.adjustment),
        idempotencyKey: `${key}-${RUN}`,
        lines: [{ itemId: Number(ids.item), qty, uomId: Number(ids.uom), ownershipTypeCode: 'OWNED', ...line }],
      }),
    );
    ledgers.push(result.inventoryTransactionId);
    return result.inventoryTransactionId;
  }

  async function messageOf(ledgerId: bigint): Promise<OutboundMessage | null> {
    const row = await prisma.integration_message.findUnique({ where: { message_key: outboxMessageKey(IF_OTHER_ISSUE, String(ledgerId)) } });
    return row === null
      ? null
      : { id: row.integration_message_id, interfaceCode: row.interface_code, targetTypeCode: row.target_type_code, targetId: row.target_id, payload: row.payload };
  }

  async function queued(ledgerId: bigint): Promise<OutboundMessage> {
    const message = await messageOf(ledgerId);
    if (message === null) throw new Error(`원장 ${ledgerId} 의 기타출고 송신이 없다`);
    return message;
  }

  it('재고조정 감소 — 전기가 같은 트랜잭션에서 기타출고 송신을 넣고, 바꾸개가 I90 한 행으로 바꾼다(입고는 넣지 않는다)', async () => {
    const received = await post('GOODS_RECEIPT', 'E2E-GR', { to: here }, 10);
    const adjusted = await post('INVENTORY_ADJUSTMENT', 'E2E-ADJ', { from: here }, 3);

    expect(await messageOf(received)).toBeNull();
    const message = await queued(adjusted);
    expect(message).toMatchObject({ targetTypeCode: 'INVENTORY_TRANSACTION', targetId: adjusted, payload: { businessDate: DAY } });

    drafts.adjusted = await otherIssueBuilder(prisma).build(message);
    expect(drafts.adjusted.map((row) => row.values)).toEqual([
      {
        PLANT_CD: 'PL11', OTHRER_ISSUE_NO: `MI${adjusted}-1`, ITEM_CD: `E2E-OI-${RUN}`, MOVE_TYPE: '', SL_CD: WAREHOUSE, LOT_NO: '', LOT_SUB_NO: 0,
        ISSUE_DT: '2026-12-11 09:00:00', ISSUE_QTY: '3', PRODT_ORDER_NO: null, COST_CD: null, REMARK: `E2E-ADJ-${RUN}`, ERP_MOV_TYPE: 'I90',
      },
    ]);
    await new OutboundRows(prisma).reserve(message.id, drafts.adjusted, () => 0);
    ids.adjusted = adjusted;
  });

  it('되돌리면 역행 id 로 넣고, 바꾸개가 원 행의 취소 행(C)으로 바꾼다', async () => {
    const reversal = await prisma.$transaction((tx) =>
      posting.reverse(tx, { inventoryTransactionId: ids.adjusted, businessDate: DAY, occurredAt: new Date('2026-12-11T03:00:00.000Z') }),
    );
    ledgers.push(reversal.inventoryTransactionId);

    const message = await queued(reversal.inventoryTransactionId);
    const rows = await otherIssueBuilder(prisma).build(message);

    expect(rows).toHaveLength(1);
    expect(rows[0].cancels?.relayKey).toBe(`PL11|MI${ids.adjusted}-1|E2E-OI-${RUN}|A`);
    const [cancel] = await new OutboundRows(prisma).reserve(message.id, rows, () => 0);
    expect(cancel.relayKey).toBe(`PL11|MI${ids.adjusted}-1|E2E-OI-${RUN}|C`);
    // 원 거래는 이제 되돌려졌다 — 아직 보내지 않았다면 보내지 않는다.
    expect(await otherIssueBuilder(prisma).build(await queued(ids.adjusted))).toEqual([]);
  });

  describeRelay('중계 DB 사본 표', () => {
    const COPY = { ...OTHER_ISSUE, name: 'E2E_SEND_OTHER_ISSUE_KO324' };
    let sa: mssql.ConnectionPool;
    let relay: RelayClient;

    beforeAll(async () => {
      sa = await connectSa();
      await createCopy(sa, COPY.name, OTHER_ISSUE.name);
      relay = new RelayClient(RELAY);
    });

    afterAll(async () => {
      await relay?.close();
      await dropCopy(sa, COPY.name);
      await sa?.close();
    });

    it('바꾼 행이 NOT NULL·칸 길이를 지키며 들어간다', async () => {
      await relay.insertRows(drafts.adjusted.map((row) => ({ table: COPY, values: { ...row.values, CREATE_TYPE: 'A', ERP_APPLY_FLAG: 'N' } })));

      const found = await sa.request().query(`SELECT ERP_MOV_TYPE, ISSUE_QTY, SL_CD, ISSUE_DT FROM dbo.${COPY.name}`);
      expect(found.recordset).toEqual([
        { ERP_MOV_TYPE: 'I90', ISSUE_QTY: 3, SL_CD: WAREHOUSE, ISSUE_DT: new Date('2026-12-11T09:00:00.000Z') },
      ]);
    });
  });
});
