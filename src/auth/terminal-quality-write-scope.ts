import { HttpStatus } from '@nestjs/common';
import type { Request } from 'express';

import { ContractException, ERROR_CODE } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import type { TerminalContext } from './terminal-context';
import { terminalInspectionRequestWhere } from './terminal-quality-read-scope';

/** 생산 창고 OQC 판정 취소(P-04-11 · 사용자 결정 2026-12-25). */
const LOT_OQC_CANCEL = 'POST /quality/lot-oqc-inspections/{inspectionResultId}:cancel';
/** 창고 PDA 보류 등록 취소(사용자 결정 2026-12-25). */
const LOT_HOLD_CANCEL = 'POST /quality/lot-holds/{lotHoldId}:cancel';

export const TERMINAL_QUALITY_WRITE_OPERATIONS: Readonly<Record<string, readonly ('POP' | 'MOBILE')[]>> = {
  'POST /quality/inspection-results': ['POP'],
  // ⭐ P-02-14 자재 불량 등록(장부 P-52) — 기록과, 고르면 그 LOT 의 보류.
  'POST /quality/defect-records': ['POP'],
  // 창고 PDA 도 건다 — 파손되거나 잘못 온 자재를 창고 작업자가 바로 막는다(사용자 결정 2026-12-25).
  'POST /quality/lot-holds': ['POP', 'MOBILE'],
  // 생산 창고 OQC(P-04-11 · 사용자 결정 2026-12-16).
  'POST /quality/lot-oqc-inspections': ['POP'],
  [LOT_OQC_CANCEL]: ['POP'],
  [LOT_HOLD_CANCEL]: ['MOBILE'],
};

/** POP 이 남길 수 있는 불량 기록 원천 — 자재 불량 하나다. 검사 불량은 검사 화면의 몫이다. */
const POP_DEFECT_SOURCE = 'MATERIAL';
const SUSPECT = 'INSPECTION_PENDING';
const IN_TRANSIT = 'IN_TRANSIT';

const ATTACHED = Symbol('terminalQualityWorkerId');

export function currentTerminalQualityWorkerId(request: Request): bigint | undefined {
  return (request as Request & { [ATTACHED]?: bigint })[ATTACHED];
}

/**
 * POP 쓰기 범위. 다섯 다 **사번 헤더가 단말 공장의 재직 작업자**여야 하고 그 작업자가 기록 주체다.
 * - 검사 결과: 이 단말 공정의 W/O 의뢰(PQC) 또는 단말 공장의 OQC 의뢰(P-04-06 · 장부 P-80)
 * - 불량 기록(P-02-14): 자재 불량 원천 · 단말 공장의 LOT
 * - LOT 보류(P-02-14): 보류할 LOT 이 전부 단말 공장의 것
 * - LOT 보류(창고 PDA): 창고가 지정된 PDA 가 그 창고에 있는 LOT 전체를 검사 대기로만 막는다
 * - 보류 등록 취소(창고 PDA): 창고가 지정된 PDA 가 단말 공장 LOT 의 보류를 취소한다. 건 작업자 본인인지는 서비스가 LOT 을 잠근 뒤 본다
 * - 생산 창고 OQC(P-04-11): 판정할 LOT 이 단말 공장의 것 · 취소할 판정이 단말 공장 LOT 의 생산 창고 OQC 판정
 */
export async function assertTerminalQualityWriteScope(
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
): Promise<void> {
  if (!TERMINAL_QUALITY_WRITE_OPERATIONS[key]?.includes(terminal.terminalTypeCode as 'POP' | 'MOBILE')) throw denied();
  const workerNo = request.headers['x-worker-no'];
  const correlationId = request.headers['idempotency-key'];
  if (typeof workerNo !== 'string' || !workerNo.trim() || typeof correlationId !== 'string' || !correlationId.trim()) {
    throw denied();
  }
  const [worker] = await Promise.all([
    prisma.worker.findFirst({ where: {
      worker_no: workerNo, plant_id: terminal.plantId, is_active: true,
    }, select: { worker_id: true } }),
    assertOwnTarget(prisma, key, request, terminal),
  ]);
  if (!worker) throw denied();
  Object.defineProperty(request, ATTACHED, { value: worker.worker_id, configurable: true });
}

