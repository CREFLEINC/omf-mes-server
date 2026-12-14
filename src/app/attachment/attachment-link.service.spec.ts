import { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import { AttachmentLinkService } from './attachment-link.service';

/** 검사 의뢰 첨부를 자재 관리 LOT 에 나중에 연결(omf-all-around#296). 지어낸 값만 쓴다. */
const source = (targetType = 'INSPECTION_REQUEST') => ({
  attachment_id: 31n, target_type_code: targetType, target_id: 501n, file_name: 'report.pdf',
  storage_key: 'inspection_request/2099/abc.pdf', mime_type: 'application/pdf', file_size: 2048n,
  checksum_sha256: 'f'.repeat(64), uploaded_by: 7n, uploaded_worker_id: null,
  uploaded_at: new Date('2099-11-11T01:00:00Z'),
});

const txOf = (row: ReturnType<typeof source> | null, owned: number, confirmedAt: Date | null = null) => {
  const created: Record<string, unknown>[] = [];
  const tx = {
    attachment: {
      findUnique: jest.fn().mockResolvedValue(row),
      create: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { ...data, attachment_id: BigInt(100 + created.length) };
      }),
      delete: jest.fn().mockResolvedValue(row),
    },
    inspection_request: { findUnique: jest.fn().mockResolvedValue({ inbound_lot_id: 9n, confirmed_at: confirmedAt }) },
    lot: { count: jest.fn().mockResolvedValue(owned) },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, raw: tx, created };
};

describe('AttachmentLinkService.linkLots', () => {
  const service = new AttachmentLinkService();

  it('고른 LOT 마다 같은 파일의 LOT 첨부를 만들고 검사 의뢰 첨부는 지운다', async () => {
    const { tx, raw, created } = txOf(source(), 2);

    const result = await service.linkLots(tx, 31, { lotIds: [11, 12] });

    expect(created.map((row) => [row.target_type_code, row.target_id, row.storage_key, row.uploaded_at])).toEqual([
      ['LOT', 11n, 'inspection_request/2099/abc.pdf', new Date('2099-11-11T01:00:00Z')],
      ['LOT', 12n, 'inspection_request/2099/abc.pdf', new Date('2099-11-11T01:00:00Z')],
    ]);
    expect(raw.attachment.delete).toHaveBeenCalledWith({ where: { attachment_id: 31n } });
    expect(result.items.map((item) => item.targetId)).toEqual([11, 12]);
  });

  it('⛔ 검사 의뢰 첨부가 아니면 attachmentId 의 400 이고 아무것도 바꾸지 않는다', async () => {
    const { tx, raw } = txOf(source('LOT'), 1);

    await expect(service.linkLots(tx, 31, { lotIds: [11] })).rejects.toBeInstanceOf(ContractException);
    expect(raw.attachment.create).not.toHaveBeenCalled();
    expect(raw.attachment.delete).not.toHaveBeenCalled();
  });

  it('⛔ 이 검사 의뢰 밖의 LOT · 겹친 LOT 은 lotIds 의 400 이다', async () => {
    const foreign = txOf(source(), 1);
    await expect(service.linkLots(foreign.tx, 31, { lotIds: [11, 99] })).rejects.toBeInstanceOf(ContractException);
    expect(foreign.raw.attachment.create).not.toHaveBeenCalled();

    const twice = txOf(source(), 2);
    await expect(service.linkLots(twice.tx, 31, { lotIds: [11, 11] })).rejects.toBeInstanceOf(ContractException);
    expect(twice.raw.attachment.create).not.toHaveBeenCalled();
  });

  it('⛔ 판정이 확정된 검사 의뢰면 400 이고 아무것도 바꾸지 않는다', async () => {
    const { tx, raw } = txOf(source(), 1, new Date('2099-11-11T02:00:00Z'));

    await expect(service.linkLots(tx, 31, { lotIds: [11] })).rejects.toBeInstanceOf(ContractException);
    expect(raw.attachment.create).not.toHaveBeenCalled();
    expect(raw.attachment.delete).not.toHaveBeenCalled();
  });
});

/** 이미 LOT 에 붙은 파일의 연결 LOT 바꾸기(omf-all-around#493). 지어낸 값만 쓴다. */
const lotRow = (id: bigint, lotId: bigint) => ({
  ...source('LOT'), attachment_id: id, target_id: lotId, storage_key: `lot/2099/${String(id)}.pdf`,
});

const relinkTxOf = (rows: ReturnType<typeof lotRow>[], ownedRows: number, ownedLots: number, confirmedAt: Date | null = null) => {
  const created: Record<string, unknown>[] = [];
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ inbound_lot_id: 9n, confirmed_at: confirmedAt }]),
    attachment: {
      findMany: jest.fn().mockResolvedValue(rows),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { ...data, attachment_id: BigInt(200 + created.length) };
      }),
    },
    lot: { count: jest.fn().mockResolvedValueOnce(ownedRows).mockResolvedValueOnce(ownedLots) },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, raw: tx, created };
};

