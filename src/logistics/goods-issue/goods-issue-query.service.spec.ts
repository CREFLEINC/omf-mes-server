import { NotFoundException } from '@nestjs/common';

import { ContractException } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { GoodsIssueQueryService } from './goods-issue-query.service';

type Args = Record<string, unknown>;

/** `list()` 하나가 필요로 하는 만큼만 답하는 최소 prisma 스텁 — 넘어온 `where` 를 그대로 잡는다. */
function listStub(overrides: { rows?: Args[] } = {}) {
  const calls: { where?: Args; orderBy?: unknown } = {};
  const prisma = {
    goods_issue: {
      findMany: async ({ where, orderBy }: { where: Args; orderBy: unknown }) => {
        calls.where = where;
        calls.orderBy = orderBy;
        return overrides.rows ?? [];
      },
      count: async () => (overrides.rows ?? []).length,
      findUnique: async () => null,
    },
  };
  return { prisma: prisma as unknown as PrismaService, calls };
}

describe('GoodsIssueQueryService', () => {
  describe('list', () => {
    it('폐기 처리 이력(#375) — 원천 유형과 품목 유형(쉼표 이음)으로 거르고, LOT 축과 함께 걸려도 둘 다 남는다', async () => {
      const { prisma, calls } = listStub();
      await new GoodsIssueQueryService(prisma).list({
        sourceDocumentTypeCode: 'DISPOSITION_DECISION',
        itemTypeCode: 'RAW_MATERIAL,SUBSIDIARY_MATERIAL',
        lotId: 7,
      });
      expect(calls.where?.source_document_type_code).toBe('DISPOSITION_DECISION');
      expect(calls.where?.goods_issue_line).toEqual({ some: { lot_id: 7 } });
      expect(calls.where?.AND).toEqual([
        { goods_issue_line: { some: { item: { item_type_code: { in: ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL'] } } } } },
      ]);
    });

    it('폐기 처리 이력(#375) — 두 조건을 비우면 지금과 같은 조건이다', async () => {
      const { prisma, calls } = listStub();
      await new GoodsIssueQueryService(prisma).list({ issueTypeCode: 'OTHER' });
      expect(calls.where).toEqual({ issue_type_code: 'OTHER' });
    });

    it('출고일시 정렬(#395) — 기본은 최신순, issuedAt,asc 면 오래된 순(같은 시각은 PK 같은 방향)', async () => {
      const { prisma, calls } = listStub();
      const service = new GoodsIssueQueryService(prisma);
      await service.list({});
      expect(calls.orderBy).toEqual([{ issued_at: 'desc' }, { goods_issue_id: 'desc' }]);
      await service.list({ sort: 'issuedAt,asc' });
      expect(calls.orderBy).toEqual([{ issued_at: 'asc' }, { goods_issue_id: 'asc' }]);
      await service.list({ sort: 'issuedAt,desc' });
      expect(calls.orderBy).toEqual([{ issued_at: 'desc' }, { goods_issue_id: 'desc' }]);
    });

    it('목록 — supplierId 는 destinationTypeCode 가 PARTNER·DISPOSAL_SITE 인 건만 건다', async () => {
      const { prisma, calls } = listStub();
      await new GoodsIssueQueryService(prisma).list({ supplierId: 1001 });

      expect(calls.where?.destination_type_code).toEqual({ in: ['PARTNER', 'DISPOSAL_SITE'] });
      expect(calls.where?.destination_id).toBe(1001);
    });

    it('목록 — goodsIssueLineId 는 그 라인이 속한 전표를 낸다', async () => {
      const { prisma, calls } = listStub();
      await new GoodsIssueQueryService(prisma).list({ goodsIssueLineId: 55 });

      expect(calls.where?.goods_issue_line).toEqual({ some: { goods_issue_line_id: 55 } });
    });

    it('목록 — q 는 goods_issue_no 부분 일치다(대소문자 무시)', async () => {
      const { prisma, calls } = listStub();
      await new GoodsIssueQueryService(prisma).list({ q: 'GI-2026' });

      expect(calls.where?.goods_issue_no).toEqual({ contains: 'GI-2026', mode: 'insensitive' });
    });

    it('목록 — issuedAtFrom·To 는 UTC 하루 경계로 자른다', async () => {
      const { prisma, calls } = listStub();
      await new GoodsIssueQueryService(prisma).list({
        issuedAtFrom: '2026-08-01',
        issuedAtTo: '2026-08-31',
      });

      expect(calls.where?.issued_at).toEqual({
        gte: new Date('2026-08-01T00:00:00.000Z'),
        lt: new Date('2026-09-01T00:00:00.000Z'), // 「To」는 다음날 00:00Z 미만(반열림)이다.
      });
    });

    it('목록 — 숫자 축에 글자가 오면 400 INVALID 다(500 으로 새지 않는다)', async () => {
      const { prisma } = listStub();

      const rejection = new GoodsIssueQueryService(prisma).list({ sourceWarehouseId: 'abc' });
      await expect(rejection).rejects.toBeInstanceOf(ContractException);
      await rejection.catch((error: ContractException) => {
        expect(error.errors).toEqual([
          { scope: 'field', field: 'sourceWarehouseId', code: 'INVALID', message: '숫자여야 합니다.' },
        ]);
      });
    });
  });

  describe('get', () => {
    it('상세 — 없는 출고면 404', async () => {
      const { prisma } = listStub();

      await expect(new GoodsIssueQueryService(prisma).get(999999999)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('라인 목록 — 없는 출고면 404(형제 ASN·입하·P/O 의 빈 배열과 «다르게» 고정한다 · I-4.md §6-4)', async () => {
      const { prisma } = listStub();

      await expect(new GoodsIssueQueryService(prisma).lines(999999999)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });
});
