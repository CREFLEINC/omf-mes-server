import { Prisma } from '@prisma/client';

import { DocumentStateService } from '../../core/document-state';
import { InventoryCountQueryService } from './inventory-count-query.service';
import {
  InventoryCountLineReplace,
  InventoryCountUpdateService,
} from './inventory-count-update.service';

const NOW = new Date('2026-09-09T03:04:05.000Z');
const RESPONSE = { items: [], page: { page: 1, size: 50, total: 0 } };

describe('위치별 재고 실사 입력', () => {
  const added = body([line({ inventoryCountLineId: undefined, itemId: 22, lotId: 32, countedQty: 5 })]);

  it.each([
    ['LOT_WAITING', 'WAITING', 'PRODUCT', [], [52n]],
    ['LOT_VOIDED', 'VOIDED', 'PRODUCT', [], []],
    ['ITEM_TYPE_NOT_ALLOWED', null, 'PRODUCT', [], [52n]],
    ['ITEM_TYPE_NOT_ALLOWED', 'ACTIVE', 'PRODUCTION', ['SUBSIDIARY_MATERIAL'], []],
    ['LOT_IN_OTHER_WAREHOUSE', null, 'MATERIAL', [], [103n, 51n, 52n, 103n]],
    ['LOT_NO_STOCK', 'ACTIVE', 'PRODUCTION', [], []],
  ] as const)('계획 밖 LOT은 첫 사유 %s 하나로 거절한다 (%s, %s)', async (code, lifecycle, type, handled, stock) => {
    const { service, tx } = fixture({ lifecycle, type, handled, stock });
    const save = service.replaceWithin(tx, 91, added, { appUserId: 71 });
    await expect(save).rejects.toMatchObject({
      status: 400,
      response: {
        errors: [expect.objectContaining({ field: 'lines.0.lotId', code })],
        ...(code === 'LOT_IN_OTHER_WAREHOUSE' ? { otherWarehouseIds: [52, 103] } : {}),
      },
    });
    if (code !== 'LOT_IN_OTHER_WAREHOUSE') {
      await expect(save).rejects.not.toHaveProperty('response.otherWarehouseIds');
    }
    expect(tx.inventory_count_line.updateMany).not.toHaveBeenCalled();
  });

  it('같은 창고 다른 위치에만 재고가 있어도 추가한다', async () => {
    const { service, tx } = fixture({ snapshotQty: null, blindCount: true });
    await service.replaceWithin(tx, 91, added, { appUserId: 71 });
    expect(tx.inventory_balance.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { lot_id: { in: [32n] }, on_hand_qty: { gt: 0 } },
    }));
    expect(tx.inventory_count_line.createMany).toHaveBeenCalled();
  });

  it('실사 계획의 다른 위치에 이미 있는 LOT도 새 LOT 검사에서 뺀다', async () => {
    const { service, tx } = fixture({ stock: [], plannedElsewhere: true });
    await service.replaceWithin(tx, 91, added, { appUserId: 71 });
    expect(tx.inventory_count_line.createMany).toHaveBeenCalled();
    expect(tx.inventory_balance.findMany).not.toHaveBeenCalled();
  });

  it('재고가 없는 폐번 LOT도 기존 줄 수량은 수정한다', async () => {
    const { service, tx } = fixture({ lifecycle: 'VOIDED', stock: [], counted101: true });
    await service.replaceWithin(tx, 91, body([line()]), { appUserId: 71 });
    expect(tx.inventory_count_line.update).toHaveBeenCalled();
    expect(tx.inventory_balance.findMany).not.toHaveBeenCalled();
  });

  it('부모를 먼저 잠그고 기존 갱신·누락 복귀·신규 스냅샷·버전 증가를 한 tx에서 수행한다', async () => {
    const { service, tx, events, queries } = fixture();
    const input = body([
      line({ inventoryCountLineId: 101, countedQty: 10 }),
      line({
        inventoryCountLineId: undefined,
        itemId: 22,
        lotId: 32,
        countedQty: 3,
        varianceReasonCode: 'COUNT_ERROR',
      }),
    ]);

    await expect(
      service.replaceWithin(tx, 91, input, {
        appUserId: 71,
        workerNo: 'W-001',
        version: 4,
      }),
    ).resolves.toEqual(RESPONSE);

    // 실사 저장이 손댈 등록 전표를 실사 헤더보다 먼저 잠근다(omf-all-around#451 — 조정 쪽과 같은 순서).
    expect(events.slice(0, 2)).toEqual(['adjustment-lock', 'lock']);
    expect(mockOf(tx.inventory_count_line.updateMany)).toHaveBeenCalledWith({
      where: { inventory_count_line_id: { in: [102n] } },
      data: {
        counted: false,
        counted_qty: 0,
        variance_reason_code: null,
        counted_by: null,
        counted_worker_id: null,
      },
    });
    // 센 줄은 줄마다 따로 쓰지 않고 한 문장으로 쓴다 — 한 위치가 수천 줄이면 왕복만으로 거래 제한을 넘는다(omf-mes-client#2815).
    expect(mockOf(tx.$executeRaw).mock.calls.filter(([strings]) =>
      (strings as TemplateStringsArray).join('?').includes('jsonb_to_recordset'))).toHaveLength(1);
    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith({
      where: { inventory_count_line_id: 101n },
      data: {
        system_qty: new Prisma.Decimal(10),
        counted_qty: new Prisma.Decimal(10),
        variance_reason_code: null,
        counted_by: 81n,
        counted_worker_id: 8n,
        counted_at: NOW,
        counted: true,
      },
    });
    expect(mockOf(tx.inventory_count_line.createMany)).toHaveBeenCalledWith({
      data: [
        {
          inventory_count_id: 91n,
          line_no: 8,
          location_id: 11,
          item_id: 22,
          lot_id: 32,
          system_qty: new Prisma.Decimal(5),
          counted_qty: new Prisma.Decimal(3),
          uom_id: 41,
          variance_reason_code: 'COUNT_ERROR',
          counted_by: 81n,
          counted_worker_id: 8n,
          counted_at: NOW,
          counted: true,
          created_by: 71,
        },
      ],
    });
    expect(mockOf(tx.inventory_count.updateMany)).toHaveBeenCalledWith({
      where: { inventory_count_id: 91n, version_no: 4 },
      data: { status_code: 'IN_PROGRESS', version_no: { increment: 1 }, updated_by: 71 },
    });
    expect(queries.linesWithin).toHaveBeenCalledWith(tx, 91, { locationId: 11 });
  });

  it('개시 뒤 재고가 움직였으면 다시 센 줄의 장부를 지금 재고로 바꿔 차이를 낸다(omf-all-around#411)', async () => {
    const { service, tx } = fixture({ liveQty101: 7 });

    await service.replaceWithin(tx, 91, body([line({ countedQty: 4, varianceReasonCode: 'COUNT_ERROR' })]), {
      appUserId: 71,
    });

    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { inventory_count_line_id: 101n },
        data: expect.objectContaining({ system_qty: new Prisma.Decimal(7), counted_qty: new Prisma.Decimal(4) }),
      }),
    );
  });

  it('같은 수량·시각의 재전송은 사유만 바뀌어도 처음 센 때의 장부를 지킨다(omf-all-around#411)', async () => {
    const { service, tx } = fixture({ liveQty101: 7, counted101: true });
    mockOf(tx.code_value.findMany).mockResolvedValue([
      { code: 'MISPLACED', code_group: { group_code: 'VARIANCE_REASON' } },
    ]);

    await service.replaceWithin(
      tx, 91, body([line({ countedQty: 8, varianceReasonCode: 'MISPLACED' })]), { appUserId: 71 },
    );

    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { inventory_count_line_id: 101n },
        data: expect.objectContaining({ system_qty: new Prisma.Decimal(10), variance_reason_code: 'MISPLACED' }),
      }),
    );
  });

  it('If-Match가 없으면 통과하고 사번이 없을 때 세션 사용자를 기록한다', async () => {
    const { service, tx } = fixture({ statusCode: 'IN_PROGRESS' });

    await service.replaceWithin(tx, 91, body([line({ countedQty: 8, varianceReasonCode: 'COUNT_ERROR' })]), {
      appUserId: 71,
    });

    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ counted_by: 71n }) }),
    );
    expect(tx.worker.findUnique).not.toHaveBeenCalled();
  });

  it('사번에 연결 계정이 없으면 countedBy null을 보존한다', async () => {
    const { service, tx } = fixture();
    mockOf(tx.worker.findUnique).mockResolvedValue({ worker_id: 8n, app_user_id: null });

    await service.replaceWithin(
      tx,
      91,
      body([line({ countedQty: 8, varianceReasonCode: 'COUNT_ERROR' })]),
      { appUserId: 71, workerNo: 'W-NO-ACCOUNT' },
    );

    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ counted_by: null }) }),
    );
  });

  it('단말 작업자는 계정 없이도 실제 worker_id를 실사 라인에 기록한다', async () => {
    const { service, tx } = fixture();

    await service.replaceWithin(
      tx,
      91,
      body([
        line({ countedQty: 8, varianceReasonCode: 'COUNT_ERROR' }),
        line({ inventoryCountLineId: undefined, itemId: 22, lotId: 32, countedQty: 3, varianceReasonCode: 'COUNT_ERROR' }),
      ]),
      { workerId: 8n, workerNo: 'W-NO-ACCOUNT', terminalAudit: {
        workerId: 8n, workerNo: 'W-NO-ACCOUNT', terminalId: 7n, plantId: 3n,
        correlationId: 'count-1', operationKey: 'PUT /inventory/counts/{inventoryCountId}/lines',
      } },
    );

    expect(tx.worker.findUnique).not.toHaveBeenCalled();
    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ counted_by: null, counted_worker_id: 8n }) }),
    );
    expect(mockOf(tx.inventory_count.updateMany)).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ updated_by: null }) }),
    );
    expect(mockOf(tx.inventory_count_line.createMany)).toHaveBeenCalledWith({
      data: [expect.objectContaining({ created_by: null, counted_by: null, counted_worker_id: 8n })],
    });
  });

  it('제공한 사번이 없으면 INVALID이고 세션 사용자로 대체하지 않는다', async () => {
    const { service, tx } = fixture();
    mockOf(tx.worker.findUnique).mockResolvedValue(null);

    await expect(
      service.replaceWithin(tx, 91, body([]), {
        appUserId: 71,
        workerNo: 'UNKNOWN',
      }),
    ).rejects.toMatchObject({
      status: 400,
      response: {
        errors: [expect.objectContaining({ field: 'X-Worker-No', code: 'INVALID' })],
      },
    });
    expect(tx.inventory_count_line.updateMany).not.toHaveBeenCalled();
  });

  it('낡은 선택 If-Match는 잠금 직후 409이고 어떤 라인도 쓰지 않는다', async () => {
    const { service, tx } = fixture();

    await expect(
      service.replaceWithin(tx, 91, body([]), { appUserId: 71, version: 3 }),
    ).rejects.toMatchObject({ status: 409 });
    expect(tx.location.findUnique).not.toHaveBeenCalled();
    expect(tx.inventory_count_line.updateMany).not.toHaveBeenCalled();
  });

  it.each(['COMPLETED', 'CANCELLED'])('%s 상태는 STATE_LOCKED로 거부한다', async (statusCode) => {
    const { service, tx } = fixture({ statusCode });

    await expect(
      service.replaceWithin(tx, 91, body([]), { appUserId: 71 }),
    ).rejects.toMatchObject({
      status: 400,
      response: { errors: [expect.objectContaining({ code: 'STATE_LOCKED' })] },
    });
  });

  it('빈 배열은 해당 위치의 기존 라인만 모두 미실사로 되돌린다', async () => {
    const { service, tx, events } = fixture();

    await service.replaceWithin(tx, 91, body([]), { appUserId: 71 });

    expect(mockOf(tx.inventory_count_line.updateMany)).toHaveBeenCalledWith(
      expect.objectContaining({ where: { inventory_count_line_id: { in: [101n, 102n] } } }),
    );
    expect(mockOf(tx.inventory_count_line.update)).not.toHaveBeenCalled();
    expect(mockOf(tx.inventory_count_line.createMany)).not.toHaveBeenCalled();
    expect(events).not.toContain('snapshot');
  });

  it.each([
    [body([line({ locationId: 12 })]), 'locationId', 'INVALID'],
    [body([line(), line({ inventoryCountLineId: 102 })]), 'lines.1', 'UNIQUE_VIOLATION'],
    [
      body([line(), line({ inventoryCountLineId: 101, itemId: 22, lotId: 32 })]),
      'inventoryCountLineId',
      'UNIQUE_VIOLATION',
    ],
  ])('요청 내부 위치·차원·ID 중복을 쓰기 전에 거부한다', async (input, field, code) => {
    const { service, tx } = fixture();
    await expect(
      service.replaceWithin(tx, 91, input as InventoryCountLineReplace, { appUserId: 71 }),
    ).rejects.toMatchObject({
      status: 400,
      response: { errors: expect.arrayContaining([expect.objectContaining({ field: expect.stringContaining(String(field)), code })]) },
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([-1, 10.0000005, 100_000_000_000_000])(
    'DB 수량형에 손실 없이 담을 수 없는 countedQty %s를 RANGE로 거부한다',
    async (countedQty) => {
      const { service, tx } = fixture();

      await expect(
        service.replaceWithin(tx, 91, body([line({ countedQty })]), { appUserId: 71 }),
      ).rejects.toMatchObject({
        status: 400,
        response: {
          errors: [expect.objectContaining({ field: 'lines.0.countedQty', code: 'RANGE' })],
        },
      });
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    },
  );

  it('단위 소수 자릿수를 넘는 countedQty는 줄마다 RANGE로 거부하고 아무것도 쓰지 않는다(#393)', async () => {
    const { service, tx } = fixture({ uomScale: 0 });

    await expect(
      service.replaceWithin(tx, 91, body([
        line({ countedQty: 10 }),
        line({ inventoryCountLineId: undefined, itemId: 22, lotId: 32, countedQty: 200.5, varianceReasonCode: 'COUNT_ERROR' }),
      ]), { appUserId: 71 }),
    ).rejects.toMatchObject({
      status: 400,
      response: {
        errors: [expect.objectContaining({
          field: 'lines.1.countedQty',
          code: 'RANGE',
          message: '이 품목 단위(EA)는 소수 0자리까지 입력할 수 있습니다.',
        })],
      },
    });
    expect(tx.inventory_count_line.update).not.toHaveBeenCalled();
    expect(tx.inventory_count_line.updateMany).not.toHaveBeenCalled();
  });

  it('이미 저장된 자릿수 초과 값을 그대로 다시 보내는 줄은 막지 않는다', async () => {
    const { service, tx } = fixture({ uomScale: 0 });
    const old = existingLine(101n, 1, 21n, 31n, 10);
    old.counted = true;
    old.counted_qty = new Prisma.Decimal(200.5);
    old.variance_reason_code = 'COUNT_ERROR';
    mockOf(tx.inventory_count_line.findMany).mockResolvedValue([old]);

    await expect(service.replaceWithin(tx, 91,
      body([line({ countedQty: 200.5, varianceReasonCode: undefined })]), { appUserId: 71 }))
      .resolves.toEqual(RESPONSE);
    await expect(service.replaceWithin(tx, 91,
      body([line({ countedQty: 200.25, varianceReasonCode: 'COUNT_ERROR' })]), { appUserId: 71 }))
      .rejects.toMatchObject({ response: { errors: [expect.objectContaining({
        field: 'lines.0.countedQty', code: 'RANGE',
      })] } });
  });

  it('단위 소수 자릿수 안의 countedQty는 통과한다', async () => {
    const { service, tx } = fixture({ uomScale: 2 });

    await expect(
      service.replaceWithin(tx, 91, body([line({ countedQty: 9.25, varianceReasonCode: 'COUNT_ERROR' })]),
        { appUserId: 71 }),
    ).resolves.toEqual(RESPONSE);
  });

  it('기존 라인의 차원을 바꾸거나 다른 위치의 ID를 제출하면 INVALID다', async () => {
    const { service, tx } = fixture();
    await expect(
      service.replaceWithin(tx, 91, body([line({ inventoryCountLineId: 101, itemId: 22, lotId: 32 })]), {
        appUserId: 71,
      }),
    ).rejects.toMatchObject({
      response: { errors: [expect.objectContaining({ field: 'lines.0.inventoryCountLineId', code: 'INVALID' })] },
    });
  });

  it.each([
    [8, undefined, 'REQUIRED'],
    [10, 'COUNT_ERROR', 'INVALID'],
  ])('차이와 사유의 필수 조건을 적용한다', async (countedQty, reason, code) => {
    const { service, tx } = fixture();
    await expect(
      service.replaceWithin(
        tx,
        91,
        body([line({ countedQty, varianceReasonCode: reason })]),
        { appUserId: 71 },
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { errors: [expect.objectContaining({ field: 'lines.0.varianceReasonCode', code })] },
    });
  });

  it('블라인드 첫 계수는 차이를 몰라도 사유 없이 기존/신규 라인을 기록한다', async () => {
    const { service, tx } = fixture({ blindCount: true });
    await service.replaceWithin(tx, 91, body([
      line({ countedQty: 8, varianceReasonCode: undefined }),
      line({ inventoryCountLineId: undefined, itemId: 22, lotId: 32,
        countedQty: 3, varianceReasonCode: undefined }),
    ]), { appUserId: 71, workerNo: 'W-001' });
    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ counted_qty: new Prisma.Decimal(8),
        variance_reason_code: null, counted_by: 81n, counted_worker_id: 8n }) }),
    );
    expect(mockOf(tx.inventory_count_line.createMany)).toHaveBeenCalledWith({ data: [
      expect.objectContaining({ counted_qty: new Prisma.Decimal(3), variance_reason_code: null }),
    ] });
  });

  it('블라인드 미보완 라인을 그대로 동봉하면 원래 계수자 귀속을 보존한다', async () => {
    const { service, tx } = fixture({ blindCount: true });
    const old = existingLine(101n, 1, 21n, 31n, 10);
    old.counted = true;
    old.counted_qty = new Prisma.Decimal(8);
    old.counted_by = 44n;
    old.counted_worker_id = 6n;
    mockOf(tx.inventory_count_line.findMany).mockResolvedValue([old]);
    await service.replaceWithin(tx, 91, body([line({ countedQty: 8, varianceReasonCode: undefined })]),
      { appUserId: 71 });
    expect(tx.inventory_count_line.update).not.toHaveBeenCalled();
  });

  it('블라인드는 기존 계수 수량이나 시각을 바꿔도 사유 없이 다시 저장한다(#393)', async () => {
    const { service, tx } = fixture({ blindCount: true });
    const old = existingLine(101n, 1, 21n, 31n, 10);
    old.counted = true;
    old.counted_qty = new Prisma.Decimal(8);
    mockOf(tx.inventory_count_line.findMany).mockResolvedValue([old]);
    for (const submitted of [line({ countedQty: 7, varianceReasonCode: undefined }),
      line({ countedQty: 8, countedAt: '2026-09-09T04:04:05.000Z', varianceReasonCode: undefined })]) {
      await expect(service.replaceWithin(tx, 91, body([submitted]), { appUserId: 71 }))
        .resolves.toEqual(RESPONSE);
    }
    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(expect.objectContaining({
      where: { inventory_count_line_id: 101n },
      data: expect.objectContaining({ counted_qty: new Prisma.Decimal(7), variance_reason_code: null }),
    }));
  });

  it('블라인드 재저장은 사유가 있던 줄의 수량을 바꿔도 사유 없이 저장한다(#393)', async () => {
    const { service, tx } = fixture({ blindCount: true });
    const old = existingLine(101n, 1, 21n, 31n, 10);
    old.counted = true;
    old.counted_qty = new Prisma.Decimal(8);
    old.variance_reason_code = 'COUNT_ERROR';
    mockOf(tx.inventory_count_line.findMany).mockResolvedValue([old]);
    await expect(service.replaceWithin(tx, 91,
      body([line({ countedQty: 200, varianceReasonCode: undefined })]), { appUserId: 71 }))
      .resolves.toEqual(RESPONSE);
    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ counted_qty: new Prisma.Decimal(200), variance_reason_code: null }),
    }));
  });

  it('비블라인드는 기존 계수 수량을 바꾸면 사유를 요구한다', async () => {
    const { service, tx } = fixture();
    const old = existingLine(101n, 1, 21n, 31n, 10);
    old.counted = true;
    old.counted_qty = new Prisma.Decimal(8);
    old.variance_reason_code = 'COUNT_ERROR';
    mockOf(tx.inventory_count_line.findMany).mockResolvedValue([old]);
    await expect(service.replaceWithin(tx, 91,
      body([line({ countedQty: 7, varianceReasonCode: undefined })]), { appUserId: 71 }))
      .rejects.toMatchObject({ response: { errors: [expect.objectContaining({
        field: 'lines.0.varianceReasonCode', code: 'REQUIRED',
      })] } });
  });

  it('비블라인드는 기존 차이 사유를 명시적으로 null로 지우면 무변경 계수라도 거부한다', async () => {
    const { service, tx } = fixture();
    const old = existingLine(101n, 1, 21n, 31n, 10);
    old.counted = true;
    old.counted_qty = new Prisma.Decimal(8);
    old.variance_reason_code = 'COUNT_ERROR';
    mockOf(tx.inventory_count_line.findMany).mockResolvedValue([old]);
    await expect(service.replaceWithin(tx, 91,
      body([line({ countedQty: 8, varianceReasonCode: null })]), { appUserId: 71 }))
      .rejects.toMatchObject({ response: { errors: [expect.objectContaining({
        field: 'lines.0.varianceReasonCode', code: 'REQUIRED',
      })] } });
  });

  it('신규 차원의 장부가 없으면 systemQty 0이고 음수이면 질의 276 경계로 거부한다', async () => {
    const zero = fixture({ snapshotQty: null });
    await zero.service.replaceWithin(
      zero.tx,
      91,
      body([line({ inventoryCountLineId: undefined, itemId: 22, lotId: 32, countedQty: 0 })]),
      { appUserId: 71 },
    );
    expect(mockOf(zero.tx.inventory_count_line.createMany)).toHaveBeenCalledWith({
      data: [expect.objectContaining({ system_qty: new Prisma.Decimal(0) })],
    });

    const negative = fixture({ snapshotQty: -1 });
    await expect(
      negative.service.replaceWithin(
        negative.tx,
        91,
        body([line({ inventoryCountLineId: undefined, itemId: 22, lotId: 32, countedQty: 0 })]),
        { appUserId: 71 },
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { errors: [expect.objectContaining({ code: 'INVALID' })] },
    });
  });
});

