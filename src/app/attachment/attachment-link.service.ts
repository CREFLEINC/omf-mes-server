import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { bundleLotWhere } from '../../quality/inspection/inspection-request-lots';
import { AttachmentView, attachmentView } from './attachment-view';

const REQUEST_TARGET = 'INSPECTION_REQUEST';
const LOT_TARGET = 'LOT';

export interface AttachmentLotLink {
  lotIds: number[];
}

export interface AttachmentLotRelink {
  inspectionRequestId: number;
  attachmentIds: number[];
  lotIds: number[];
}

/**
 * 검사 의뢰 첨부를 자재 관리 LOT 에 나중에 연결한다(omf-all-around#296 · 사용자 지시 2026-11-19).
 *
 * IQC 파일 첨부에서 LOT 을 고르지 않으면 파일은 검사 의뢰(`INSPECTION_REQUEST`)에 붙는다. 그 파일을 고른 LOT 마다의 LOT 첨부로
 * 옮긴다 — 같은 파일(저장 위치·이름·크기·올린 사람·올린 시각)을 가리키는 행을 LOT 마다 만들고 검사 의뢰 행은 지운다.
 * 파일 바이트는 옮기지 않는다(행만 바뀐다 · 첨부 삭제 오퍼레이션이 없어 저장 파일을 지우는 곳도 없다).
 *
 * ⚠ 계약 검증기가 `lotIds` 형식(1개 이상 · 양의 정수)을 먼저 본다 — 여기서는 겹침과 «이 검사 의뢰의 LOT 인가»를 본다.
 */
@Injectable()
export class AttachmentLinkService {
  async linkLots(
    tx: Prisma.TransactionClient,
    attachmentId: number,
    body: AttachmentLotLink,
  ): Promise<{ items: AttachmentView[] }> {
    /* 404 도 트랜잭션 «안»에서 — 연결이 끝나면 원래 행이 지워져, 밖에서 먼저 보면 같은 키 재전송이 앞 응답 대신 404 가 된다. */
    const source = await tx.attachment.findUnique({ where: { attachment_id: BigInt(attachmentId) } });
    if (!source) throw new NotFoundException('없는 첨부입니다.');
    if (source.target_type_code !== REQUEST_TARGET) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field('attachmentId', ERROR_CODE.INVALID, 'LOT 이 연결되지 않은 검사 의뢰 첨부만 LOT 에 연결할 수 있습니다.'),
      ]);
    }
    const request = await tx.inspection_request.findUnique({
      where: { inspection_request_id: source.target_id },
      select: { inspection_request_id: true, target_type_code: true, inbound_lot_id: true, confirmed_at: true },
    });
    /* 파일 첨부·LOT 연결은 판정 확정 전(작성 중·대기)에만(사용자 지시 2026-11-19) — 확정 뒤 LOT 첨부가 바뀌지 않게. */
    if (request?.confirmed_at != null) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field('attachmentId', ERROR_CODE.INVALID, '판정이 확정된 검사 의뢰입니다. 판정 수정 뒤 연결하세요.'),
      ]);
    }
    const lotIds = body.lotIds.map((id) => BigInt(id));
    if (new Set(body.lotIds).size !== body.lotIds.length) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('lotIds', ERROR_CODE.INVALID, '같은 LOT 이 두 번 들어 있습니다.')]);
    }
    const requestLots = request == null ? null : requestLotsWhere(request);
    const owned = requestLots === null ? 0 : await tx.lot.count({ where: { AND: [{ lot_id: { in: lotIds } }, requestLots] } });
    if (owned !== lotIds.length) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field('lotIds', ERROR_CODE.INVALID, '이 검사 의뢰의 자재 관리 LOT 만 연결할 수 있습니다.'),
      ]);
    }

    const created: AttachmentView[] = [];
    for (const lotId of lotIds) {
      created.push(attachmentView(await tx.attachment.create({ data: {
        target_type_code: LOT_TARGET,
        target_id: lotId,
        file_name: source.file_name,
        storage_key: source.storage_key,
        mime_type: source.mime_type,
        file_size: source.file_size,
        checksum_sha256: source.checksum_sha256,
        uploaded_by: source.uploaded_by,
        uploaded_worker_id: source.uploaded_worker_id,
        uploaded_at: source.uploaded_at,
      } })));
    }
    await tx.attachment.delete({ where: { attachment_id: source.attachment_id } });
    return { items: created };
  }

  /**
   * 이미 LOT 에 붙은 파일의 연결 LOT 을 바꾼다(omf-all-around#493). `attachmentIds` 는 한 파일이 LOT 마다 가진 행이다.
   * 고른 LOT 에 없는 행은 지우고, 없던 LOT 에는 같은 파일(첫 행의 저장 위치·이름·크기·올린 사람·시각)을 가리키는 행을 만든다.
   * LOT 을 하나도 고르지 않으면 연결 해제 — LOT 행을 모두 지우고 검사 의뢰(`INSPECTION_REQUEST`) 첨부 한 행으로 돌린다.
   * 판정 확정 전에만 — 확정 뒤 LOT 첨부가 바뀌지 않게(사용자 지시 2026-12-14). 파일 바이트는 지우지 않는다.
   */
  async relinkLots(tx: Prisma.TransactionClient, body: AttachmentLotRelink): Promise<{ items: AttachmentView[] }> {
    const requestLots = await lockOpenBundleRequest(tx, body.inspectionRequestId);
    if (new Set(body.lotIds).size !== body.lotIds.length) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [field('lotIds', ERROR_CODE.INVALID, '같은 LOT 이 두 번 들어 있습니다.')]);
    }
    const rows = await oneFileLotRows(tx, body.attachmentIds, requestLots);
    const first = rows[0];
    const lotIds = body.lotIds.map((id) => BigInt(id));
    const owned = lotIds.length === 0 ? 0
      : await tx.lot.count({ where: { AND: [{ lot_id: { in: lotIds } }, requestLots] } });
    if (owned !== lotIds.length) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        field('lotIds', ERROR_CODE.INVALID, '이 검사 의뢰의 자재 관리 LOT 만 연결할 수 있습니다.'),
      ]);
    }

    // 한 LOT 에 같은 파일 행이 둘 있었으면 하나만 남긴다 — 남는 행은 LOT 마다 하나다.
    const keptByLot = new Map<bigint, (typeof rows)[number]>();
    for (const row of rows) {
      if (lotIds.includes(row.target_id) && !keptByLot.has(row.target_id)) keptByLot.set(row.target_id, row);
    }
    const kept = new Set([...keptByLot.values()]);
    const removed = rows.filter((row) => !kept.has(row));
    if (removed.length > 0) {
      await tx.attachment.deleteMany({ where: { attachment_id: { in: removed.map((row) => row.attachment_id) } } });
    }
    const copy = {
      file_name: first.file_name,
      storage_key: first.storage_key,
      mime_type: first.mime_type,
      file_size: first.file_size,
      checksum_sha256: first.checksum_sha256,
      uploaded_by: first.uploaded_by,
      uploaded_worker_id: first.uploaded_worker_id,
      uploaded_at: first.uploaded_at,
    };
    if (lotIds.length === 0) {
      const back = await tx.attachment.create({ data: {
        ...copy, target_type_code: REQUEST_TARGET, target_id: BigInt(body.inspectionRequestId),
      } });
      return { items: [attachmentView(back)] };
    }
    const items: AttachmentView[] = [];
    for (const lotId of lotIds) {
      items.push(attachmentView(keptByLot.get(lotId) ?? await tx.attachment.create({ data: {
        ...copy, target_type_code: LOT_TARGET, target_id: lotId,
      } })));
    }
    return { items };
  }
}

