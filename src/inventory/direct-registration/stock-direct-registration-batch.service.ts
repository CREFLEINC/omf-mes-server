import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException } from '../../common/errors';
import type { WriteTransaction } from '../../common/master';
import { ApprovalService } from '../../core/approval';
import { NumberingService } from '../../core/numbering';
import { siteToday } from '../../planning/routing/routing.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  BatchInput,
  BatchLineView,
  CheckedBatch,
  STOCK_DIRECT_REGISTRATION_BATCH,
  checkBatch,
  validationView,
} from './stock-direct-registration-batch-rules';
import { REASON_GROUP, REGISTERED, STOCK_DIRECT_REGISTRATION, registrationColumns } from './stock-direct-registration-rules';

const NUMBER_RETRY = 3;
const INSPECTION_REQUEST = 'INSPECTION_REQUEST';

/** 계약 `StockDirectRegistrationBatch`. */
export interface StockDirectRegistrationBatchView {
  stockDirectRegistrationBatchId: number;
  batchNo: string;
  plantId: number;
  itemTypeCodes: string[];
  reasonCode: string;
  remarks: string | null;
  lineCount: number;
  statusCode: string;
  approvalRequestId: number | null;
  approvalStatusCode: string | null;
  canDecide: boolean;
  createdAt: string;
  createdByName: string | null;
  postedAt: string | null;
}

/**
 * 재고 직접 등록 엑셀 묶음(omf-all-around#495). 묶음 · 등록 N건 · 결재 요청 1건을 한 트랜잭션으로 만든다.
 * 결재는 「재고 직접 등록」 결재선을 그대로 쓰고 대상만 묶음이다 — 등록 행의 `approval_request_id` 도 묶음 요청을 가리켜
 * 처리 이력의 결재 상태 · `canDecide` 가 한 건 등록과 같은 계산으로 나온다.
 */