describe('결재 중인 차이 조정이 걸린 실사 줄 (omf-all-around#393 · #451)', () => {
  const LATER = '2026-09-09T05:00:00.000Z';

  it('등록 상태의 조정만 찾는다(반영 · 취소된 조정은 줄을 잡지 않는다 · #451)', async () => {
    const { service, tx } = fixture({ hold101: 'PENDING' });

    await service.replaceWithin(tx, 91, body([
      line({ countedQty: 8, varianceReasonCode: 'COUNT_ERROR' }),
    ]), { appUserId: 71 });

    expect(mockOf(tx.inventory_adjustment_line.findMany)).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        inventory_count_line_id: { in: [101n, 102n] },
        inventory_adjustment: { status_code: 'REGISTERED' },
      },
    }));
  });

  it('같은 수량 · 사유를 다시 보내면 통과하고 그 줄의 계수 기록은 건드리지 않는다', async () => {
    const { service, tx } = fixture({ hold101: 'PENDING' });

    await service.replaceWithin(tx, 91, body([
      line({ countedQty: 8, varianceReasonCode: 'COUNT_ERROR', countedAt: LATER }),
    ]), { appUserId: 71 });

    const updated = mockOf(tx.inventory_count_line.update).mock.calls
      .map(([arg]) => (arg as { where: { inventory_count_line_id: bigint } }).where.inventory_count_line_id);
    expect(updated).toEqual([]);
  });

  it('수량을 바꾸면 STATE_LOCKED로 요청 전체를 거절한다', async () => {
    const { service, tx } = fixture({ hold101: 'PENDING' });

    await expect(service.replaceWithin(tx, 91, body([
      line({ countedQty: 9, varianceReasonCode: 'COUNT_ERROR' }),
    ]), { appUserId: 71 })).rejects.toMatchObject({
      status: 400,
      response: { errors: [expect.objectContaining({
        field: 'lines.0.countedQty', code: 'STATE_LOCKED', message: expect.stringContaining('A-21 · L-31'),
      })] },
    });
    expect(tx.inventory_count_line.update).not.toHaveBeenCalled();
    expect(tx.inventory_count_line.updateMany).not.toHaveBeenCalled();
    expect(tx.inventory_count.updateMany).not.toHaveBeenCalled();
  });

  it('사유만 바꿔도 거절한다', async () => {
    const { service, tx } = fixture({ hold101: 'PENDING' });
    mockOf(tx.code_value.findMany).mockResolvedValue([
      { code: 'COUNT_ERROR', code_group: { group_code: 'VARIANCE_REASON' } },
      { code: 'MISPLACED', code_group: { group_code: 'VARIANCE_REASON' } },
    ]);

    await expect(service.replaceWithin(tx, 91, body([
      line({ countedQty: 8, varianceReasonCode: 'MISPLACED' }),
    ]), { appUserId: 71 })).rejects.toMatchObject({
      status: 400,
      response: { errors: [expect.objectContaining({
        field: 'lines.0.varianceReasonCode', code: 'STATE_LOCKED',
        message: expect.stringContaining('차이 사유를 바꿀 수 없습니다'),
      })] },
    });
    expect(tx.inventory_count_line.update).not.toHaveBeenCalled();
  });

  it('같은 수량에 사유를 생략하고 계수 시각만 새로 보내면 저장된 사유 유지로 보고 통과한다', async () => {
    const { service, tx } = fixture({ hold101: 'PENDING' });

    await expect(service.replaceWithin(tx, 91, body([
      line({ countedQty: 8, varianceReasonCode: undefined, countedAt: LATER }),
    ]), { appUserId: 71 })).resolves.toEqual(RESPONSE);
    const updated = mockOf(tx.inventory_count_line.update).mock.calls
      .map(([arg]) => (arg as { where: { inventory_count_line_id: bigint } }).where.inventory_count_line_id);
    expect(updated).toEqual([]);
  });

  it('그 줄을 빼고 보내 미실사로 되돌리려 하면 거절한다', async () => {
    const { service, tx } = fixture({ hold101: 'PENDING' });

    await expect(service.replaceWithin(tx, 91, body([]), { appUserId: 71 })).rejects.toMatchObject({
      status: 400,
      response: { errors: [expect.objectContaining({ field: 'lines', code: 'STATE_LOCKED' })] },
    });
    expect(tx.inventory_count_line.updateMany).not.toHaveBeenCalled();
  });
});

