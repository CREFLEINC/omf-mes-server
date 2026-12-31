/**
 * 이미 배포한 W/O 의 자재 요청 정리(사용자 결정 2026-12-26) — 공장 하나를 한 번 정리하고 끝난다. 생산 창고의 「담는 자재 유형」을 정한 뒤 돌린다.
 * ① 잘못 잡힌 생산 창고에서 나갈 요청 줄을 맞는 창고의 요청으로 옮긴다. ② 그 뒤 모자란 자재를 자재창고에 요청한다(지금 배포하면 하는 일).
 *
 *   node dist/cli/request-released-work-orders.js <공장 코드> [--apply]
 * `--apply` 가 없으면 옮길 줄과 다시 볼 W/O 만 보여 준다. 다시 돌려도 같은 양을 또 요청하지 않는다.
 */
import { DocumentStateService } from '../core/document-state';
import { NotificationEmitter } from '../core/notification';
import { NumberingService } from '../core/numbering';
import { PickingHandoverNotifier } from '../core/picking';
import { PrismaService } from '../prisma/prisma.service';
import { ReleasedWorkOrderRequests } from '../logistics/material-readiness/released-work-order-requests';

async function main(): Promise<void> {
  const [plantCode, flag] = process.argv.slice(2);
  if (plantCode === undefined || (flag !== undefined && flag !== '--apply')) throw new Error('사용법: request-released-work-orders <공장 코드> [--apply]');
  const prisma = new PrismaService();
  try {
    const service = new ReleasedWorkOrderRequests(prisma, new NumberingService(prisma), new DocumentStateService(), new PickingHandoverNotifier(new NotificationEmitter()));
    const plant = await prisma.plant.findFirstOrThrow({ where: { plant_code: plantCode }, select: { plant_id: true } });
    const plan = await service.plan(plant.plant_id);
    print(`옮길 요청 줄 ${plan.moves.length}건`);
    for (const move of plan.moves) print(`  ${move.workOrderNo} · ${move.issueRequestNo} · ${move.itemCode} · ${move.qty} · ${move.from} → ${move.to}`);
    print(`모자란 자재를 다시 볼 W/O ${plan.workOrderNos.length}건: ${plan.workOrderNos.join(', ')}`);
    if (flag === undefined) return;
    const done = await service.apply(plant.plant_id);
    print(`옮긴 줄 ${done.movedLines}건 · 자재창고에 낸 요청 ${done.requestNos.length}건: ${done.requestNos.join(', ')}`);
    for (const failure of done.failures) print(`실패 — ${failure}`);
    if (done.failures.length > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

const print = (line: string) => process.stdout.write(`${line}\n`);
main().catch((error: unknown) => {
  print(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