/** 의뢰의 자재 관리 LOT 조건. 이전된 옛 요청(입하 LOT 은 있지만 대상이 LOT 하나)도 입하 LOT 으로 본다 — 도착 검사를 넣기 전과 같다. */
function requestLotsWhere(request: { inspection_request_id: bigint; target_type_code: string; inbound_lot_id: bigint | null }): Prisma.lotWhereInput | null {
  return bundleLotWhere(request) ?? (request.inbound_lot_id === null ? null : { inbound_lot_id: request.inbound_lot_id });
}

/**
 * 묶음 IQC(입하 LOT 검사 · 공장간 이동 도착 검사) 의뢰를 잠그고(판정 확정과 겹치지 않게 — 확정도 같은 행을 `FOR UPDATE` 로 잡는다)
 * 그 의뢰의 자재 관리 LOT 조건을 준다. 그런 의뢰가 아니거나 판정이 확정됐으면 400.
 */
async function lockOpenBundleRequest(tx: Prisma.TransactionClient, inspectionRequestId: number): Promise<Prisma.lotWhereInput> {
  const [request] = await tx.$queryRaw<{ inspection_request_id: bigint; target_type_code: string; inbound_lot_id: bigint | null; confirmed_at: Date | null }[]>`
    SELECT inspection_request_id, target_type_code, inbound_lot_id, confirmed_at FROM quality.inspection_request
     WHERE inspection_request_id = ${BigInt(inspectionRequestId)} FOR UPDATE`;
  const requestLots = request === undefined ? null : requestLotsWhere(request);
  if (request === undefined || requestLots === null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('inspectionRequestId', ERROR_CODE.INVALID, '입하 LOT 의 검사 의뢰가 아닙니다.'),
    ]);
  }
  if (request.confirmed_at !== null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('inspectionRequestId', ERROR_CODE.INVALID, '판정이 확정된 검사 의뢰입니다. 판정 수정 뒤 고치세요.'),
    ]);
  }
  return requestLots;
}

/** `attachmentIds` 가 모두 그 입하 LOT 의 자재 관리 LOT 에 붙은, 이름·크기가 같은 한 파일의 LOT 첨부인지 본다 — 아니면 400. */
async function oneFileLotRows(tx: Prisma.TransactionClient, attachmentIds: readonly number[], requestLots: Prisma.lotWhereInput) {
  const rows = await tx.attachment.findMany({
    where: { attachment_id: { in: attachmentIds.map((id) => BigInt(id)) } },
    orderBy: { attachment_id: 'asc' },
  });
  const first = rows[0];
  const sameFile = first !== undefined && rows.every((row) =>
    row.target_type_code === LOT_TARGET && row.file_name === first.file_name && row.file_size === first.file_size);
  const ownedRows = first === undefined ? 0 : await tx.lot.count({
    where: { AND: [{ lot_id: { in: rows.map((row) => row.target_id) } }, requestLots] },
  });
  if (first === undefined || rows.length !== new Set(attachmentIds).size || !sameFile
    || ownedRows !== new Set(rows.map((row) => row.target_id)).size) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('attachmentIds', ERROR_CODE.INVALID, '이 검사 의뢰의 자재 관리 LOT 에 붙은 한 파일의 첨부만 고칠 수 있습니다.'),
    ]);
  }
  return rows as [typeof first, ...typeof rows];
}