type Hold = 'PENDING' | 'APPROVED' | 'REJECTED' | 'DRAFT' | 'POSTED';

describe('조정 상태별 다시 세기 (omf-all-around#451)', () => {
  // 101: 장부 10 · 센 수량 8 · 차이 -2 로 조정이 걸렸다. 반영됐으면 지금 재고는 8 이다.
  const LATER = '2026-09-09T05:00:00.000Z';
  const recount = (countedQty: number, varianceReasonCode?: string) =>
    body([line({ countedQty, varianceReasonCode, countedAt: LATER })]);

  it.each([['PENDING'], ['POSTED']] as const)(
    '줄 상태를 읽은 뒤 전표가 %s 로 바뀌었으면 전표를 잠그고 다시 보아 수량을 맞추지 않는다',
    async (raced) => {
      const { service, tx, events } = fixture({ hold101: 'DRAFT', liveQty101: 10, raced });

      await expect(service.replaceWithin(tx, 91, recount(9, 'COUNT_ERROR'), { appUserId: 71 })).rejects.toMatchObject({
        status: 400,
        response: { errors: [expect.objectContaining({
          field: 'lines', code: 'STATE_LOCKED', message: expect.stringContaining('IA-501'),
        })] },
      });
      expect(events).toContain('realign-lock');
      expect(tx.inventory_adjustment_line.update).not.toHaveBeenCalled();
      expect(tx.inventory_adjustment.update).not.toHaveBeenCalled();
    },
  );

  it('승인됐지만 반영 전이면 결재 중과 같이 잠근다', async () => {
    const { service, tx } = fixture({ hold101: 'APPROVED' });

    await expect(service.replaceWithin(tx, 91, recount(9, 'COUNT_ERROR'), { appUserId: 71 })).rejects.toMatchObject({
      status: 400,
      response: { errors: [expect.objectContaining({ field: 'lines.0.countedQty', code: 'STATE_LOCKED' })] },
    });
    expect(tx.inventory_count_line.update).not.toHaveBeenCalled();
  });

  it('다시 센 줄만 서버 계수 시각(updated_at)을 DB 시계로 올린다 — 사유만 고친 줄은 올리지 않는다', async () => {
    const recounted = fixture({ hold101: 'POSTED', liveQty101: 8 });
    await recounted.service.replaceWithin(recounted.tx, 91, recount(9, 'COUNT_ERROR'), { appUserId: 71 });
    const stamped = (tx: { $executeRaw: unknown }): bigint[] => mockOf(tx.$executeRaw).mock.calls
      .filter(([strings]) => (strings as TemplateStringsArray).join('?').includes('SET updated_at = clock_timestamp()'))
      .flatMap(([, lineIds]) => lineIds as bigint[]);
    expect(stamped(recounted.tx)).toContain(101n);

    const reasonOnly = fixture({ counted101: true });
    mockOf(reasonOnly.tx.code_value.findMany).mockResolvedValue([
      { code: 'COUNT_ERROR', code_group: { group_code: 'VARIANCE_REASON' } },
      { code: 'MISPLACED', code_group: { group_code: 'VARIANCE_REASON' } },
    ]);
    await reasonOnly.service.replaceWithin(reasonOnly.tx, 91, body([
      line({ countedQty: 8, varianceReasonCode: 'MISPLACED', countedAt: NOW.toISOString() }),
    ]), { appUserId: 71 });
    expect(mockOf(reasonOnly.tx.inventory_count_line.update)).toHaveBeenCalled();
    expect(stamped(reasonOnly.tx)).not.toContain(101n);
  });

  it('반영된 조정은 줄을 잡지 않는다 — 장부를 지금 재고로 다시 읽고 전표는 건드리지 않는다', async () => {
    const { service, tx } = fixture({ hold101: 'POSTED', liveQty101: 8 });

    await service.replaceWithin(tx, 91, recount(9, 'COUNT_ERROR'), { appUserId: 71 });

    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(expect.objectContaining({
      where: { inventory_count_line_id: 101n },
      data: expect.objectContaining({
        system_qty: new Prisma.Decimal(8), counted_qty: new Prisma.Decimal(9), counted_at: new Date(LATER),
      }),
    }));
    expect(tx.inventory_adjustment_line.update).not.toHaveBeenCalled();
    expect(tx.inventory_adjustment.update).not.toHaveBeenCalled();
  });

  it('반려된 등록 전표도 결재 전과 같이 다시 센 차이로 조정 수량을 맞춘다 — 그 수량으로 다시 상신한다', async () => {
    const { service, tx } = fixture({ hold101: 'REJECTED', liveQty101: 10 });

    await service.replaceWithin(tx, 91, recount(7, 'COUNT_ERROR'), { appUserId: 71 });

    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(expect.objectContaining({
      where: { inventory_count_line_id: 101n },
      data: expect.objectContaining({ counted_qty: new Prisma.Decimal(7) }),
    }));
    expect(mockOf(tx.inventory_adjustment_line.update)).toHaveBeenCalledWith({
      where: { inventory_adjustment_line_id: 601n },
      data: { adjustment_qty: new Prisma.Decimal(-3) },
    });
    expect(mockOf(tx.inventory_adjustment.update)).toHaveBeenCalledWith({
      where: { inventory_adjustment_id: 501n },
      data: { version_no: { increment: 1 } },
    });
  });

  it('결재 전 등록 전표는 다시 센 차이로 조정 수량을 맞추고 전표 버전을 올린다', async () => {
    const { service, tx } = fixture({ hold101: 'DRAFT', liveQty101: 10 });

    await service.replaceWithin(tx, 91, recount(7, 'COUNT_ERROR'), { appUserId: 71 });

    expect(mockOf(tx.inventory_count_line.update)).toHaveBeenCalledWith(expect.objectContaining({
      where: { inventory_count_line_id: 101n },
      data: expect.objectContaining({ system_qty: new Prisma.Decimal(10), counted_qty: new Prisma.Decimal(7) }),
    }));
    expect(mockOf(tx.inventory_adjustment_line.update)).toHaveBeenCalledWith({
      where: { inventory_adjustment_line_id: 601n },
      data: { adjustment_qty: new Prisma.Decimal(-3) },
    });
    expect(tx.inventory_adjustment_line.deleteMany).not.toHaveBeenCalled();
    expect(mockOf(tx.inventory_adjustment.update)).toHaveBeenCalledWith({
      where: { inventory_adjustment_id: 501n },
      data: { version_no: { increment: 1 } },
    });
  });

  it('결재 전 등록 전표는 다시 센 차이가 0 이면 그 줄을 전표에서 뺀다', async () => {
    const { service, tx } = fixture({ hold101: 'DRAFT', liveQty101: 10 });

    await service.replaceWithin(tx, 91, recount(10), { appUserId: 71 });

    expect(mockOf(tx.inventory_adjustment_line.deleteMany)).toHaveBeenCalledWith({
      where: { inventory_adjustment_line_id: { in: [601n] } },
    });
    expect(tx.inventory_adjustment_line.update).not.toHaveBeenCalled();
    // 마지막 줄이 빠져 빈 전표가 되면 같은 트랜잭션에서 시스템 취소한다(omf-all-around#451).
    expect(mockOf(tx.inventory_adjustment.update)).toHaveBeenCalledWith({
      where: { inventory_adjustment_id: 501n },
      data: { version_no: { increment: 1 }, status_code: 'CANCELLED' },
    });
  });

  it('반려 전표도 마지막 줄이 빠지면 취소완료로 닫는다 — 빈 전표를 남기지 않는다', async () => {
    const { service, tx } = fixture({ hold101: 'REJECTED', liveQty101: 10 });

    await service.replaceWithin(tx, 91, recount(10), { appUserId: 71 });

    expect(mockOf(tx.inventory_adjustment.update)).toHaveBeenCalledWith({
      where: { inventory_adjustment_id: 501n },
      data: { version_no: { increment: 1 }, status_code: 'CANCELLED' },
    });
  });

  it('결재 전 등록 전표가 잡은 줄도 빼고 보내 미실사로 되돌릴 수는 없다', async () => {
    const { service, tx } = fixture({ hold101: 'DRAFT' });

    await expect(service.replaceWithin(tx, 91, body([]), { appUserId: 71 })).rejects.toMatchObject({
      status: 400,
      response: { errors: [expect.objectContaining({ field: 'lines', code: 'STATE_LOCKED' })] },
    });
  });

  it('결재 전 등록 전표라도 같은 값의 재전송이면 전표를 건드리지 않는다', async () => {
    const { service, tx } = fixture({ hold101: 'DRAFT' });

    await service.replaceWithin(tx, 91, body([line({ countedQty: 8, varianceReasonCode: 'COUNT_ERROR' })]), { appUserId: 71 });

    expect(tx.inventory_count_line.update).not.toHaveBeenCalled();
    expect(tx.inventory_adjustment.update).not.toHaveBeenCalled();
  });
});

