import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { ReturnCandidate, returnCandidatesOf } from './inbound-lot-replacement';

/** 계약 `InboundLotReplacementCandidate`. */
export interface InboundLotReplacementCandidateView {
  goodsIssueId: number;
  goodsIssueNo: string;
  issuedAt: string;
  returnPlanCode: string | null;
  replacementExpected: boolean | null;
  nonconformanceId: number | null;
  nonconformanceNo: string | null;
  returnedQty: number;
  thisLotQty: number;
  maxQty: number;
  withoutPo: boolean;
}

const maxQtyOf = (row: ReturnCandidate): Prisma.Decimal => row.returnedQty.minus(row.elsewhereQty);

/** 입고 마감 화면(W-01-16)의 「지난번 반품의 교환품」 표시(사용자 결정 2026-12-25). */
@Injectable()
export class InboundLotReplacementService {
  constructor(private readonly prisma: PrismaService) {}

  /** `GET /logistics/inbound-lots/{id}/replacement-candidates` — 「반품만」으로 처분한 건도 후보다(교환품이 실제로 왔으면 사람이 잇는다). */
  async candidates(inboundLotId: number): Promise<InboundLotReplacementCandidateView[]> {
    const target = await this.prisma.inbound_lot.findUnique({
      where: { inbound_lot_id: BigInt(inboundLotId) }, select: { inbound_lot_id: true, plant_id: true, supplier_id: true, item_id: true, uom_id: true },
    });
    if (target === null) throw new NotFoundException('없는 입하 LOT 입니다.');
    return (await returnCandidatesOf(this.prisma, target)).map((row) => ({
      goodsIssueId: Number(row.goodsIssueId), goodsIssueNo: row.goodsIssueNo, issuedAt: row.issuedAt.toISOString(),
      returnPlanCode: row.returnPlanCode, replacementExpected: row.replacementExpected,
      nonconformanceId: row.nonconformanceId === null ? null : Number(row.nonconformanceId), nonconformanceNo: row.nonconformanceNo,
      returnedQty: Number(row.returnedQty), thisLotQty: Number(row.thisLotQty), maxQty: Number(maxQtyOf(row)), withoutPo: row.withoutPo,
    }));
  }
}
