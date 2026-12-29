import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { requestPlant } from '../../app/dashboard/dashboard-scope';
import { ConflictException, ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { type WriteTransaction, assertCodeValues } from '../../common/master';
import { PrismaService } from '../../prisma/prisma.service';
import { assertNotFinalized } from '../../production/work-order/final-close-guard';
import { bundleLotWhere, isBundleIqcTarget } from '../inspection/inspection-request-lots';
import { iqcDefectLotIdWithin } from '../inspection/iqc-inbound-lot-result';
import { DEFECT_RECORD_INCLUDE, DefectRecordView, defectRecordView } from './defect-view';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';
import { preInputDocumentId } from '../../core/material-issue/pre-input-defect';
import { MaterialIssueRepicker } from '../../core/material-issue/repick';
import { NumberingService } from '../../core/numbering';
import { holdsReceivedLot, repickWorkOrderRequests } from '../../production/work-order/close-adjustment/close-adjustment-transfer';
import { UnusedHolder, unusedHolderOf } from './material-defect-holder';

/** 계약 `DefectRecordCreate`(장부 P-42). 두 공정은 IQC 원천일 때만 생략할 수 있다. */
export interface DefectRecordCreate {
  sourceCode: string;
  defectCodeId: number;
  defectQty: number;
  uomId: number;
  detectedAt: string;
  occurrenceProcessId?: number | null;
  detectionProcessId?: number | null;
  inspectionResultId?: number | null;
  productionResultId?: number | null;
  workOrderId?: number | null;
  lotId?: number | null;
  defectDescription?: string | null;
  equipmentId?: number | null;
  moldId?: number | null;
  occurredAt?: string | null;
}

/** 검사 결과 본문에 함께 실리는 불합격 사유 한 줄(장부 P-42 · 오프라인 확정 경로). */
export interface InspectionDefectInput {
  defectCodeId: number;
  defectQty: number;
  defectDescription?: string | null;
}

/** 검사 결과 본문으로 사유를 받는 원천 — 수입검사와 출하검사(출하 OQC · 사용자 결정 2026-12-09). */
export type InspectionDefectSource = 'IQC' | 'OQC';

/** 트랜잭션 «밖»에서 검증을 마친 사유 — 안에서는 쓰기만 한다. */
export interface PreparedInspectionDefects {
  rows: InspectionDefectInput[];
  processId: bigint;
  uomId: number;
  sourceCode: InspectionDefectSource;
}

const IQC_SOURCE = 'IQC';
/** 자재 불량(omf-all-around#108 · 장부 P-52) — 투입 뒤, 또는 W/O 가 받아 두고 투입하기 전(#540)에 찾은 것. */
const MATERIAL_SOURCE = 'MATERIAL';
const HOLDER_CHANGED = '그사이 이 자재의 상태가 바뀌었습니다. 다시 스캔하세요.';

/**
 * 누가 기록했나. 관리웹은 계정 세션, POP(P-02-14)은 단말 사번이 정한 작업자다 — 단말 요청에는 계정이 없다.
 */
export type DefectRecordActor = { appUserId: number; workerId?: never } | { appUserId?: never; workerId: bigint };
/**
 * 검사 단계 불량의 발생·검출 공정 — 원천과 코드가 같은 시스템 공정이다(칸이 NOT NULL).
 * 수입검사는 시드 `seedSystemProcesses`, 출하검사는 마이그 `20261209100000_oqc_system_process` 가 세운다.
 */
const SYSTEM_PROCESS_NAME: Record<InspectionDefectSource, string> = { IQC: '수입검사', OQC: '출하검사' };

/**
 * 불량 기록 등록(omf-all-around#106 · 장부 P-42). 계약이 등록 경로를 두지 않았던 자리다
 * (「03 화면 7장에 불량코드 입력이 0건」) — IQC 불합격 사유가 첫 사용처이고, PQC 자재 불량(#108)이
 * 같은 경로를 쓴다.
 *
 * ⭐ 검사 결과를 주면 LOT·W/O 는 **그 검사의 의뢰가 정한다** — 요청이 다른 값을 실으면 400 이다.
 *    한 불량이 두 LOT 에 붙어 있으면 이력(S32)이 거짓말을 한다.
 * ⭐ IQC 원천은 두 공정을 생략할 수 있다 — 기준정보의 수입검사 공정(`IQC`)이 발생·검출 공정이다
 *    (2026-10-16 결정 ④ · 칸이 NOT NULL).
 * ⚠ 귀속 작업자(`worker_id`)는 계정에 연결된 작업자다(P-38). 없으면 비운다 — 주체는 `created_by` 가 남는다.
 */
@Injectable()
export class DefectRecordWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly repicker: MaterialIssueRepicker,
  ) {}

  async create(
    input: DefectRecordCreate, actor: DefectRecordActor, transact: WriteTransaction<DefectRecordView>,
  ): Promise<DefectRecordView> {
    await assertCodeValues(this.prisma, [
      { field: 'sourceCode', value: input.sourceCode, groupCode: 'DEFECT_RECORD_SOURCE' },
    ]);
    const errors: ErrorItem[] = [];
    if (!(input.defectQty > 0)) errors.push(field('defectQty', ERROR_CODE.RANGE, '불량 수량은 0 보다 커야 합니다.'));
    if (Number.isNaN(Date.parse(input.detectedAt))) errors.push(field('detectedAt', ERROR_CODE.INVALID, '시각 형식이 아닙니다.'));
    if (input.occurredAt != null && Number.isNaN(Date.parse(input.occurredAt))) {
      errors.push(field('occurredAt', ERROR_CODE.INVALID, '시각 형식이 아닙니다.'));
    }
    // DB 제약 ck_defect_source — 검사 결과·생산 실적·원천 문서 중 하나는 있어야 한다. 자재 불량은 투입 기록이 원천이다.
    if (input.sourceCode !== MATERIAL_SOURCE && input.inspectionResultId == null && input.productionResultId == null) {
      errors.push(field('inspectionResultId', ERROR_CODE.REQUIRED, '검사 결과나 생산 실적이 있어야 불량 기록을 남길 수 있습니다.'));
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    const material = await this.materialDefaults(input);
    const target = await this.resolveTarget({ ...input, workOrderId: input.workOrderId ?? material?.workOrderId ?? null });
    const processes = await this.resolveProcesses({
      ...input,
      occurrenceProcessId: input.occurrenceProcessId ?? material?.processId ?? null,
      detectionProcessId: input.detectionProcessId ?? material?.processId ?? null,
    });
    await this.assertReferences(input);
    const workerId = actor.workerId ?? (await this.prisma.worker.findFirst({
      where: { app_user_id: BigInt(actor.appUserId as number) },
      orderBy: { worker_id: 'asc' },
      select: { worker_id: true },
    }))?.worker_id ?? null;

    const finalCloseTarget = target.workOrderId ?? (await this.resultWorkOrderOf(input.productionResultId));
    const saved = await transact(async (tx) => {
      if (material !== null) await this.assertSameHolder(tx, BigInt(input.lotId as number), material);
      // 최종 마감된 W/O 의 불량은 받지 않는다 — 매칭의 생산 수량(불량 몫)이 바뀐다(피처 017 FR-012). W/O 는 FOR SHARE 로 읽는다.
      if (finalCloseTarget !== null) await assertNotFinalized(tx, finalCloseTarget, 'DEFECT');
      return defectRecordView(await tx.defect_record.create({
        data: {
          source_type_code: input.sourceCode,
          defect_code_id: BigInt(input.defectCodeId),
          defect_qty: new Prisma.Decimal(input.defectQty),
          uom_id: BigInt(input.uomId),
          detected_at: new Date(input.detectedAt),
          occurred_at: input.occurredAt == null ? null : new Date(input.occurredAt),
          occurrence_process_id: processes.occurrence,
          detection_process_id: processes.detection,
          inspection_result_id: optionalId(input.inspectionResultId),
          production_result_id: optionalId(input.productionResultId),
          source_document_id: material === null ? null : material.documentId,
          work_order_id: target.workOrderId,
          lot_id: target.lotId,
          defect_description: input.defectDescription ?? null,
          equipment_id: optionalId(input.equipmentId),
          mold_id: optionalId(input.moldId),
          worker_id: workerId,
          created_by: actor.appUserId === undefined ? null : BigInt(actor.appUserId),
        },
        include: DEFECT_RECORD_INCLUDE,
      }));
    });
    // 이관으로 받은 자재가 모자라졌으면 창고가 그만큼 다시 내보낸다 — 이관 취소와 같은 길이다.
    if (material?.holder != null && await holdsReceivedLot(this.prisma, material.holder.workOrderId, BigInt(input.lotId as number))) {
      await repickWorkOrderRequests({ prisma: this.prisma, numbering: this.numbering, repicker: this.repicker }, material.holder.workOrderId, actor.appUserId ?? null);
    }
    return saved;
  }

  /** 투입 · 이관과 LOT 자물쇠로 줄을 세우고 다시 본다 — 그사이 투입됐거나 넘어갔으면 다른 W/O 의 수량이 준다. */
  private async assertSameHolder(tx: Prisma.TransactionClient, lotId: bigint, material: MaterialDefaults): Promise<void> {
    await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${lotId} FOR NO KEY UPDATE`;
    const now = await materialOrigin(tx, lotId);
    if (now?.documentId !== material.documentId) throw new ConflictException('user', HOLDER_CHANGED, { code: ERROR_CODE.STATE_LOCKED });
  }

  /** W/O 를 싣지 않은 실적 불량 — 그 실적의 W/O 가 최종 마감 판정 대상이다. */
  private async resultWorkOrderOf(productionResultId: number | null | undefined): Promise<bigint | null> {
    if (productionResultId == null) return null;
    const result = await this.prisma.production_result.findUnique({
      where: { production_result_id: BigInt(productionResultId) }, select: { work_order_id: true },
    });
    return result?.work_order_id ?? null;
  }

  /**
   * 검사 결과 본문의 사유를 검증한다(오프라인 확정 `POST …/inspection-results` · omf-all-around#106 · 출하 OQC 는 2026-12-09).
   * ⛔ 트랜잭션 «밖»이다 — 읽기 커넥션을 업무 트랜잭션이 쥐지 않는다(채번과 같은 규율).
   * `at` 은 검사 공정을 고를 의뢰 — 의뢰를 같은 저장이 세우는 생산 창고 OQC 는 공장을 준다.
   */
  async prepareInspectionDefects(
    rows: InspectionDefectInput[],
    uomId: number,
    at: bigint | { plantId: bigint },
    sourceCode: InspectionDefectSource = IQC_SOURCE,
  ): Promise<PreparedInspectionDefects> {
    const errors: ErrorItem[] = [];
    for (const [index, row] of rows.entries()) {
      if (!(row.defectQty > 0)) errors.push(field(`defects[${index}].defectQty`, ERROR_CODE.RANGE, '불량 수량은 0 보다 커야 합니다.'));
      const code = await this.prisma.defect_code.findUnique({
        where: { defect_code_id: BigInt(row.defectCodeId) },
        select: { is_active: true, parent_defect_code_id: true },
      });
      // 대분류는 묶음 머리다 — 생산 실적(`result-defect.ts`)과 같은 기준으로 사용 중인 상세 코드만 받는다(사용자 결정 2026-12-09).
      if (code === null || !code.is_active || code.parent_defect_code_id === null) {
        errors.push(field(`defects[${index}].defectCodeId`, ERROR_CODE.INVALID, '사용할 수 없는 불량 코드입니다 — 사용 중인 상세 코드여야 합니다.'));
      }
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    const plantId = typeof at === 'bigint' ? await this.requestPlantId(at) : at.plantId;
    return { rows, processId: await this.systemProcess(sourceCode, plantId), uomId, sourceCode };
  }

  /** 검사 결과와 «같은 트랜잭션»에서 사유를 남긴다 — 결과만 서고 사유가 빠지는 부분 확정이 없다. */
  async writeInspectionDefectsWithin(
    tx: Prisma.TransactionClient,
    prepared: PreparedInspectionDefects,
    target: { inspectionResultId: bigint; lotId: bigint | null; workOrderId: bigint | null; detectedAt: Date },
    actor: { appUserId?: number; workerId?: bigint | null },
  ): Promise<void> {
    if (target.workOrderId !== null && prepared.rows.length > 0) await assertNotFinalized(tx, target.workOrderId, 'DEFECT');
    for (const row of prepared.rows) {
      await tx.defect_record.create({
        data: {
          source_type_code: prepared.sourceCode,
          defect_code_id: BigInt(row.defectCodeId),
          defect_qty: new Prisma.Decimal(row.defectQty),
          uom_id: BigInt(prepared.uomId),
          detected_at: target.detectedAt,
          occurrence_process_id: prepared.processId,
          detection_process_id: prepared.processId,
          inspection_result_id: target.inspectionResultId,
          lot_id: target.lotId,
          work_order_id: target.workOrderId,
          defect_description: row.defectDescription ?? null,
          worker_id: actor.workerId ?? null,
          created_by: actor.appUserId === undefined ? null : BigInt(actor.appUserId),
        },
      });
    }
  }

  /**
   * ⭐ 자재 불량은 **투입 기록**에서 작업지시와 공정을 채운다(사용자 결정 2026-10-16 — 발생·검출 공정은 투입
   * 공정). 그 LOT 의 가장 최근 투입이 기준이다. 투입 공정이 비어 있으면 그 W/O 의 라우팅 공정이다.
   * ⭐ 그 뒤에 출고나 이관으로 받아 아직 투입하지 않은 W/O 가 있으면 그 W/O 의 불량이고, 쓸 수 있는 양이 준다(사용자 결정 2026-12-29 · #540).
   * ⛔ 투입한 적도 없고 가진 W/O 도 없는 LOT 은 받지 않는다 — 창고 자재의 불량은 보류 · 처분이 맡는다.
   */
  private async materialDefaults(
    input: DefectRecordCreate,
  ): Promise<MaterialDefaults | null> {
    if (input.sourceCode !== MATERIAL_SOURCE) return null;
    if (input.lotId == null) throw one('lotId', ERROR_CODE.REQUIRED, '자재 불량은 자재 LOT 이 필요합니다.');
    const origin = await materialOrigin(this.prisma, BigInt(input.lotId));
    if (origin === null) throw one('lotId', ERROR_CODE.INVALID, '투입 기록이 없는 LOT 입니다.');
    if (origin.holder !== null) {
      // 수량을 LOT 단위로 빼므로 단위와 W/O 가 맞아야 한다.
      if (BigInt(input.uomId) !== origin.holder.uomId) throw one('uomId', ERROR_CODE.INVALID, 'LOT 단위로 적어야 합니다.');
      if (input.workOrderId != null && BigInt(input.workOrderId) !== origin.holder.workOrderId) {
        throw one('workOrderId', ERROR_CODE.INVALID, '이 LOT 을 가진 작업지시가 아닙니다.');
      }
    }
    return origin;
  }

  /** 검사 결과가 있으면 그 의뢰의 LOT·W/O 를 따른다. 요청 값과 다르면 400. */
  private async resolveTarget(input: DefectRecordCreate): Promise<{ lotId: bigint | null; workOrderId: bigint | null }> {
    const requested = { lotId: optionalId(input.lotId), workOrderId: optionalId(input.workOrderId) };
    if (input.inspectionResultId == null) return requested;
    const result = await this.prisma.inspection_result.findUnique({
      where: { inspection_result_id: BigInt(input.inspectionResultId) },
      select: { inspection_request: { select: { inspection_request_id: true, lot_id: true, work_order_id: true, target_type_code: true, inbound_lot_id: true } } },
    });
    if (result === null) throw one('inspectionResultId', ERROR_CODE.INVALID, '없는 검사 결과입니다.');
    const own = result.inspection_request;
    if (own.lot_id === null && isBundleIqcTarget(own.target_type_code)) return this.inboundLotTarget(input, bundleLotWhere(own), requested);
    if (requested.lotId !== null && own.lot_id !== null && requested.lotId !== own.lot_id) {
      throw one('lotId', ERROR_CODE.INVALID, '이 검사 결과의 LOT 이 아닙니다.');
    }
    if (requested.workOrderId !== null && own.work_order_id !== null && requested.workOrderId !== own.work_order_id) {
      throw one('workOrderId', ERROR_CODE.INVALID, '이 검사 결과의 MES W/O 가 아닙니다.');
    }
    return { lotId: own.lot_id ?? requested.lotId, workOrderId: own.work_order_id ?? requested.workOrderId };
  }

  /**
   * 입하 LOT 검사 결과의 불량(R-10 · R12-1) — LOT 은 그 결과에 매칭된 LOT 이 하나일 때만 그 LOT, 아니면 NULL(결과 연결로 찾는다).
   * 요청에 LOT 을 실었으면 그 입하 LOT 소속이어야 한다.
   */
  private async inboundLotTarget(
    input: DefectRecordCreate,
    lotWhere: Prisma.lotWhereInput | null,
    requested: { lotId: bigint | null; workOrderId: bigint | null },
  ): Promise<{ lotId: bigint | null; workOrderId: bigint | null }> {
    if (requested.lotId !== null) {
      const owned = lotWhere === null ? 0 : await this.prisma.lot.count({ where: { AND: [{ lot_id: requested.lotId }, lotWhere] } });
      if (owned === 0) throw one('lotId', ERROR_CODE.INVALID, '이 검사 결과의 LOT 이 아닙니다.');
    }
    return { lotId: await iqcDefectLotIdWithin(this.prisma, BigInt(input.inspectionResultId as number)), workOrderId: requested.workOrderId };
  }

  private async resolveProcesses(input: DefectRecordCreate): Promise<{ occurrence: bigint; detection: bigint }> {
    const missing = input.occurrenceProcessId == null || input.detectionProcessId == null;
    if (!missing) {
      return { occurrence: BigInt(input.occurrenceProcessId as number), detection: BigInt(input.detectionProcessId as number) };
    }
    if (input.sourceCode !== IQC_SOURCE) {
      const name = input.occurrenceProcessId == null ? 'occurrenceProcessId' : 'detectionProcessId';
      throw one(name, ERROR_CODE.REQUIRED, '발생·검출 공정이 필요합니다.');
    }
    const iqc = await this.systemProcess(IQC_SOURCE, await this.requestPlantId(await this.requestOf(input.inspectionResultId)));
    return {
      occurrence: input.occurrenceProcessId == null ? iqc : BigInt(input.occurrenceProcessId),
      detection: input.detectionProcessId == null ? iqc : BigInt(input.detectionProcessId),
    };
  }

  private async requestOf(inspectionResultId: number | null | undefined): Promise<bigint | null> {
    if (inspectionResultId == null) return null;
    const result = await this.prisma.inspection_result.findUnique({
      where: { inspection_result_id: BigInt(inspectionResultId) },
      select: { inspection_request_id: true },
    });
    return result?.inspection_request_id ?? null;
  }

  /**
   * 공정은 공장마다 있다(사용자 결정 2026-12-16) — 검사 의뢰 공장의 IQC·OQC 공정이다. 공장은 대시보드 검사 집계와 같은
   * 순서로 읽는다: LOT → 입하 LOT → W/O 라인 → 출하 요청.
   */
  private async requestPlantId(inspectionRequestId: bigint | null): Promise<bigint | null> {
    const [found] = inspectionRequestId === null ? [] : await this.prisma.$queryRaw<{ plant_id: bigint | null }[]>`
      SELECT COALESCE(lot.plant_id, il.plant_id, tw.plant_id, pl.plant_id, ${requestPlant(Prisma.sql`sr`)}) AS plant_id
        FROM quality.inspection_request req
        LEFT JOIN trace.lot lot ON lot.lot_id = req.lot_id
        LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = req.inbound_lot_id
        LEFT JOIN logistics.stock_transfer st ON st.stock_transfer_id = req.stock_transfer_id
        LEFT JOIN mdm.warehouse tw ON tw.warehouse_id = st.to_warehouse_id
        LEFT JOIN production.work_order wo ON wo.work_order_id = req.work_order_id
        LEFT JOIN mdm.production_line pl ON pl.production_line_id = wo.production_line_id
        LEFT JOIN logistics.shipment_request sr
          ON req.target_type_code = 'SHIPMENT_REQUEST' AND sr.shipment_request_id = req.target_id
       WHERE req.inspection_request_id = ${inspectionRequestId}`;
    return found?.plant_id ?? null;
  }

  private async systemProcess(sourceCode: InspectionDefectSource, plantId: bigint | null): Promise<bigint> {
    const process = plantId === null ? null : await this.prisma.process.findUnique({
      where: { plant_id_process_code: { plant_id: plantId, process_code: sourceCode } },
      select: { process_id: true, is_active: true },
    });
    if (process !== null && process.is_active) return process.process_id;
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'screen',
        code: ERROR_CODE.STATE_LOCKED,
        message: `기준정보에 ${SYSTEM_PROCESS_NAME[sourceCode]}(${sourceCode}) 공정이 이 공장에 없습니다. 관리자에게 공정 등록을 요청하세요.`,
      },
    ]);
  }

  /** ⛔ 없는 id 를 그대로 넘기면 FK 위반이 500 으로 샌다 — 먼저 본다. */
  private async assertReferences(input: DefectRecordCreate): Promise<void> {
    const errors: ErrorItem[] = [];
    const [code, uom] = await Promise.all([
      this.prisma.defect_code.findUnique({
        where: { defect_code_id: BigInt(input.defectCodeId) },
        select: { is_active: true },
      }),
      this.prisma.uom.findUnique({ where: { uom_id: BigInt(input.uomId) }, select: { uom_id: true } }),
    ]);
    if (code === null || !code.is_active) errors.push(field('defectCodeId', ERROR_CODE.INVALID, '사용할 수 없는 불량 코드입니다.'));
    if (uom === null) errors.push(field('uomId', ERROR_CODE.INVALID, '없는 단위입니다.'));
    for (const [name, id] of [
      ['occurrenceProcessId', input.occurrenceProcessId],
      ['detectionProcessId', input.detectionProcessId],
    ] as const) {
      if (id == null) continue;
      const process = await this.prisma.process.findUnique({ where: { process_id: BigInt(id) }, select: { process_id: true } });
      if (process === null) errors.push(field(name, ERROR_CODE.INVALID, '없는 공정입니다.'));
    }
    if (input.lotId != null) {
      const lot = await this.prisma.lot.findUnique({ where: { lot_id: BigInt(input.lotId) }, select: { lot_id: true } });
      if (lot === null) errors.push(field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  }
}

function optionalId(value: number | null | undefined): bigint | null {
  return value == null ? null : BigInt(value);
}

function field(name: string, code: string, message: string): ErrorItem {
  return { scope: 'field', field: name, code, message };
}

function one(name: string, code: string, message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [field(name, code, message)]);
}

/** 자재 불량이 붙을 W/O · 공정과 원천 문서 — `holder` 가 있으면 투입 전이다. */
interface MaterialDefaults { workOrderId: number; processId: number; documentId: bigint; holder: UnusedHolder | null }

/** 그 LOT 의 마지막 움직임 — 투입하지 않은 채 받은 것이 마지막 투입보다 늦으면 받은 W/O, 아니면 투입한 W/O. */
async function materialOrigin(db: Prisma.TransactionClient, lotId: bigint): Promise<MaterialDefaults | null> {
  const consumption = await db.material_consumption.findFirst({
    where: { lot_id: lotId, ...COUNTED_CONSUMPTION },
    orderBy: [{ occurred_at: 'desc' }, { material_consumption_id: 'desc' }],
    select: {
      material_consumption_id: true,
      work_order_id: true,
      actual_use_process_id: true,
      created_at: true,
      work_order: { select: { routing_operation: { select: { process_id: true } } } },
    },
  });
  const holder = await unusedHolderOf(db, lotId);
  if (holder !== null && (consumption === null || holder.since > consumption.created_at)) {
    return { workOrderId: Number(holder.workOrderId), processId: Number(holder.processId), documentId: preInputDocumentId(holder.workOrderId), holder };
  }
  if (consumption === null) return null;
  return {
    workOrderId: Number(consumption.work_order_id),
    processId: Number(consumption.actual_use_process_id ?? consumption.work_order.routing_operation.process_id),
    documentId: consumption.material_consumption_id,
    holder: null,
  };
}
