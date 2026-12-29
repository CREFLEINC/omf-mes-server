import { INestApplication } from '@nestjs/common';

import { LotRegistryService, PRODUCTION_LOT_TYPE, WIP_LOT_TYPE, nextMesLotNos, slotQtys } from '../../src/core/lot';
import { isLastOperation } from '../../src/core/work-order';
import { PrismaService } from '../../src/prisma/prisma.service';

/**
 * 배포가 생산 LOT 을 미리 만들던 때(2026-12-29 전)에 배포한 W/O 처럼 대기 LOT 을 채운다 — 그 W/O 는 LOT 을 그대로 쓴다.
 * 이미 LOT 이 있거나(재작업 · 추적 시스템 연동) LOT 크기가 없는 W/O 는 그대로 둔다.
 */
export async function preIssueLots(app: INestApplication, workOrderId: bigint): Promise<void> {
  const prisma = app.get(PrismaService);
  if ((await prisma.lot.count({ where: { source_type_code: 'WORK_ORDER', source_id: workOrderId } })) > 0) return;
  const row = await prisma.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId },
    select: {
      item_id: true, uom_id: true, order_qty: true, lot_size: true, released_at: true, routing_operation: true,
      production_plan: { select: { bom_id: true, bom: { select: { bom_version: true } }, production_order: { select: { plant_id: true } } } },
    },
  });
  const { lot_size: lotSize, production_plan: plan } = row;
  if (lotSize === null || plan === null) return;
  const qtys = slotQtys(row.order_qty, lotSize);
  const plantId = Number(plan.production_order.plant_id);
  await prisma.$transaction(async (tx) => app.get(LotRegistryService).preIssueWithin(tx, {
    workOrderId, plantId, itemId: Number(row.item_id), uomId: Number(row.uom_id), bomId: Number(plan.bom_id), bomVersion: plan.bom.bom_version,
    lotTypeCode: (await isLastOperation(tx, row.routing_operation)) ? PRODUCTION_LOT_TYPE : WIP_LOT_TYPE,
    lotNos: await nextMesLotNos(tx, plantId, (row.released_at ?? new Date()).toISOString().slice(0, 10), qtys.length), qtys,
  }, null));
}
