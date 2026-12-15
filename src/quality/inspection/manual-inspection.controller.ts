import { Body, Controller, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Put, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { ifMatchVersion, setEtag } from '../../common/optimistic-lock';
import { InspectionRequestDetailView, InspectionRequestService } from './inspection-request.service';
import { InspectionRequestManualCreate } from './manual-inspection-input';
import { ManualInspectionEditService } from './manual-inspection-edit.service';
import { ManualInspectionService } from './manual-inspection.service';

/**
 * 검사 수동 등록(사용자 결정 2026-12-15). 컬렉션 액션이라 접두어를 `quality` 에 둔다(`inspection-plans:readiness` 와 같은 이유).
 * 응답은 상세 조회와 같은 모양이라 커밋 뒤 상세를 다시 읽어 낸다(재전송도 지금 상세).
 */
@Controller('quality')
export class ManualInspectionController {
  constructor(
    private readonly manual: ManualInspectionService,
    private readonly edits: ManualInspectionEditService,
    private readonly requests: InspectionRequestService,
  ) {}

  @Post('inspection-requests\\:manual')
  @Contract('POST /quality/inspection-requests:manual')
  @HttpCode(HttpStatus.CREATED)
  async create(@Req() request: Request, @Body() body: InspectionRequestManualCreate): Promise<InspectionRequestDetailView> {
    const context = idempotencyContextOf(request, HttpStatus.CREATED, FAMILY_CONFLICT_CODE);
    const { inspectionRequestId } = await this.manual.create(request, context, body);
    return this.requests.detail(inspectionRequestId);
  }

  @Put('inspection-requests/:inspectionRequestId/manual')
  @Contract('PUT /quality/inspection-requests/{inspectionRequestId}/manual')
  async update(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('inspectionRequestId', ParseIntPipe) inspectionRequestId: number,
    @Body() body: InspectionRequestManualCreate,
  ): Promise<InspectionRequestDetailView> {
    const context = idempotencyContextOf(request, HttpStatus.OK, FAMILY_CONFLICT_CODE);
    await this.edits.update(request, context, inspectionRequestId, versionOf(request), body);
    return this.detailWithEtag(response, inspectionRequestId);
  }

  @Post('inspection-requests/:inspectionRequestId\\:cancel')
  @Contract('POST /quality/inspection-requests/{inspectionRequestId}:cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('inspectionRequestId', ParseIntPipe) inspectionRequestId: number,
    @Body() body: { reason?: string },
  ): Promise<InspectionRequestDetailView> {
    const context = idempotencyContextOf(request, HttpStatus.OK, FAMILY_CONFLICT_CODE);
    await this.edits.cancel(request, context, inspectionRequestId, versionOf(request), body.reason);
    return this.detailWithEtag(response, inspectionRequestId);
  }

  private async detailWithEtag(response: Response, inspectionRequestId: number): Promise<InspectionRequestDetailView> {
    const detail = await this.requests.detail(inspectionRequestId);
    setEtag(response, detail.versionNo);
    return detail;
  }
}

/** If-Match 는 필수(`IfMatchVersion`)라 가드가 이미 막았다. */
function versionOf(request: Request): number {
  const version = ifMatchVersion(request);
  if (version === undefined) throw new Error('If-Match 가 없는데 가드를 지났다 — 계약 선언과 가드가 어긋났다');
  return version;
}
