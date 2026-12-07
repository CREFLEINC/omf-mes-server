import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request } from 'express';

import { InspectionPlanDrawingService, parseDrawingFile, parseVersionFile } from './inspection-plan-drawing.service';

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(16)]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
/** 머리(ZIP)와 안의 `[Content_Types].xml` 만 갖춘 xlsx — 종류 판정은 이 둘과 확장자만 본다. */
const XLSX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml')]);
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function upload(buffer: Buffer, originalname = 'drawing.png'): Express.Multer.File {
  return { buffer, originalname, mimetype: 'image/png' } as Express.Multer.File;
}

function request(): Request {
  return { headers: { 'idempotency-key': 'k-1' }, session: { userId: 7, permissions: ['W-06-02'] } } as unknown as Request;
}

const row = {
  attachment_id: 31n, target_type_code: 'INSPECTION_PLAN_VERSION', target_id: 5n, file_name: 'drawing.png',
  mime_type: 'image/png', file_size: 24n, uploaded_at: new Date('2026-11-03T00:00:00Z'), uploaded_by: 7n,
};

function harness(status: string | undefined, drawing: object | null = { attachment_id: 31n }) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue(status === undefined ? [] : [{ status_code: status }]),
    attachment: {
      findFirst: jest.fn().mockResolvedValue(drawing),
      create: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockResolvedValue(row),
      delete: jest.fn().mockResolvedValue(row),
    },
  };
  const idempotency = {
    replayExisting: jest.fn().mockResolvedValue(undefined),
    run: jest.fn(async (_context: unknown, work: (t: typeof tx) => Promise<unknown>) => ({ replayed: false, body: await work(tx) })),
  };
  return { tx, service: new InspectionPlanDrawingService(idempotency as never) };
}

jest.mock('../../auth/session-resolver.service', () => ({
  currentSession: (req: { session?: unknown }) => req.session,
}));

describe('검사기준 버전 도면 파일 검사', () => {
  it('PNG·JPEG 는 앞 바이트로 가려 받는다', () => {
    expect(parseDrawingFile(upload(PNG)).mime).toBe('image/png');
    expect(parseDrawingFile(upload(JPEG, '도면.jpg'))).toMatchObject({ mime: 'image/jpeg', fileName: '도면.jpg' });
  });

  it('파일이 없거나 비었거나 그림이 아니면 400 이다', () => {
    expect(() => parseDrawingFile(undefined)).toThrow();
    expect(() => parseDrawingFile(upload(Buffer.alloc(0)))).toThrow();
    expect(() => parseDrawingFile(upload(Buffer.from('%PDF-1.7'), 'a.pdf'))).toThrow();
  });
});

describe('검사기준 버전 원본 파일 검사', () => {
  it('엑셀·PDF 는 앞 바이트로 종류를 정하고 원래 파일 이름을 남긴다', () => {
    expect(parseVersionFile(upload(XLSX, 'TCKT 기준서.xlsx'))).toMatchObject({
      fileName: 'TCKT 기준서.xlsx', mime: XLSX_MIME, extension: 'xlsx',
    });
    expect(parseVersionFile(upload(Buffer.from('%PDF-1.7'), 'a.pdf'))).toMatchObject({ mime: 'application/pdf', extension: 'pdf' });
  });

  it('이름만 바꾼 실행 파일 · 확장자와 짝이 안 맞는 압축 파일은 400 이다', () => {
    expect(() => parseVersionFile(upload(Buffer.from('MZ\x90\x00'), 'a.xlsx'))).toThrow();
    expect(() => parseVersionFile(upload(XLSX, 'a.zip'))).toThrow();
    expect(() => parseVersionFile(undefined)).toThrow();
  });
});

