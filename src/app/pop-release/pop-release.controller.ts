import { Controller, Get, HttpStatus, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { loginRequired } from '../../auth/authentication.guard';
import { noQueryScope, TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { ContractException, ERROR_CODE } from '../../common/errors';
import type { components } from '../../contracts/app';
import { openPopInstaller, readLatestPopManifest } from './pop-release-storage';

@Controller('app/pop-releases')
export class PopReleaseController {
  @Get('latest')
  @Contract('GET /app/pop-releases/latest')
  @TerminalAccess(['POP'], noQueryScope)
  async latest(@Req() request: Request): Promise<components['schemas']['PopRelease']> {
    const { fileName: _fileName, ...release } = await this.latestManifest(request);
    return release;
  }

  @Get('latest/installer')
  @Contract('GET /app/pop-releases/latest/installer')
  @TerminalAccess(['POP'], noQueryScope)
  async installer(@Req() request: Request, @Res() response: Response): Promise<void> {
    const manifest = await this.latestManifest(request);
    const { stream, sizeBytes } = await openPopInstaller(manifest);
    if (response.destroyed) {
      stream.destroy();
      return;
    }

    response.status(HttpStatus.OK);
    response.setHeader('Content-Type', 'application/octet-stream');
    response.setHeader('Content-Length', sizeBytes);
    response.setHeader('ETag', `"${manifest.sha256}"`);
    response.setHeader('Content-Disposition', `attachment; filename="${manifest.fileName}"`);
    response.setHeader('Cache-Control', 'no-store');

    stream.once('error', () => response.destroy());
    response.once('close', () => stream.destroy());
    stream.pipe(response);
  }

  private async latestManifest(request: Request) {
    if (currentTerminal(request) === undefined) throw loginRequired();
    const manifest = await readLatestPopManifest();
    if (manifest === null) {
      throw new ContractException(HttpStatus.NOT_FOUND, [
        { scope: 'screen', code: ERROR_CODE.POP_RELEASE_NOT_FOUND, message: '게시된 POP 릴리스가 없습니다.' },
      ]);
    }
    return manifest;
  }
}
