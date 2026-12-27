import type { Request } from 'express';

import { outOfTerminalScope } from '../../auth/terminal-access';
import type { TerminalContext } from '../../auth/terminal-context';
import { positiveId } from '../../auth/terminal-query';
import { PrismaService } from '../../prisma/prisma.service';

export async function assertTerminalLotReadScope(
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
): Promise<void> {
  switch (key) {
    case 'GET /trace/lots/{lotId}':
    case 'GET /trace/lots/{lotId}/holds':
      await assertTerminalLot(prisma, terminal, request.params.lotId);
      break;
    case 'GET /trace/serial-numbers':
      await assertTerminalLot(prisma, terminal, request.query.lotId);
      break;
    default:
      throw outOfTerminalScope();
  }
}

/** 단말 공장의 LOT 인가. */
export async function assertTerminalLot(prisma: PrismaService, terminal: TerminalContext, value: unknown): Promise<void> {
  const id = positiveId(value);
  const row = id === null ? null : await prisma.lot.findFirst({
    where: { lot_id: id, plant_id: terminal.plantId }, select: { lot_id: true },
  });
  if (!row) throw outOfTerminalScope();
}