@Injectable()
export class StockDirectRegistrationBatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly approvals: ApprovalService,
  ) {}

  /** 검사만 — 아무것도 쓰지 않는다. 줄 오류는 던지지 않고 줄마다 돌려준다. */
  async validate(input: BatchInput): Promise<{ lineCount: number; errorLineCount: number; lines: BatchLineView[] }> {
    return validationView(await checkBatch(this.prisma, input));
  }

  /** 등록 + 결재 상신. 한 줄이라도 틀리거나 결재선이 없으면 아무것도 남기지 않는다. */
  async create(
    input: BatchInput, appUserId: number, transact: WriteTransaction<StockDirectRegistrationBatchView>,
  ): Promise<StockDirectRegistrationBatchView> {
    const checked = await checkBatch(this.prisma, input);
    const lineErrors = checked.lines.flatMap((line) =>
      line.errors.map((error) => ({ ...error, field: `lines[${line.index}].${error.field ?? ''}` })));
    if (lineErrors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, lineErrors);
    const count = checked.lines.length;
    const today = siteToday();
    for (let attempt = 0; ; attempt += 1) {
      // ⛔ 채번은 트랜잭션을 열기 «전»에 — 채번이 자기 트랜잭션을 연다(커넥션 둘 쥐기 방지).
      const batchNo = await this.numbering.next(STOCK_DIRECT_REGISTRATION_BATCH, null, today);
      const registrationNos = await this.numbering.nextMany(STOCK_DIRECT_REGISTRATION, null, today, count);
      const inspectionRequestNos = await this.numbering.nextMany(INSPECTION_REQUEST, checked.plantId, today, count);
      const approvalRequestNo = await this.numbering.next('APPROVAL_REQUEST', null, today);
      try {
        return await transact(async (tx) => {
          const id = await this.insert(tx, checked, { batchNo, registrationNos, inspectionRequestNos, approvalRequestNo }, appUserId);
          return this.get(id, appUserId, tx);
        }, { timeout: 30_000, maxWait: 5_000 });
      } catch (error) {
        if (!isDuplicateNo(error)) throw error;
        if (attempt >= NUMBER_RETRY) throw new ConflictException('user', '등록 번호를 매기지 못했습니다. 다시 시도해 주세요.');
      }
    }
  }

  private async insert(
    tx: Prisma.TransactionClient,
    checked: CheckedBatch,
    numbers: { batchNo: string; registrationNos: string[]; inspectionRequestNos: string[]; approvalRequestNo: string },
    appUserId: number,
  ): Promise<bigint> {
    const user = BigInt(appUserId);
    const batch = await tx.stock_direct_registration_batch.create({
      data: {
        batch_no: numbers.batchNo, plant_id: checked.plantId, item_type_codes: checked.itemTypeCodes,
        reason_code: checked.reasonCode, remarks: checked.remarks, line_count: checked.lines.length,
        status_code: REGISTERED, created_by: user, updated_by: user,
      },
      select: { stock_direct_registration_batch_id: true },
    });
    const batchId = batch.stock_direct_registration_batch_id;
    await tx.stock_direct_registration.createMany({
      data: checked.lines.map((line, i) => ({
        registration_no: numbers.registrationNos[i],
        ...registrationColumns(line.registration as NonNullable<typeof line.registration>),
        inspection_request_no: numbers.inspectionRequestNos[i],
        status_code: REGISTERED,
        stock_direct_registration_batch_id: batchId,
        created_by: user,
        updated_by: user,
      })),
    });
    const reason = await tx.code_value.findFirst({
      where: { code: checked.reasonCode, code_group: { group_code: REASON_GROUP } },
      select: { code_name: true },
    });
    const created = await this.approvals.request(tx, {
      approvalRequestNo: numbers.approvalRequestNo,
      approvalTypeCode: STOCK_DIRECT_REGISTRATION,
      targetTypeCode: STOCK_DIRECT_REGISTRATION_BATCH,
      targetId: batchId,
      businessUnitId: null,
      requestedBy: user,
      reason: [reason?.code_name ?? checked.reasonCode, `${checked.lines.length}줄`, checked.remarks].filter(Boolean).join(' · '),
    });
    await tx.stock_direct_registration_batch.update({
      where: { stock_direct_registration_batch_id: batchId },
      data: { approval_request_id: created.approvalRequestId },
    });
    await tx.stock_direct_registration.updateMany({
      where: { stock_direct_registration_batch_id: batchId },
      data: { approval_request_id: created.approvalRequestId },
    });
    return batchId;
  }

  async get(
    id: bigint | number, actorId: number | null = null, db: Prisma.TransactionClient = this.prisma,
  ): Promise<StockDirectRegistrationBatchView> {
    const canDecide = actorId === null ? Prisma.sql`FALSE` : Prisma.sql`EXISTS (
      SELECT 1 FROM app.approval_step s
       WHERE s.approval_request_id = ar.approval_request_id AND ar.status_code = 'PENDING'
         AND s.decision_code IS NULL AND s.approver_id = ${BigInt(actorId)}
         AND s.step_no = (SELECT min(s2.step_no) FROM app.approval_step s2
                           WHERE s2.approval_request_id = ar.approval_request_id AND s2.decision_code IS NULL))`;
    const [row] = await db.$queryRaw<BatchRow[]>`
      SELECT b.stock_direct_registration_batch_id, b.batch_no, b.plant_id, b.item_type_codes, b.reason_code, b.remarks,
             b.line_count, b.status_code, b.approval_request_id, ar.status_code AS approval_status_code,
             ${canDecide} AS can_decide, b.created_at, au.user_name AS created_by_name, b.posted_at
        FROM inventory.stock_direct_registration_batch b
        LEFT JOIN app.approval_request ar ON ar.approval_request_id = b.approval_request_id
        LEFT JOIN app.app_user au ON au.app_user_id = b.created_by
       WHERE b.stock_direct_registration_batch_id = ${BigInt(id)}`;
    if (row === undefined) throw new NotFoundException('없는 재고 직접 등록 묶음입니다.');
    return {
      stockDirectRegistrationBatchId: Number(row.stock_direct_registration_batch_id),
      batchNo: row.batch_no,
      plantId: Number(row.plant_id),
      itemTypeCodes: row.item_type_codes,
      reasonCode: row.reason_code,
      remarks: row.remarks,
      lineCount: row.line_count,
      // 처리 이력 칩과 같은 계산 — 반영이 먼저, 아니면 결재 상태.
      statusCode: row.status_code === 'POSTED' ? 'POSTED' : row.approval_status_code ?? 'PENDING',
      approvalRequestId: row.approval_request_id === null ? null : Number(row.approval_request_id),
      approvalStatusCode: row.approval_status_code,
      canDecide: row.can_decide,
      createdAt: row.created_at.toISOString(),
      createdByName: row.created_by_name,
      postedAt: row.posted_at?.toISOString() ?? null,
    };
  }
}

interface BatchRow {
  stock_direct_registration_batch_id: bigint; batch_no: string; plant_id: bigint; item_type_codes: string[];
  reason_code: string; remarks: string | null; line_count: number; status_code: string;
  approval_request_id: bigint | null; approval_status_code: string | null; can_decide: boolean;
  created_at: Date; created_by_name: string | null; posted_at: Date | null;
}

function isDuplicateNo(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = (error.meta ?? {}).target;
  return Array.isArray(target) &&
    target.some((column) => ['batch_no', 'registration_no', 'approval_request_no'].includes(String(column)));
}
