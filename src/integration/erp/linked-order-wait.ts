import { Prisma } from '@prisma/client';

import { IF_WO_CLOSE } from '../../core/outbox/outbox.service';

/**
 * MES 가 만든 오더에 이은 ERP W/O 가 취소됐으면 그 생산입고는 실패로 두지 않고 기다린다(`im` 은 송신 메시지의 별칭).
 * MES W/O 대상만 본다 — 재고 직접 등록(STOCK_DIRECT_REGISTRATION)의 id 가 우연히 같은 W/O 를 가리키지 않게.
 */
export const WAITS_FOR_LINKED_ORDER = Prisma.sql`(im.interface_code = ${IF_WO_CLOSE} AND im.target_type_code = 'WORK_ORDER' AND im.sent_at IS NULL AND EXISTS (
  SELECT 1 FROM production.work_order w
    JOIN planning.production_plan p USING (production_plan_id)
    JOIN planning.production_order o USING (production_order_id)
   WHERE w.work_order_id = im.target_id AND o.is_mes_internal AND o.erp_linked_at IS NOT NULL AND o.status_code = 'CANCELLED'))`;
