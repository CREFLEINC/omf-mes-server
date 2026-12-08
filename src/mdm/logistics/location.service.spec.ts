import { LocationService } from './location.service';

describe('위치 목록 — 품목 지정 위치(omf-all-around#376)', () => {
  const setup = () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { location: { findMany, count: jest.fn().mockResolvedValue(0) } };
    return { service: new LocationService(prisma as never), findMany };
  };

  it('itemId 만 주면 창고 없이 그 품목을 지정 품목으로 둔 위치를 찾는다', async () => {
    const { service, findMany } = setup();
    await service.list({ itemId: 10 });
    expect(findMany.mock.calls[0][0].where).toMatchObject({ location_item: { some: { item_id: 10 } } });
  });

  it('창고 · 코드 · 품목이 모두 없으면 종전처럼 400 이다', async () => {
    const { service } = setup();
    await expect(service.list({})).rejects.toMatchObject({ status: 400 });
  });
});

describe('위치 목록 — 단말은 자기 공장 위치만(omf-all-around#468)', () => {
  const setup = () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { location: { findMany, count: jest.fn().mockResolvedValue(0) } };
    return { service: new LocationService(prisma as never), findMany };
  };

  it('단말이 창고 없이 코드로 찾으면 단말 공장 창고의 위치로 좁힌다 — 남의 공장 위치는 없는 코드와 같은 빈 목록', async () => {
    const { service, findMany } = setup();
    await service.list({ locationCode: 'WH29-A01' }, 3n);
    expect(findMany.mock.calls[0][0].where).toMatchObject({ location_code: 'WH29-A01', warehouse: { plant_id: 3n } });
  });

  it('사용자 세션(단말 아님)은 종전처럼 공장으로 좁히지 않는다', async () => {
    const { service, findMany } = setup();
    await service.list({ locationCode: 'WH29-A01' });
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('warehouse');
  });
});
