import { Prisma } from '@prisma/client';

import { moveLotsToPlantWithin } from './lot-plant';

describe('moveLotsToPlantWithin', () => {
  const PL11 = 3n;
  const PL13 = 4n;
  const setup = (lots: { lot_id: bigint; plant_id: bigint }[], taken: { lot_id: bigint; lot_no: string }[] = []) => {
    const sql: string[] = [];
    const client = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
        sql.push(strings.join('?'));
        return strings.join('?').includes('FOR UPDATE') ? lots : taken;
      }),
      lot: { updateMany: jest.fn() },
    };
    return { client, tx: client as unknown as Prisma.TransactionClient, sql };
  };

  it('LOT 의 소속 공장이 받는 공장으로 바뀐다 — 이미 그 공장인 LOT 은 건너뛴다', async () => {
    const { client, tx, sql } = setup([{ lot_id: 10n, plant_id: PL11 }, { lot_id: 11n, plant_id: PL13 }, { lot_id: 12n, plant_id: PL11 }]);

    expect(await moveLotsToPlantWithin(tx, { lotIds: [12n, 10n, 11n, 10n], toPlantId: PL13, updatedBy: 9n })).toEqual([10n, 12n]);

    expect(sql[0]).toMatch(/ORDER BY lot_id\s+FOR UPDATE/);
    expect(client.lot.updateMany).toHaveBeenCalledWith({
      where: { lot_id: { in: [10n, 12n] } },
      data: { plant_id: PL13, updated_by: 9n, version_no: { increment: 1 } },
    });
  });

  it('받는 공장에 같은 번호 LOT 이 있으면 409 로 거절하고 아무것도 바꾸지 않는다', async () => {
    const { client, tx } = setup([{ lot_id: 10n, plant_id: PL11 }, { lot_id: 12n, plant_id: PL11 }], [{ lot_id: 12n, lot_no: 'A|1000|261225|S|0007' }]);

    await expect(moveLotsToPlantWithin(tx, { lotIds: [10n, 12n], toPlantId: PL13 })).rejects.toMatchObject({
      status: 409, conflict: { code: 'LOT_NO_TAKEN', message: expect.stringContaining('A|1000|261225|S|0007') },
    });
    expect(client.lot.updateMany).not.toHaveBeenCalled();
  });

  it('모두 이미 받는 공장 소속이면 번호를 보지도 바꾸지도 않는다', async () => {
    const { client, tx } = setup([{ lot_id: 11n, plant_id: PL13 }]);

    expect(await moveLotsToPlantWithin(tx, { lotIds: [11n], toPlantId: PL13 })).toEqual([]);
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    expect(client.lot.updateMany).not.toHaveBeenCalled();
  });
});
