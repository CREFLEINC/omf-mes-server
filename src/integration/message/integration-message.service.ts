import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import {
  ConflictException,
  ContractException,
  ERROR_CODE,
  ErrorItem,
  field,
} from '../../common/errors';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { DAY_DOCUMENT_TARGET } from '../erp/day/day-document';
import { MOVE_DAY_TARGET } from '../erp/move-day/move-day-close';
import { DayLink, dayLinks } from './day-links';
import { DaySource, daySources } from './day-sources';
import { messageDocumentNos } from './message-document-no';
import { MoveReceipt, moveReceipts } from './move-receipts';
import { SendContent, SendContentService, SendContentSummary } from './send-content.service';

/**
 * 연계 메시지 상태.
 *
 * 값 넷은 코드 사전(6d03a44 · CD-INTEGRATION-MESSAGE-STATUS)이 확정한 문자열이고 시드
 * `INTEGRATION_MESSAGE_STATUS` 와 같다. `:retry` 는 FAILED 만 받고, 워커가 PENDING 으로 되돌린다.
 * 계약이 값 목록을 세우기 전에는 완료를 COMPLETED 로 적었다 — 되돌림 §X-4, 마이그레이션
 * 20260904150000 이 기존 행을 옮겼다.
 */
export const MESSAGE_STATUS = {
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  DONE: 'DONE',
  FAILED: 'FAILED',
  /** 보내기 전에 취소된 출하 메시지(피처 010 · omf-all-around#305) — 러너는 PENDING 만 집으므로 다시 보내지 않는다. */
  CANCELLED: 'CANCELLED',
} as const;

/** 계약 `IntegrationMessage` 와 동형. ⛔ `payload` 는 여기 없다 — 상세에만 있다. */
interface MessageView {
  integrationMessageId: number;
  messageKey: string;
  interfaceCode: string;
  directionCode: string;
  targetTypeCode: string;
  targetId: number;
  /** 사람이 읽는 업무 문서 번호(점검 57) — 못 찾으면 null. */
  documentNo: string | null;
  statusCode: string;
  retryCount: number;
  lastErrorMessage: string | null;
  createdAt: string;
  availableAt: string;
  sentAt: string | null;
  completedAt: string | null;
  lockedAt: string | null;
  lockedBy: string | null;
  heldPlantCodes: string[];
  /** ERP 하루 묶음 날짜와 이 건이 합쳐져 나가는 묶음 송신(사용자 결정 2026-12-25). */
  sendDate: string | null;
  dayMessageIds: number[];
  /** `includeSendContent=true` 로 물은 목록에만 있다. 다루지 않는 인터페이스면 null. */
  sendContent?: SendContentSummary | null;
}

/** 보낼 내용은 물을 때마다 만든다 — 한 쪽이 크면 조회가 느려진다. */
const MAX_SEND_CONTENT_SIZE = 20;

export interface MessageQuery {
  /** `statusCode=PENDING` 일 때만 비울 수 있다 — 계약 검증 가드가 그 밖은 막는다(장부 P-129). */
  createdFrom?: string;
  createdTo?: string;
  statusCode?: string;
  interfaceCode?: string;
  directionCode?: string;
  targetTypeCode?: string;
  retryCountMin?: number;
  includeSendContent?: boolean;
  page?: number;
  size?: number;
}

/** 계약 `BatchResult` 와 동형. */
export interface BatchResult {
  succeeded: number;
  failed: { index: number; key?: string; errors: ErrorItem[] }[];
}

type MessageRow = Prisma.integration_messageGetPayload<object>;

