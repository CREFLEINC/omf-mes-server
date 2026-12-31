import { DocumentStateService } from '../../core/document-state';
import { MaterialIssueReleaser } from '../../core/material-issue/release-request';
import { NumberingService } from '../../core/numbering';
import { PickingHandoverNotifier } from '../../core/picking';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { ReleaseMaterialRequest } from './release-material-request';
import { RELEASED_WORK_ORDERS, misplacedLines, moveMisplacedLines } from '../../production/work-order/request-line-mover';

/** 이미 배포한 W/O 의 자재 요청 정리 — `src/cli/request-released-work-orders.ts` 가 부른다. W/O 하나가 실패해도 나머지는 한다. */
export class ReleasedWorkOrderRequests {
  private readonly releaser: MaterialIssueReleaser;
  private readonly requests: ReleaseMaterialRequest;

  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly documentState: DocumentStateService,
    pickingNotices: PickingHandoverNotifier,
  ) {
    this.releaser = new MaterialIssueReleaser(documentState, pickingNotices);
    this.requests = new ReleaseMaterialRequest(prisma, numbering, documentState, pickingNotices);
  }

  /** 읽기만 한다. 요청할 양은 옮긴 뒤의 부족이라 여기서 정할 수 없다. */
  async plan(plantId: bigint) {
    const [moves, orders] = await Promise.all([misplacedLines(this.prisma, plantId), this.workOrders(plantId)]);
    return { moves, workOrderNos: orders.map((row) => row.work_order_no) };
  }

  /** 모두 옮긴 «뒤»에 요청한다 — 옮기기 전에 세면 부족이 잘못된 생산 창고로 잡힌다. */
  async apply(plantId: bigint, now: Date = new Date()): Promise<{ movedLines: number; requestNos: string[]; failures: string[] }> {
    const plant = await this.prisma.plant.findUniqueOrThrow({ where: { plant_id: plantId }, select: { timezone_code: true } });
    const today = localDate(now, plant.timezone_code);
    const result = { movedLines: 0, requestNos: [] as string[], failures: [] as string[] };
    const orders = await this.workOrders(plantId);
    const misplaced = await misplacedLines(this.prisma, plantId);
    const failed = new Set<bigint>();
    const attempt = (order: (typeof orders)[number], run: () => Promise<void>) => run().catch((error: unknown) => {
      failed.add(order.work_order_id);
      result.failures.push(`${order.work_order_no}: ${error instanceof Error ? error.message : String(error)}`);
    });
    for (const order of orders) {
      const targets = new Set(misplaced.filter((line) => line.workOrderId === order.work_order_id).map((line) => line.toWarehouseId)).size;
      if (targets === 0) continue;
      await attempt(order, async () => {
        const requestNos = await this.numbering.nextMany('MATERIAL_ISSUE_REQUEST', plantId, today, targets);
        const pickingNos = await this.numbering.nextMany('PICKING_ORDER', plantId, today, targets);
        const input = { plantId, workOrderId: order.work_order_id, requestNos, pickingNos, now };
        result.movedLines += (await this.prisma.$transaction((tx) => moveMisplacedLines(tx, this.documentState, this.releaser, input))).length;
      });
    }
    for (const order of orders.filter((row) => !failed.has(row.work_order_id))) {
      await attempt(order, async () => void result.requestNos.push(...(await this.requests.requestFor(order.work_order_id, now))));
    }
    return result;
  }

  private workOrders(plantId: bigint) {
    return this.prisma.work_order.findMany({
      where: { status_code: { in: RELEASED_WORK_ORDERS }, production_plan: { production_order: { plant_id: plantId } } },
      select: { work_order_id: true, work_order_no: true },
      orderBy: [{ planned_start_at: 'asc' }, { work_order_id: 'asc' }],
    });
  }
}
