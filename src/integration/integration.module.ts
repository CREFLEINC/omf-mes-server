import { Module } from '@nestjs/common';

import { IdempotencyModule } from '../common/idempotency';
import { PrismaModule } from '../prisma/prisma.module';
import { ErpSyncModule } from './erp/erp-sync.module';
import { ErpPlantSettingController } from './erp/plant-setting.controller';
import { ErpPlantSettingService } from './erp/plant-setting.service';
import { TrackingSystemModule } from './tracking-system/tracking-system.module';
import { ZaloModule } from './zalo/zalo.module';
import { InterfaceDefinitionController } from './interface/interface-definition.controller';
import {
  IntegrationMessageBatchController,
  IntegrationMessageController,
} from './message/integration-message.controller';
import { OutboundItemSettingController } from './outbound/outbound-item-setting.controller';
import { OutboundItemSettingService } from './outbound/outbound-item-setting.service';
import { IntegrationMessageService } from './message/integration-message.service';
import { SendContentService } from './message/send-content.service';
import { InterfaceDefinitionService } from './interface/interface-definition.service';

/**
 * 계약 최상위 경로 `/integration` — 연계 정의·메시지·송신 항목 설정.
 * (`docs/server-architecture.md` §1 「모듈 배치는 계약 경로를 따른다」)
 */
@Module({
  imports: [PrismaModule, IdempotencyModule, ErpSyncModule, ZaloModule, TrackingSystemModule],
  controllers: [
    InterfaceDefinitionController,
    IntegrationMessageBatchController,
    IntegrationMessageController,
    OutboundItemSettingController,
    ErpPlantSettingController,
  ],
  providers: [
    InterfaceDefinitionService,
    IntegrationMessageService,
    SendContentService,
    OutboundItemSettingService,
    ErpPlantSettingService,
  ],
})
export class IntegrationModule {}