/** 연계 메시지. 화면은 `W-06-10`(연계 동기화 현황·실패 재처리)이 소유한다. */
@Injectable()
export class IntegrationMessageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sendContents: SendContentService,
  ) {}

  /**
   * 「이 화면의 본질은 «비동기 워커의 상태를 사람이 읽고 개입하는 창»이다」(계약).
   * `createdFrom`·`createdTo` 는 필수다 — 「기간 미지정 조회는 제공하지 않는다」.
   * ⚠ 예외 하나: `statusCode=PENDING` 이면 비울 수 있다. 「아직 안 보낸 것」은 기간과 상관없고
   *   쌓여도 워커가 곧 비운다(사용자 결정 2026-10-27 · 장부 P-129 · `W-06-12` 송신 예정 목록).
   */
  async list(query: MessageQuery): Promise<PagedResponse<MessageView>> {
    const page = pageRequest(query);
    if (query.includeSendContent === true && page.size > MAX_SEND_CONTENT_SIZE) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field('size', ERROR_CODE.RANGE, `보낼 내용은 한 번에 ${MAX_SEND_CONTENT_SIZE}건까지 조회합니다.`),
      ]);
    }
    const where: Prisma.integration_messageWhereInput = {
      created_at: {
        ...(query.createdFrom === undefined ? {} : { gte: new Date(query.createdFrom) }),
        ...(query.createdTo === undefined ? {} : { lte: new Date(query.createdTo) }),
      },
      ...(query.statusCode === undefined ? {} : { status_code: query.statusCode }),
      ...(query.interfaceCode === undefined ? {} : { interface_code: query.interfaceCode }),
      ...(query.directionCode === undefined ? {} : { direction_code: query.directionCode }),
      ...(query.targetTypeCode === undefined ? {} : { target_type_code: query.targetTypeCode }),
      ...(query.retryCountMin === undefined ? {} : { retry_count: { gte: query.retryCountMin } }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.integration_message.findMany({
        where,
        // 최근 것이 위다 — 방금 실패한 것을 찾는 화면이다.
        orderBy: { created_at: 'desc' },
        skip: page.skip,
        take: page.take,
      }),
      this.prisma.integration_message.count({ where }),
    ]);
    const views = await this.views(rows);
    if (query.includeSendContent !== true) return pagedResponse(views, total, page);
    const contents = await this.sendContents.of(rows);
    return pagedResponse(
      rows.map((row, index) => ({ ...views[index], sendContent: summaryOf(contents.get(row.integration_message_id)) })), total, page,
    );
  }

  /** ERP 로 보내는 내용 한 건 — 자재 줄까지. */
  async sendContent(messageId: number): Promise<SendContent> {
    const row = await this.load(messageId);
    const content = (await this.sendContents.of([row])).get(row.integration_message_id);
    if (content === undefined) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        { scope: 'screen', code: ERROR_CODE.INVALID, message: '보낼 내용은 생산입고 · 자재 소모 · 이동 하루 합산 송신만 볼 수 있습니다.' },
      ]);
    }
    return content;
  }

  /** 하루 묶음 한 건에 든 전표(사용자 결정 2026-12-25). */
  async daySources(messageId: number): Promise<{ items: DaySource[] }> {
    const row = await this.load(messageId);
    if (row.target_type_code !== DAY_DOCUMENT_TARGET) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        { scope: 'screen', code: ERROR_CODE.INVALID, message: '전표 목록은 하루 묶음 송신만 볼 수 있습니다.' },
      ]);
    }
    return { items: await daySources(this.prisma, row.target_id) };
  }

  /** 하루 묶음을 쓰기 전에 받은 이동의 합산 메시지 한 건에 든 수령 전표(사용자 결정 2026-12-21). */
  async moveReceipts(messageId: number): Promise<{ items: MoveReceipt[] }> {
    const row = await this.load(messageId);
    if (row.target_type_code !== MOVE_DAY_TARGET) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        { scope: 'screen', code: ERROR_CODE.INVALID, message: '수령 전표는 이동 하루 합산 송신만 볼 수 있습니다.' },
      ]);
    }
    return { items: await moveReceipts(this.prisma, row.target_id) };
  }

  /**
   * ⚠ 상세만 `payload` 를 낸다. 계약이 이유를 적었다 — 「payload 는 거래처·단가·수량 등
   * **대외비**를 담을 수 있어 노출 범위가 확정되지 않았고, 권한이 없으면 이 응답 자체가
   * 403 이다」. 목록이 전 행의 payload 를 나르지 않게 스키마를 갈라 두었다.
   */
  async get(messageId: number): Promise<MessageView & { payload: unknown }> {
    const row = await this.load(messageId);
    return { ...(await this.viewOne(row)), payload: row.payload };
  }

  /**
   * 「`message_key` 가 UNIQUE 라 재처리는 **중복 전송이 아니다** — 같은 메시지 키로 다시
   * 시도한다」(계약).
   *
   * ⛔ 두 조건을 가른다.
   *   `lockedBy` 가 있으면 **409** `conflictCause=workerLease` — 워커가 이미 잡고 있다.
   *     이 표에 `version_no` 가 없어 낙관적 잠금이 아니라 «리스» 충돌이다(`B-1` 확장·`C-4`).
   *   상태가 실패가 아니면 **400** `NOT_RETRYABLE`.
   *
   * ⛔ 「화면은 리스가 오래돼도 임의로 락을 풀지 않는다」(계약 §5-4) — 서버도 안 푼다.
   */
  async retry(messageId: number): Promise<MessageView> {
    const row = await this.load(messageId);
    const failure = retryBlocker(row);
    if (failure !== undefined) throw failure;

    // 다음 시도를 «지금»으로 당긴다 — 백오프가 미뤄 둔 시각을 사람이 앞당기는 것이
    // 이 액션의 뜻이다. 시도 횟수는 워커가 올린다.
    const updated = await this.prisma.integration_message.updateMany({
      where: {
        integration_message_id: messageId,
        status_code: MESSAGE_STATUS.FAILED,
        locked_by: null,
      },
      data: { status_code: MESSAGE_STATUS.PENDING, available_at: new Date() },
    });
    // 0행이면 그 사이 워커가 집어 갔다 — 리스 충돌과 같은 뜻이다.
    if (updated.count === 0) {
      throw new ConflictException('workerLease', '다른 처리가 이 메시지를 먼저 집었습니다.');
    }

    return this.viewOne(await this.load(messageId));
  }

  /**
   * 「**부분 실패를 허용한다** — 전체 롤백하지 않는다」(공유계약 `C-2`).
   * 조건을 만족하지 않는 건은 `BatchResult.failed` 에 **개별 사유**로 담긴다.
   */
  async retryBatch(messageIds: number[]): Promise<BatchResult> {
    const result: BatchResult = { succeeded: 0, failed: [] };

    for (const [index, messageId] of messageIds.entries()) {
      const row = await this.prisma.integration_message.findUnique({
        where: { integration_message_id: messageId },
      });
      if (!row) {
        result.failed.push({
          index,
          key: String(messageId),
          errors: [
            {
              scope: 'screen',
              code: ERROR_CODE.INVALID,
              message: '없는 연계 메시지입니다.',
            },
          ],
        });
        continue;
      }

      const blocker = retryBlocker(row);
      if (blocker !== undefined) {
        result.failed.push({ index, key: row.message_key, errors: blockerErrors(blocker) });
        continue;
      }

      const updated = await this.prisma.integration_message.updateMany({
        where: {
          integration_message_id: messageId,
          status_code: MESSAGE_STATUS.FAILED,
          locked_by: null,
        },
        data: { status_code: MESSAGE_STATUS.PENDING, available_at: new Date() },
      });
      if (updated.count === 0) {
        result.failed.push({
          index,
          key: row.message_key,
          errors: [
            {
              scope: 'screen',
              code: ERROR_CODE.STATE_LOCKED,
              message: '다른 처리가 이 메시지를 먼저 집었습니다.',
            },
          ],
        });
        continue;
      }
      result.succeeded += 1;
    }

    return result;
  }

  private async viewOne(row: MessageRow): Promise<MessageView> {
    return (await this.views([row]))[0];
  }

  private async views(rows: readonly MessageRow[]): Promise<MessageView[]> {
    const [documentNos, links] = await Promise.all([messageDocumentNos(this.prisma, rows), dayLinks(this.prisma, rows)]);
    return rows.map((row) => view(row, documentNos, links.get(row.integration_message_id)));
  }

  private async load(messageId: number): Promise<MessageRow> {
    const row = await this.prisma.integration_message.findUnique({
      where: { integration_message_id: messageId },
    });
    if (!row) throw new NotFoundException('없는 연계 메시지입니다.');
    return row;
  }
}

