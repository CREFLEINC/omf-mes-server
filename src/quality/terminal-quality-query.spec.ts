import { PrismaService } from '../prisma/prisma.service';
import { DefectRecordService } from './defect/defect-record.service';
import { InspectionRequestService } from './inspection/inspection-request.service';
import { TerminalQualityReadScope } from './terminal-access/terminal-quality-read-scope';

const scope: TerminalQualityReadScope = { plantId: 3n, terminalId: 7n, terminalTypeCode: 'POP' };

describe('quality query terminal filters', () => {
  it('intersects the POP inspection request list with its mapped process or same-plant OQC on both rows and count', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const shipments = jest.fn().mockResolvedValue([{ shipment_request_id: 31n }]);
    const service = new InspectionRequestService({
      inspection_request: { findMany, count }, shipment_request: { findMany: shipments },
      plant: { findUnique: jest.fn().mockResolvedValue({ business_unit_id: null }) },
    } as unknown as PrismaService);
    await service.list({ workOrderId: 42, pendingOnly: true }, scope);
    const where = findMany.mock.calls[0][0].where;
    expect(count.mock.calls[0][0].where).toEqual(where);
    const [query, terminal] = where.AND;
    expect(query.AND).toContainEqual({ OR: [{ work_order_id: 42 }, { inspection_request_manual: { work_order_id: 42 } }] });
    expect(terminal.OR).toEqual([
      { work_order: {
        production_line: { plant_id: 3n },
        routing_operation: { process: { terminal_process: {
          some: { terminal_id: 7n, can_start_work: true },
        } } },
      } },
      // ⭐ P-04-06 — OQC 의뢰는 W/O 가 없어 공장으로 가른다. 출하지시 대상은 그 공장 지시만.
      { inspection_type_code: 'OQC', OR: [
        { lot: { plant_id: 3n } },
        { target_type_code: 'SHIPMENT_REQUEST', target_id: { in: [31n] } },
      ] },
    ]);
  });

  it('intersects MOBILE defect records with LOT ownership while preserving the scanned LOT and date range', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const service = new DefectRecordService({ defect_record: { findMany, count } } as unknown as PrismaService);
    await service.list({ lotId: 6, detectedFrom: '2026-09-01T00:00:00Z', detectedTo: '2026-09-13T00:00:00Z' },
      { ...scope, terminalTypeCode: 'MOBILE' });
    const where = findMany.mock.calls[0][0].where;
    expect(count.mock.calls[0][0].where).toEqual(where);
    expect(where.AND).toContainEqual({ lot: { plant_id: 3n } });
    expect(where.lot_id).toBe(6);
    expect(where.detected_at).toEqual({
      gte: new Date('2026-09-01T00:00:00Z'), lt: new Date('2026-09-13T00:00:00Z'),
    });
  });

  it('단말 범위(LOT 의 공장)와 품목 조건(LOT 의 품목)이 같은 lot 키라도 둘 다 걸린다', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const count = jest.fn().mockResolvedValue(0);
    const service = new DefectRecordService({ defect_record: { findMany, count } } as unknown as PrismaService);
    await service.list({ itemId: 9, detectedFrom: '2026-09-01T00:00:00Z', detectedTo: '2026-09-13T00:00:00Z' }, scope);
    const where = findMany.mock.calls[0][0].where;
    expect(where.lot).toEqual({ item_id: 9 });
    expect(where.AND).toContainEqual({ lot: { plant_id: 3n } });
  });
});