describe('검사기준 버전 도면 추가·바꾸기·빼기', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'drawing-'));
    process.env.ATTACHMENT_STORAGE_ROOT = root;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('작성중 버전에 도면을 붙이고 올린 사람을 남긴다', async () => {
    const { tx, service } = harness('DRAFT');
    const view = await service.add(5, upload(PNG), request());
    expect(view).toMatchObject({ attachmentId: 31, targetTypeCode: 'INSPECTION_PLAN_VERSION', targetId: 5 });
    expect(tx.attachment.create.mock.calls[0][0].data).toMatchObject({
      target_type_code: 'INSPECTION_PLAN_VERSION', target_id: 5n, mime_type: 'image/png', uploaded_by: 7n,
    });
  });

  it('확정 버전이면 400 STATE_LOCKED 이고 써 둔 파일을 지운다', async () => {
    const { tx, service } = harness('CONFIRMED');
    await expect(service.add(5, upload(PNG), request())).rejects.toMatchObject({ status: 400 });
    expect(tx.attachment.create).not.toHaveBeenCalled();
    expect(readdirSync(join(root, 'inspection_plan_version'), { recursive: true }).filter((f) => String(f).endsWith('.png'))).toEqual([]);
  });

  it('없는 버전이면 404 다', async () => {
    const { service } = harness(undefined);
    await expect(service.add(5, upload(PNG), request())).rejects.toMatchObject({ status: 404 });
  });

  it('바꾸기는 같은 행을 고친다 — 도면 순서(첨부 id)가 그대로다', async () => {
    const { tx, service } = harness('DRAFT');
    await service.replace(5, 31, upload(JPEG, 'b.jpg'), request());
    expect(tx.attachment.update.mock.calls[0][0]).toMatchObject({
      where: { attachment_id: 31n }, data: { file_name: 'b.jpg', mime_type: 'image/jpeg' },
    });
    expect(tx.attachment.create).not.toHaveBeenCalled();
  });

  it('다른 버전의 도면은 바꾸거나 뺄 수 없다(404)', async () => {
    const { tx, service } = harness('DRAFT', null);
    await expect(service.replace(5, 99, upload(PNG), request())).rejects.toMatchObject({ status: 404 });
    await expect(service.remove(5, 99, request())).rejects.toMatchObject({ status: 404 });
    expect(tx.attachment.delete).not.toHaveBeenCalled();
  });

  it('원본 파일은 도면과 다른 대상 유형으로 붙고 원래 확장자로 저장한다', async () => {
    const { tx, service } = harness('DRAFT');
    await service.addFile(5, upload(XLSX, '기준서.xlsx'), request());
    expect(tx.attachment.create.mock.calls[0][0].data).toMatchObject({
      target_type_code: 'INSPECTION_PLAN_VERSION_FILE', target_id: 5n, file_name: '기준서.xlsx', mime_type: XLSX_MIME,
    });
    expect(tx.attachment.create.mock.calls[0][0].data.storage_key).toMatch(/^inspection_plan_version\/.+\.xlsx$/);
    const locked = harness('CONFIRMED');
    await expect(locked.service.addFile(5, upload(XLSX, '기준서.xlsx'), request())).rejects.toMatchObject({ status: 400 });
  });

  it('원본 파일 빼기는 원본 파일 행만 찾는다 — 도면 id 로는 뺄 수 없다', async () => {
    const { tx, service } = harness('DRAFT');
    await service.removeFile(5, 31, request());
    expect(tx.attachment.findFirst.mock.calls[0][0].where).toMatchObject({ target_type_code: 'INSPECTION_PLAN_VERSION_FILE' });
    expect(tx.attachment.delete).toHaveBeenCalledWith({ where: { attachment_id: 31n } });
  });

  it('빼기는 작성중 버전에서 행만 지운다', async () => {
    const { tx, service } = harness('DRAFT');
    await service.remove(5, 31, request());
    expect(tx.attachment.delete).toHaveBeenCalledWith({ where: { attachment_id: 31n } });
    const locked = harness('CONFIRMED');
    await expect(locked.service.remove(5, 31, request())).rejects.toMatchObject({ status: 400 });
    expect(locked.tx.attachment.delete).not.toHaveBeenCalled();
  });
});
