import { NotFoundException } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';
import { LotImpactService } from './lot-impact.service';

/** omf-all-around#108 — 자재 LOT → 생산 LOT(장부 P-52) · 계보 기준(#166 · P-107). */
describe('LotImpactService', () => {
  /** 최종 마감 줄(피처 017) — 기본은 모든 W/O 가 배포 전 마감(LEGACY · 지금 규칙 그대로). `method=null` 이면 최종 마감 전. */
  /** `related` = 계보 줄 [투입 LOT, 생산 LOT] — 투입 LOT 번호는 `M-<id>`, 5 가 아닌 투입 LOT 은 5 의 분할 자손이다. */
  const service = (consumptions: unknown[], lots: unknown[], exists = true, traced: bigint[] = [], related: [bigint, bigint][] = [], method: string | null = 'LEGACY') => {
    const lotFindMany = jest.fn().mockResolvedValue(lots);
    const relationFindMany = jest.fn((args: { where: { source_lot_id?: bigint } }) =>
      Promise.resolve(
        args.where.source_lot_id === undefined
          ? traced.map((source_id) => ({ lot_lot_relation_target_lot_idTolot: { source_id } }))
          : related.map(([source_lot_id, target_lot_id]) => ({
              source_lot_id, target_lot_id, lot_lot_relation_source_lot_idTolot: { lot_no: `M-${String(source_lot_id)}` },
              source_event_type_code: 'PRODUCTION_RESULT', source_event_id: 1n, lot_lot_relation_target_lot_idTolot: { source_id: traced[0] },
            })),
      ),
    );
    const prisma = {
      // 가족(피처 008) = 자기 + 계보 줄에 나온 분할 자손.
      $queryRaw: jest.fn().mockResolvedValue([...new Set([5n, ...related.map(([source]) => source)])].map((lot_id) => ({ lot_id }))),
      lot_relation: { findMany: relationFindMany },
      lot: { findUnique: jest.fn().mockResolvedValue(exists ? { lot_id: 5n } : null), findMany: lotFindMany },
      material_consumption: { findMany: jest.fn().mockResolvedValue(consumptions) },
      work_order_final_close: { findMany: jest.fn((args: { where: { work_order_id: { in: bigint[] } } }) =>
        Promise.resolve(method === null ? [] : args.where.work_order_id.in.map((work_order_id) => ({ work_order_id, method_code: method })))) },
    } as unknown as PrismaService;
    return { impacts: new LotImpactService(prisma), lotFindMany };
  };

  it('투입된 작업지시의 생산 LOT 전부를 추정으로 낸다', async () => {
    const { impacts, lotFindMany } = service(
      [{ work_order: { work_order_id: 41n, work_order_no: 'WO-41' } }],
      [{ lot_id: 90n, lot_no: 'P-90', item_id: 7n, status_code: 'NORMAL', source_id: 41n }],
    );
    await expect(impacts.affectedProductionLots(5)).resolves.toEqual({
      basis: 'WORK_ORDER_ESTIMATE',
      workOrders: [{ workOrderId: 41, workOrderNo: 'WO-41' }],
      items: [{ lotId: 90, lotNo: 'P-90', itemId: 7, statusCode: 'NORMAL', workOrderId: 41, workOrderNo: 'WO-41', sourceLots: [] }],
    });
    expect(lotFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        source_type_code: 'WORK_ORDER',
        OR: [{ source_id: { in: [41n] } }, { lot_id: { in: [] } }],
      },
    }));
  });

  it('Q4·FR-005 최종 마감 전 W/O 는 생산 LOT 을 내지 않는다 · Q6 최종 마감 W/O 는 매칭 줄만(FINAL_CLOSE_ESTIMATE)', async () => {
    const open = service([{ work_order: { work_order_id: 41n, work_order_no: 'WO-41' } }], [], true, [], [], null);
    await expect(open.impacts.affectedProductionLots(5)).resolves.toMatchObject({ items: [] });
    expect(open.lotFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { source_type_code: 'WORK_ORDER', OR: [{ source_id: { in: [] } }, { lot_id: { in: [] } }] },
    }));
    const final = service([{ work_order: { work_order_id: 41n, work_order_no: 'WO-41' } }], [], true, [41n], [[5n, 90n]], 'MANUAL');
    await expect(final.impacts.affectedProductionLots(5)).resolves.toMatchObject({ basis: 'FINAL_CLOSE_ESTIMATE' });
    expect(final.lotFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { source_type_code: 'WORK_ORDER', OR: [{ source_id: { in: [] } }, { lot_id: { in: [90n] } }] },
    }));
  });

  it('계보가 있는 작업지시는 이어진 생산 LOT 만 낸다(#166)', async () => {
    const { impacts, lotFindMany } = service(
      [{ work_order: { work_order_id: 41n, work_order_no: 'WO-41' } }],
      [{ lot_id: 90n, lot_no: 'P-90', item_id: 7n, status_code: 'NORMAL', source_id: 41n }],
      true,
      [41n],
      [[5n, 90n]],
    );
    await expect(impacts.affectedProductionLots(5)).resolves.toMatchObject({ basis: 'LOT_GENEALOGY_ESTIMATE' });
    expect(lotFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        source_type_code: 'WORK_ORDER',
        OR: [{ source_id: { in: [] } }, { lot_id: { in: [90n] } }],
      },
    }));
  });

  it('계보로 이은 줄에는 투입 LOT(자신·분할 자손)을 싣고, 계보 없는 W/O 줄은 빈 목록이다', async () => {
    const { impacts } = service(
      [{ work_order: { work_order_id: 41n, work_order_no: 'WO-41' } }, { work_order: { work_order_id: 42n, work_order_no: 'WO-42' } }],
      [
        { lot_id: 80n, lot_no: 'P-80', item_id: 7n, status_code: 'NORMAL', source_id: 41n },
        { lot_id: 91n, lot_no: 'P-91', item_id: 7n, status_code: 'NORMAL', source_id: 42n },
        { lot_id: 92n, lot_no: 'P-92', item_id: 7n, status_code: 'NORMAL', source_id: 42n },
      ],
      true,
      [42n],
      [[6n, 91n], [5n, 92n], [6n, 92n]],
    );
    const { items } = await impacts.affectedProductionLots(5);
    expect(items.map((row) => [row.lotNo, row.sourceLots])).toEqual([
      ['P-80', []],
      ['P-91', [{ lotId: 6, lotNo: 'M-6' }]],
      ['P-92', [{ lotId: 5, lotNo: 'M-5' }, { lotId: 6, lotNo: 'M-6' }]],
    ]);
  });

  it('투입 기록이 없으면 빈 범위다 — 생산 LOT 을 묻지 않는다', async () => {
    const { impacts, lotFindMany } = service([], []);
    await expect(impacts.affectedProductionLots(5)).resolves.toMatchObject({ workOrders: [], items: [] });
    expect(lotFindMany).not.toHaveBeenCalled();
  });

  it('없는 LOT 은 404', async () => {
    await expect(service([], [], false).impacts.affectedProductionLots(5)).rejects.toBeInstanceOf(NotFoundException);
  });
});