async function assertOwnTarget(
  prisma: PrismaService, key: string, request: Request, terminal: TerminalContext,
): Promise<void> {
  if (key === LOT_OQC_CANCEL) {
    const resultId = positiveId(request.params.inspectionResultId);
    if (resultId === null || !await prisma.inspection_result.findFirst({
      where: { inspection_result_id: resultId, inspection_request: { inspection_type_code: 'OQC', target_type_code: 'LOT', lot: { plant_id: terminal.plantId } } },
      select: { inspection_result_id: true },
    })) throw denied();
    return;
  }
  if (key === LOT_HOLD_CANCEL) {
    const holdId = positiveId(request.params.lotHoldId);
    if ((terminal.warehouseId ?? null) === null) throw denied('창고가 지정된 기기에서만 보류할 수 있습니다.');
    if (holdId === null || !await prisma.lot_hold.findFirst({
      where: { lot_hold_id: holdId, lot: { plant_id: terminal.plantId } }, select: { lot_hold_id: true },
    })) throw denied();
    return;
  }
  const body = (request.body as Record<string, unknown> | undefined) ?? {};
  if (key === 'POST /quality/inspection-results') {
    const requestId = positiveId(body.inspectionRequestId);
    if (requestId === null) throw denied();
    const scope = await terminalInspectionRequestWhere(prisma, {
      plantId: terminal.plantId, terminalId: terminal.terminalId, terminalTypeCode: 'POP',
    });
    if (!await prisma.inspection_request.findFirst({
      where: { AND: [{ inspection_request_id: requestId }, scope] }, select: { inspection_request_id: true },
    })) throw denied();
    return;
  }
  // POP 자재 불량은 W/O·공정·원천을 서버가 투입 기록에서 채운다 — 단말이 다른 공장·다른 문서를 가리키지 못하게 칸 자체를 받지 않는다(#108 리뷰 m1).
  if (key === 'POST /quality/defect-records' && POP_SERVER_FILLED_FIELDS.some((name) => body[name] != null)) throw denied();
  const lotIds = key === 'POST /quality/lot-oqc-inspections' ? [positiveId(body.lotId)]
    : key === 'POST /quality/defect-records'
    ? (body.sourceCode === POP_DEFECT_SOURCE ? [positiveId(body.lotId)] : [null])
    : (Array.isArray(body.lots) ? body.lots : [null]).map((ref) =>
      positiveId((ref as Record<string, unknown> | null)?.lotId));
  if (lotIds.length === 0 || lotIds.some((id) => id === null)) throw denied();
  const ids = [...new Set(lotIds as bigint[])];
  if (terminal.terminalTypeCode === 'MOBILE') return assertWarehouseHold(prisma, body, ids, terminal);
  const owned = await prisma.lot.count({ where: { lot_id: { in: ids }, plant_id: terminal.plantId } });
  if (owned !== ids.length) throw denied();
}

/**
 * 창고 PDA 의 보류 — 창고 작업자는 자기 창고에 있는 자재만 막는다(PDA 는 지정된 창고의 재고만 다룬다 · 사용자 결정 2026-12-09).
 * 불량 확정과 일부 수량 보류는 품질 담당자의 판단이라 칸 자체를 받지 않는다. 이동 중이라 아직 받지 않은
 * 재고는 도착 창고에 서 있어도 세지 않는다 — 작업자 눈앞에 없는 자재다.
 */
async function assertWarehouseHold(
  prisma: PrismaService, body: Record<string, unknown>, lotIds: bigint[], terminal: TerminalContext,
): Promise<void> {
  const warehouseId = terminal.warehouseId ?? null;
  if (warehouseId === null) throw denied('창고가 지정된 기기에서만 보류할 수 있습니다.');
  if (body.targetLotStatusCode !== SUSPECT || body.holdQty != null || body.uomId != null) throw denied();
  const stocked = await prisma.inventory_balance.findMany({
    where: { lot_id: { in: lotIds }, warehouse_id: warehouseId, on_hand_qty: { gt: 0 }, inventory_status_code: { not: IN_TRANSIT } },
    distinct: ['lot_id'], select: { lot_id: true },
  });
  if (stocked.length !== lotIds.length) throw denied('이 기기에 지정된 창고에 있는 자재만 보류할 수 있습니다.');
}

/** POP 자재 불량 본문에서 받지 않는 칸 — 서버가 LOT 의 투입 기록에서 채운다. */
const POP_SERVER_FILLED_FIELDS = [
  'workOrderId', 'occurrenceProcessId', 'detectionProcessId', 'inspectionResultId', 'productionResultId', 'equipmentId', 'moldId',
] as const;

function positiveId(value: unknown): bigint | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (!/^\d+$/.test(String(value))) return null;
  const id = BigInt(value);
  return id > 0n && id < 9223372036854775808n ? id : null;
}

function denied(message = '단말 인증 범위 밖입니다.'): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message }]);
}