function summaryOf(content: SendContent | undefined): SendContentSummary | null {
  if (content === undefined) return null;
  const { lines: _lines, ...summary } = content;
  return summary;
}

/** 재처리를 막는 사유. 없으면 `undefined`. 단건과 일괄이 «같은 판정»을 쓴다. */
function retryBlocker(row: MessageRow): ConflictException | ContractException | undefined {
  if (row.locked_by !== null) {
    return new ConflictException(
      'workerLease',
      '워커가 이 메시지를 처리 중입니다. 잠시 뒤 다시 확인하세요.',
    );
  }
  if (row.status_code !== MESSAGE_STATUS.FAILED) {
    return new ContractException(HttpStatus.BAD_REQUEST, [
      {
        scope: 'screen',
        code: ERROR_CODE.NOT_RETRYABLE,
        message: `실패한 메시지만 재처리할 수 있습니다(지금 ${row.status_code}).`,
      },
    ]);
  }
  return undefined;
}

/** 일괄은 봉투가 하나라 사유를 `ErrorItem` 으로 편다. */
function blockerErrors(blocker: ConflictException | ContractException): ErrorItem[] {
  if (blocker instanceof ContractException) return blocker.errors;
  return [
    {
      scope: 'screen',
      code: ERROR_CODE.STATE_LOCKED,
      message: blocker.conflict.message,
    },
  ];
}

function view(row: MessageRow, documentNos: ReadonlyMap<bigint, string>, day: DayLink | undefined): MessageView {
  return {
    integrationMessageId: Number(row.integration_message_id),
    messageKey: row.message_key,
    interfaceCode: row.interface_code,
    directionCode: row.direction_code,
    targetTypeCode: row.target_type_code,
    targetId: Number(row.target_id),
    documentNo: documentNos.get(row.integration_message_id) ?? null,
    statusCode: row.status_code,
    retryCount: row.retry_count,
    lastErrorMessage: row.last_error_message,
    createdAt: row.created_at.toISOString(),
    availableAt: row.available_at.toISOString(),
    sentAt: row.sent_at === null ? null : row.sent_at.toISOString(),
    completedAt: row.completed_at === null ? null : row.completed_at.toISOString(),
    lockedAt: row.locked_at === null ? null : row.locked_at.toISOString(),
    lockedBy: row.locked_by,
    heldPlantCodes: row.held_plant_codes,
    sendDate: day?.sendDate ?? null,
    dayMessageIds: day?.dayMessageIds ?? [],
  };
}
