import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { ReferenceQuery, runIdempotent, runVersioned } from '../../common/master';
import { setEtag } from '../../common/optimistic-lock';
import { PagedResponse } from '../../common/pagination';
import { assertTerminalMdmReadScope } from '../terminal-access/terminal-mdm-read-scope';
import { CodeService } from './code.service';

/**
 * 공통코드 마스터. 화면은 `W-06-06`(공통코드·조직·작업자 마스터) 하나가 소유한다.
 *
 * 쓰기 여섯은 계약이 `Idempotency-Key` 를 요구하고, 수정·전이 넷은 `If-Match` 도 요구한다.
 * 헤더가 있는지는 가드가 이미 보았으므로(`#106`·`#107`) 여기서는 **값을 쓴다.**
 */
@Controller('mdm')
export class CodeController {
  constructor(
    private readonly codes: CodeService,
    private readonly idempotency: IdempotencyService,
  ) {}

  // ── 코드 그룹 ────────────────────────────────────────────────────────────

  @Get('code-groups')
  @Contract('GET /mdm/code-groups')
  listGroups(@Query() query: ReferenceQuery): Promise<PagedResponse<unknown>> {
    return this.codes.listGroups(query);
  }

  @Get('code-groups/:codeGroupId')
  @Contract('GET /mdm/code-groups/{codeGroupId}')
  async getGroup(
    @Param('codeGroupId', ParseIntPipe) codeGroupId: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    const { codeGroup, editability, versionNo } = await this.codes.getGroup(codeGroupId);
    // 계약이 이 자리에 ETag 를 선언했다 — 다음 쓰기의 If-Match 가 이 값을 담는다.
    setEtag(response, versionNo);
    // ⛔ 상세만 래퍼다(`CodeGroupDetailResponse`). 수정·전이는 본체를 낸다 — 계약이 그렇게 갈랐다.
    return { codeGroup, editability };
  }

  @Post('code-groups')
  @Contract('POST /mdm/code-groups')
  createGroup(@Req() request: Request, @Body() body: CodeGroupWrite): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () => this.codes.createGroup(body));
  }

  @Put('code-groups/:codeGroupId')
  @Contract('PUT /mdm/code-groups/{codeGroupId}')
  async updateGroup(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('codeGroupId', ParseIntPipe) codeGroupId: number,
    @Body() body: CodeGroupWrite,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'codeGroup', (version) =>
      this.codes.updateGroup(codeGroupId, version, body),
    );
  }

  @Post('code-groups/:codeGroupId\\:activate')
  @Contract('POST /mdm/code-groups/{codeGroupId}:activate')
  @HttpCode(HttpStatus.OK)
  activateGroup(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('codeGroupId', ParseIntPipe) codeGroupId: number,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'codeGroup', (version) =>
      this.codes.setGroupActive(codeGroupId, version, true),
    );
  }

  @Post('code-groups/:codeGroupId\\:deactivate')
  @Contract('POST /mdm/code-groups/{codeGroupId}:deactivate')
  @HttpCode(HttpStatus.OK)
  deactivateGroup(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('codeGroupId', ParseIntPipe) codeGroupId: number,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'codeGroup', (version) =>
      this.codes.setGroupActive(codeGroupId, version, false),
    );
  }

  // ── 코드 값 ──────────────────────────────────────────────────────────────

  @Get('code-values')
  @Contract('GET /mdm/code-values')
  // TRACKING_SYSTEM 은 마감 사유(`WORK_ORDER_COMPLETION_VARIANCE_REASON`)를 읽는다(flowtrack 연동 제안 §3-5).
  @TerminalAccess(['POP', 'MOBILE', 'TRACKING_SYSTEM'], assertTerminalMdmReadScope)
  listValues(
    @Query() query: ReferenceQuery & { codeGroupId?: number; codeGroupCode?: string },
  ): Promise<PagedResponse<unknown>> {
    return this.codes.listValues(query);
  }

  @Get('code-values/:codeValueId')
  @Contract('GET /mdm/code-values/{codeValueId}')
  async getValue(
    @Param('codeValueId', ParseIntPipe) codeValueId: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    const { codeValue, editability, versionNo } = await this.codes.getValue(codeValueId);
    setEtag(response, versionNo);
    return { codeValue, editability };
  }

  @Post('code-values')
  @Contract('POST /mdm/code-values')
  createValue(@Req() request: Request, @Body() body: CodeValueCreate): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () => this.codes.createValue(body));
  }

  @Put('code-values/:codeValueId')
  @Contract('PUT /mdm/code-values/{codeValueId}')
  updateValue(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('codeValueId', ParseIntPipe) codeValueId: number,
    @Body() body: CodeValueUpdate,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'codeValue', (version) =>
      this.codes.updateValue(codeValueId, version, body),
    );
  }

  @Post('code-values/:codeValueId\\:activate')
  @Contract('POST /mdm/code-values/{codeValueId}:activate')
  @HttpCode(HttpStatus.OK)
  activateValue(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('codeValueId', ParseIntPipe) codeValueId: number,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'codeValue', (version) =>
      this.codes.setValueActive(codeValueId, version, true),
    );
  }

  @Post('code-values/:codeValueId\\:deactivate')
  @Contract('POST /mdm/code-values/{codeValueId}:deactivate')
  @HttpCode(HttpStatus.OK)
  deactivateValue(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('codeValueId', ParseIntPipe) codeValueId: number,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'codeValue', (version) =>
      this.codes.setValueActive(codeValueId, version, false),
    );
  }

}

interface CodeGroupWrite {
  groupCode: string;
  groupName: string;
  description?: string | null;
}

interface CodeValueCreate {
  codeGroupId: number;
  code: string;
  codeName: string;
  nameKo?: string | null;
  nameVi?: string | null;
  displayOrder?: number;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
}

interface CodeValueUpdate {
  code: string;
  codeName: string;
  nameKo?: string | null;
  nameVi?: string | null;
  displayOrder: number;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
}