describe('AttachmentLinkService.relinkLots', () => {
  const service = new AttachmentLinkService();

  it('고른 LOT 에 없는 행은 지우고, 없던 LOT 에는 첫 행과 같은 파일의 LOT 첨부를 만든다', async () => {
    const { tx, raw, created } = relinkTxOf([lotRow(41n, 11n), lotRow(42n, 12n)], 2, 2);

    const result = await service.relinkLots(tx, { inspectionRequestId: 501, attachmentIds: [41, 42], lotIds: [12, 13] });

    expect(raw.attachment.deleteMany).toHaveBeenCalledWith({ where: { attachment_id: { in: [41n] } } });
    expect(created.map((row) => [row.target_type_code, row.target_id, row.storage_key])).toEqual([
      ['LOT', 13n, 'lot/2099/41.pdf'],
    ]);
    expect(result.items.map((item) => item.targetId)).toEqual([12, 13]);
  });

  it('LOT 을 비우면 연결 해제 — LOT 행을 모두 지우고 검사 의뢰 첨부 한 행으로 돌린다', async () => {
    const { tx, raw, created } = relinkTxOf([lotRow(41n, 11n), lotRow(42n, 12n)], 2, 0);

    const result = await service.relinkLots(tx, { inspectionRequestId: 501, attachmentIds: [41, 42], lotIds: [] });

    expect(raw.attachment.deleteMany).toHaveBeenCalledWith({ where: { attachment_id: { in: [41n, 42n] } } });
    expect(created.map((row) => [row.target_type_code, row.target_id, row.storage_key])).toEqual([
      ['INSPECTION_REQUEST', 501n, 'lot/2099/41.pdf'],
    ]);
    expect(result.items.map((item) => item.targetTypeCode)).toEqual(['INSPECTION_REQUEST']);
  });

  it('⛔ 판정이 확정된 검사 의뢰면 400 이고 아무것도 바꾸지 않는다', async () => {
    const { tx, raw } = relinkTxOf([lotRow(41n, 11n)], 1, 1, new Date('2099-11-12T00:00:00Z'));

    await expect(service.relinkLots(tx, { inspectionRequestId: 501, attachmentIds: [41], lotIds: [12] }))
      .rejects.toBeInstanceOf(ContractException);
    expect(raw.attachment.deleteMany).not.toHaveBeenCalled();
    expect(raw.attachment.create).not.toHaveBeenCalled();
  });

  it('⛔ 다른 파일 · 검사 의뢰 첨부가 섞였거나 이 입하 LOT 밖이면 attachmentIds 의 400 이다', async () => {
    const other = { ...lotRow(42n, 12n), file_name: 'other.pdf' };
    const mixed = relinkTxOf([lotRow(41n, 11n), other], 2, 2);
    await expect(service.relinkLots(mixed.tx, { inspectionRequestId: 501, attachmentIds: [41, 42], lotIds: [11] }))
      .rejects.toBeInstanceOf(ContractException);

    const foreign = relinkTxOf([lotRow(41n, 11n)], 0, 1);
    await expect(service.relinkLots(foreign.tx, { inspectionRequestId: 501, attachmentIds: [41], lotIds: [11] }))
      .rejects.toBeInstanceOf(ContractException);
    expect(foreign.raw.attachment.deleteMany).not.toHaveBeenCalled();
  });

  it('⛔ 이 입하 LOT 밖의 LOT · 겹친 LOT 은 lotIds 의 400 이다', async () => {
    const foreign = relinkTxOf([lotRow(41n, 11n)], 1, 1);
    await expect(service.relinkLots(foreign.tx, { inspectionRequestId: 501, attachmentIds: [41], lotIds: [11, 99] }))
      .rejects.toBeInstanceOf(ContractException);
    expect(foreign.raw.attachment.create).not.toHaveBeenCalled();

    const twice = relinkTxOf([lotRow(41n, 11n)], 1, 1);
    await expect(service.relinkLots(twice.tx, { inspectionRequestId: 501, attachmentIds: [41], lotIds: [11, 11] }))
      .rejects.toBeInstanceOf(ContractException);
  });

  it('한 LOT 에 같은 파일 행이 둘이면 하나만 남기고 나머지는 지운다', async () => {
    const { tx, raw, created } = relinkTxOf([lotRow(41n, 11n), lotRow(42n, 11n)], 1, 1);

    const result = await service.relinkLots(tx, { inspectionRequestId: 501, attachmentIds: [41, 42], lotIds: [11] });

    expect(raw.attachment.deleteMany).toHaveBeenCalledWith({ where: { attachment_id: { in: [42n] } } });
    expect(created).toEqual([]);
    expect(result.items.map((item) => item.attachmentId)).toEqual([41]);
  });
});
