import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';
import { BatchInput, BatchLineView, checkBatch, validationView } from './stock-direct-registration-batch-rules';

/** 재고 직접 등록 엑셀 묶음(omf-all-around#495). */
@Injectable()
export class StockDirectRegistrationBatchService {
  constructor(private readonly prisma: PrismaService) {}

  /** 검사만 — 아무것도 쓰지 않는다. 줄 오류는 던지지 않고 줄마다 돌려준다. */
  async validate(input: BatchInput): Promise<{ lineCount: number; errorLineCount: number; lines: BatchLineView[] }> {
    return validationView(await checkBatch(this.prisma, input));
  }
}
