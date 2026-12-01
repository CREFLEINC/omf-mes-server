import { PrismaService } from '../../prisma/prisma.service';
import type { TerminalContext } from '../../auth/terminal-context';
import { WorkOrderQueryService } from './work-order-query.service';

describe('POP work-order list scope', () => {
  const terminal: TerminalContext = {
    terminalId: 7n, terminalCode: 'POP-7', plantId: 3n, terminalTypeCode: 'POP', equipmentId: 5n,
  };

  it('일반 목록은 같은 공장에서 작업 시작·자재 투입·실적 입력 중 하나라도 허용된 공정으로 좁힌다', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const prisma = {
      terminal_process: { findMany: jest.fn().mockResolvedValue([{ process_id: 13n }, { process_id: 17n }]) },
      $transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ work_order: { findMany, count } })),
      integration_message: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const service = new WorkOrderQueryService(prisma);
    await service.list({ open: true, withProgress: false, page: 1, size: 20 }, terminal);
    expect(prisma.terminal_process.findMany).toHaveBeenCalledWith({
      where: {
        terminal_id: 7n,
        OR: [{ can_start_work: true }, { can_input_material: true }, { can_input_result: true }],
      },
      select: { process_id: true },
    });
    expect(findMany.mock.calls[0][0].where).toEqual({ AND: [
      { AND: [{ released_at: { not: null }, completed_at: null, closed_at: null,
        NOT: { status_code: 'CANCELLED' } }] },
      { OR: [
        { production_line: { plant_id: 3n } },
        { production_line_id: null, production_plan: { production_order: { plant_id: 3n } } },
      ] },
      { routing_operation: { process_id: { in: [13n, 17n] } } },
    ] });
  });

  it('재작업 목록은 실적 입력이 켜진 공정으로 좁힌다 — 재작업 실적 화면의 기능 플래그다', async () => {
    const prisma = {
      terminal_process: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) =>
        work({ work_order: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) } })),
      integration_message: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    await new WorkOrderQueryService(prisma).list({ workOrderTypeCode: 'REWORK', statusCode: 'PLANNED', withProgress: false }, terminal);

    expect(prisma.terminal_process.findMany).toHaveBeenCalledWith({
      where: { terminal_id: 7n, can_input_result: true }, select: { process_id: true },
    });
  });
});