function body(lines: InventoryCountLineReplace['lines']): InventoryCountLineReplace {
  return {
    locationId: 11,
    businessDate: '2026-09-09',
    occurredAt: NOW.toISOString(),
    lines,
  };
}

function line(
  overrides: Partial<InventoryCountLineReplace['lines'][number]> = {},
): InventoryCountLineReplace['lines'][number] {
  return {
    inventoryCountLineId: 101,
    locationId: 11,
    itemId: 21,
    lotId: 31,
    countedQty: 10,
    uomId: 41,
    countedAt: NOW.toISOString(),
    ...overrides,
  };
}

function fixture(options: {
  plannedElsewhere?: boolean;
  lifecycle?: string | null; type?: string; handled?: readonly string[]; stock?: readonly bigint[];
  statusCode?: string; snapshotQty?: number | null; blindCount?: boolean; hold101?: Hold;
  uomScale?: number; liveQty101?: number; counted101?: boolean;
  /** 줄 상태를 읽은 뒤 맞추기 직전 그 전표가 바뀌었다(경합). */
  raced?: 'PENDING' | 'POSTED';
} = {}): {
  service: InventoryCountUpdateService;
  tx: Prisma.TransactionClient;
  queries: jest.Mocked<InventoryCountQueryService>;
  events: string[];
} {
  const events: string[] = [];
  const hold = options.hold101;
  let removedLines = false;
  const existing = [
    hold !== undefined
      ? { ...existingLine(101n, 1, 21n, 31n, 10), counted: true, counted_qty: new Prisma.Decimal(8),
          variance_qty: new Prisma.Decimal(-2), variance_reason_code: 'COUNT_ERROR' }
      : options.counted101 === true
        ? { ...existingLine(101n, 1, 21n, 31n, 10), counted: true, counted_qty: new Prisma.Decimal(8),
            counted_at: NOW, variance_reason_code: 'COUNT_ERROR' }
        : existingLine(101n, 1, 21n, 31n, 10),
    existingLine(102n, 2, 21n, 31n, 7),
  ];
  const tx = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('FOR UPDATE OF a')) {
        events.push('adjustment-lock');
        return [];
      }
      if (sql.includes('SELECT inventory_adjustment_no, status_code')) {
        events.push('realign-lock');
        return [{ inventory_adjustment_no: 'IA-501', status_code: options.raced === 'POSTED' ? 'POSTED' : 'REGISTERED' }];
      }
      if (sql.includes('FROM inventory.inventory_count\n')) {
        events.push('lock');
        return [
          {
            inventory_count_id: 91n,
            warehouse_id: 51n,
            blind_count: options.blindCount ?? false,
            status_code: options.statusCode ?? 'PLANNED',
            version_no: 4,
          },
        ];
      }
      events.push('snapshot');
      if (options.snapshotQty === null) return [];
      return options.snapshotQty === undefined
        ? [
            { location_id: 11n, item_id: 21n, lot_id: 31n, uom_id: 41n, system_qty: new Prisma.Decimal(options.liveQty101 ?? 10) },
            { location_id: 11n, item_id: 22n, lot_id: 32n, uom_id: 41n, system_qty: new Prisma.Decimal(5) },
          ]
        : [
            {
              location_id: 11n,
              item_id: 22n,
              lot_id: 32n,
              uom_id: 41n,
              system_qty: new Prisma.Decimal(options.snapshotQty),
            },
          ];
    }),
    // 센 줄은 한 문장(jsonb 묶음)으로 쓴다 — 단언이 「어느 줄에 무슨 값을 쓰는가」를 줄마다 보게 `update` 호출로 풀어 준다.
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, payload: unknown): Promise<number> => {
      if (!strings.join('?').includes('jsonb_to_recordset')) return 1;
      const rows = JSON.parse(payload as string) as (Record<string, string> & Record<'variance_reason_code' | 'counted_by' | 'counted_worker_id', string | null>)[];
      for (const row of rows) {
        await tx.inventory_count_line.update({
          where: { inventory_count_line_id: BigInt(row.id) },
          data: {
            system_qty: new Prisma.Decimal(row.system_qty),
            counted_qty: new Prisma.Decimal(row.counted_qty),
            variance_reason_code: row.variance_reason_code,
            counted_by: row.counted_by === null ? null : BigInt(row.counted_by),
            counted_worker_id: row.counted_worker_id === null ? null : BigInt(row.counted_worker_id),
            counted_at: new Date(row.counted_at),
            counted: true,
          },
        });
      }
      return rows.length;
    }),
    location: { findUnique: jest.fn().mockResolvedValue({ warehouse_id: 51n }) },
    worker: { findUnique: jest.fn().mockResolvedValue({ worker_id: 8n, app_user_id: 81n }),
      findFirst: jest.fn().mockResolvedValue({ worker_id: 8n }) },
    terminal: { findFirst: jest.fn().mockResolvedValue({ terminal_id: 7n }) },
    audit_event: { create: jest.fn().mockResolvedValue({}) },
    warehouse: { findUniqueOrThrow: jest.fn().mockResolvedValue({
      warehouse_type_code: options.type ?? 'MATERIAL', handled_item_type_codes: options.handled ?? [],
    }) },
    inventory_balance: { findMany: jest.fn().mockResolvedValue(
      (options.stock ?? [51n]).map(warehouse_id => ({ lot_id: 32n, warehouse_id, location_id: 12n })),
    ) },
    item: {
      findMany: jest.fn().mockResolvedValue([21n, 22n].map(item_id => ({ item_id, item_type_code: 'RAW_MATERIAL' }))),
    },
    lot: {
      findMany: jest.fn().mockResolvedValue([
        { lot_id: 31n, item_id: 21n, lifecycle_status_code: options.lifecycle },
        { lot_id: 32n, item_id: 22n, lifecycle_status_code: options.lifecycle },
      ]),
    },
    uom: { findMany: jest.fn().mockResolvedValue([
      { uom_id: 41n, uom_code: options.uomScale === undefined ? 'KG' : 'EA', decimal_scale: options.uomScale ?? 6 },
    ]) },
    code_value: {
      findMany: jest.fn().mockResolvedValue([
        { code: 'COUNT_ERROR', code_group: { group_code: 'VARIANCE_REASON' } },
      ]),
    },
    inventory_count_line: {
      findMany: jest.fn(async ({ where }: { where: { location_id?: bigint } }) =>
        where.location_id !== undefined ? existing : options.plannedElsewhere ? [{ lot_id: 32n }] : []),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
      aggregate: jest.fn().mockResolvedValue({ _max: { line_no: 7 } }),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inventory_count: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    inventory_adjustment_line: {
      // 실사 줄을 잡은 조정 찾기(등록 상태만) · 전표 줄 읽기(재맞춤) 두 갈래다.
      findMany: jest.fn(async (args: { where: { inventory_adjustment_id?: bigint } }) => {
        if (args.where.inventory_adjustment_id !== undefined) {
          return [{ inventory_adjustment_line_id: 601n, inventory_count_line_id: 101n }];
        }
        return hold === undefined || hold === 'POSTED' ? [] : [{
          inventory_count_line_id: 101n, inventory_adjustment_id: 501n,
          inventory_adjustment: { inventory_adjustment_no: 'IA-501' },
          item: { item_code: 'A-21' }, lot: { lot_no: 'L-31' },
        }];
      }),
      update: jest.fn().mockResolvedValue({}),
      // 전표에 줄이 하나뿐이다 — 그 줄을 빼면 남은 줄이 0 이다.
      deleteMany: jest.fn(async () => {
        removedLines = true;
        return { count: 1 };
      }),
      count: jest.fn(async () => (removedLines ? 0 : 1)),
    },
    approval_request: {
      findMany: jest.fn().mockResolvedValue(hold === undefined || hold === 'POSTED' || hold === 'DRAFT'
        ? [] : [{ target_id: 501n, status_code: hold }]),
      findFirst: jest.fn().mockResolvedValue(options.raced === 'PENDING' ? { approval_request_id: 9n } : null),
    },
    inventory_adjustment: { update: jest.fn().mockResolvedValue({}) },
  } as unknown as Prisma.TransactionClient;
  const queries = {
    linesWithin: jest.fn().mockResolvedValue(RESPONSE),
  } as unknown as jest.Mocked<InventoryCountQueryService>;
  return { service: new InventoryCountUpdateService(queries, new DocumentStateService()), tx, queries, events };
}

function existingLine(
  id: bigint,
  lineNo: number,
  itemId: bigint,
  lotId: bigint,
  systemQty: number,
): Prisma.inventory_count_lineGetPayload<object> {
  return {
    inventory_count_line_id: id,
    inventory_count_id: 91n,
    line_no: lineNo,
    location_id: 11n,
    item_id: itemId,
    lot_id: lotId,
    system_qty: new Prisma.Decimal(systemQty),
    counted_qty: new Prisma.Decimal(0),
    variance_qty: new Prisma.Decimal(-systemQty),
    uom_id: 41n,
    variance_reason_code: null,
    counted_by: null,
    counted_worker_id: null,
    counted_at: NOW,
    counted: false,
    created_at: NOW,
    created_by: null,
    updated_at: NOW,
  };
}

function mockOf(value: unknown): jest.Mock {
  return value as jest.Mock;
}
