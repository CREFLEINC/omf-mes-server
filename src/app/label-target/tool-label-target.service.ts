import { Injectable } from '@nestjs/common';

import { PagedResponse, pagedResponse, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { DocumentIssueSummary, documentIssuesOf } from '../document-issue/document-issue-summary.service';

export type LabelState = 'UNPRINTED' | 'PRINTED';

export interface ToolLabelTargetQuery {
  targetTypeCode: 'MOLD' | 'EQUIPMENT';
  labelState?: LabelState;
  q?: string; code?: string;
  page?: number; size?: number;
}

/** 계약에서 발행 기록 세 칸. */
export type LabelIssue = Pick<DocumentIssueSummary, 'issueCount' | 'lastIssuedAt' | 'lastPrintOutcome'>;

interface Tool { targetId: number; code: string; name: string; typeCode: string; cavityCount: number | null }
/** 계약 `ToolLabelTarget`. */
type ToolLabelTarget = Tool & LabelIssue & { labelState: LabelState };

export type ToolLabelTargetPage = PagedResponse<ToolLabelTarget> & { unprintedCount: number };

@Injectable()
export class ToolLabelTargetService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ToolLabelTargetQuery, plantId: bigint): Promise<ToolLabelTargetPage> {
    const page = pageRequest(query);
    const tools = query.targetTypeCode === 'MOLD' ? await this.molds(plantId) : await this.equipments(plantId);
    const issues = await documentIssuesOf(
      this.prisma, query.targetTypeCode, tools.map((tool) => tool.targetId), query.targetTypeCode === 'MOLD' ? 'TOOL_LABEL' : 'EQUIPMENT_LABEL',
    );
    const all = tools.map((tool): ToolLabelTarget => {
      const issue = labelIssue(issues.get(tool.targetId));
      // 인쇄에 실패한 라벨은 붙어 있지 않다 — 다시 찍을 것으로 본다. 위치 라벨은 기준이 다르다(계약).
      return { ...tool, labelState: issue.issueCount === 0 || issue.lastPrintOutcome === 'FAILED' ? 'UNPRINTED' : 'PRINTED', ...issue };
    });
    const [text, code] = [plain(query.q), plain(query.code)];
    const rows = all.filter((row) =>
      (query.labelState === undefined || row.labelState === query.labelState)
      && (code === '' || plain(row.code) === code)
      && (plain(row.code).includes(text) || plain(row.name).includes(text)));
    return {
      ...pagedResponse(rows.slice(page.skip, page.skip + page.take), rows.length, page),
      unprintedCount: all.filter((row) => row.labelState === 'UNPRINTED').length,
    };
  }

  private async molds(plantId: bigint): Promise<Tool[]> {
    const rows = await this.prisma.mold.findMany({
      where: { plant_id: plantId, is_active: true, status_code: { not: 'DISPOSED' } }, orderBy: { mold_code: 'asc' },
      select: { mold_id: true, mold_code: true, mold_name: true, tool_type_code: true, cavity_count: true },
    });
    return rows.map((row) => ({
      targetId: Number(row.mold_id), code: row.mold_code, name: row.mold_name, typeCode: row.tool_type_code, cavityCount: row.cavity_count,
    }));
  }

  /** 가동 중인 설비만 — 단말이 읽는 설비 목록(`GET /mdm/equipments`)과 같은 범위다. */
  private async equipments(plantId: bigint): Promise<Tool[]> {
    const rows = await this.prisma.equipment.findMany({
      where: { plant_id: plantId, is_active: true, status_code: 'IN_SERVICE' }, orderBy: { equipment_code: 'asc' },
      select: { equipment_id: true, equipment_code: true, equipment_name: true, equipment_type_code: true },
    });
    return rows.map((row) => ({
      targetId: Number(row.equipment_id), code: row.equipment_code, name: row.equipment_name, typeCode: row.equipment_type_code, cavityCount: null,
    }));
  }
}

export function labelIssue(issue: DocumentIssueSummary | undefined): LabelIssue {
  return { issueCount: issue?.issueCount ?? 0, lastIssuedAt: issue?.lastIssuedAt ?? null, lastPrintOutcome: issue?.lastPrintOutcome ?? null };
}

const plain = (text: string | undefined): string => (text ?? '').trim().toLowerCase();
