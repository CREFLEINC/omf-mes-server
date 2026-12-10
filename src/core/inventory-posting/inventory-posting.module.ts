import { Module } from '@nestjs/common';

import { OutboxModule } from '../outbox';
import { InventoryPostingService } from './inventory-posting.service';

@Module({
  imports: [OutboxModule],
  providers: [InventoryPostingService],
  exports: [InventoryPostingService],
})
export class InventoryPostingModule {}
