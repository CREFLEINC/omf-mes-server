import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CUSTOMS_LOOKUP, CustomsLookup } from './customs-clearance';
import { erpSyncConfig } from './erp-sync.config';
import { RelayClient } from './relay-client';

/**
 * ERP 통관번호 함수(`ERP_CC_FUNCTION`) — 화면 버튼 · 구매입고 보내기 · 입하 LOT 최종 마감(사용자 결정 2026-12-14)이 함께 쓴다.
 * 보내기 실행기의 연결 풀과 나눈다. 함수가 설정되지 않았으면 `null` 이다.
 */
@Module({
  providers: [
    {
      provide: CUSTOMS_LOOKUP,
      inject: [ConfigService],
      useFactory: (config: ConfigService): (CustomsLookup & { onModuleDestroy(): Promise<void> }) | null => {
        const settings = erpSyncConfig(config);
        const fn = settings.customsFunction;
        if (fn === null) return null;
        const relay = new RelayClient(settings.relay);
        return { find: (poNo, poSeq) => relay.customsClearances(fn, poNo, poSeq), onModuleDestroy: () => relay.close() };
      },
    },
  ],
  exports: [CUSTOMS_LOOKUP],
})
export class CustomsLookupModule {}
