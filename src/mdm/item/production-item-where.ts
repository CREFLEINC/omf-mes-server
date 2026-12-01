import type { Prisma } from '@prisma/client';

import { localDate } from '../../planning/production-plan/plan-window';
import { usableWhere } from '../../planning/routing/routing.service';

export function productionItemWhere(plantId: bigint, timezone: string): Prisma.itemWhereInput {
  const date = localDate(new Date(), timezone);
  const today = new Date(date);
  return {
    is_active: true,
    item_type_code: { in: ['FINISHED', 'SEMI_FINISHED'] },
    bom: {
      some: {
        status_code: 'CONFIRMED',
        effective_from: { lte: today },
        AND: [
          { OR: [{ plant_id: null }, { plant_id: plantId }] },
          { OR: [{ effective_to: null }, { effective_to: { gte: today } }] },
        ],
      },
    },
    routing: { some: { ...usableWhere(date), routing_operation: { some: {} } } },
  };
}
