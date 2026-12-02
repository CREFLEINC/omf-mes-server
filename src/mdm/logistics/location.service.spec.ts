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
