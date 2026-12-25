import { MAT_MOVE, OTHER_ISSUE } from '../rcv-tables';
import { inMoveOrder } from './move-order';

const move = (name: string, from: string, to: string, ...items: string[]) => ({
  name, tableName: MAT_MOVE.name, itemCodes: new Set(items),
  documentValues: { PLANT_CD: from.slice(0, 1), FROM_SL_CD: from, TO_PLANT_CD: to.slice(0, 1), TO_SL_CD: to },
});
const names = (documents: { name: string }[]) => documents.map(({ name }) => name);

describe('inMoveOrder — 창고 이동 전표의 차례', () => {
  it('한 품목이 거쳐 간 차례로 놓는다 — 공장을 넘어도 같다', () => {
    expect(names(inMoveOrder([move('셋째', 'BX', 'BY', 'R'), move('둘째', 'AQ', 'BX', 'R'), move('첫째', 'AP', 'AQ', 'R', 'S')]))).toEqual(['첫째', '둘째', '셋째']);
  });

  it('같은 품목이 이어지지 않으면 받은 차례다', () => {
    expect(names(inMoveOrder([move('나중 창고', 'AQ', 'AR', 'S'), move('먼저 창고', 'AP', 'AQ', 'R')]))).toEqual(['나중 창고', '먼저 창고']);
  });

  it('서로 오간 창고는 받은 차례다 — 그 앞에 들어온 이동은 여전히 먼저다', () => {
    expect(names(inMoveOrder([move('가', 'AP', 'AQ', 'R'), move('오', 'AQ', 'AP', 'R'), move('들어옴', 'AO', 'AP', 'R')]))).toEqual(['들어옴', '가', '오']);
  });

  it('이동이 아닌 전표는 그대로 둔다', () => {
    const issue = (name: string) => ({ name, tableName: OTHER_ISSUE.name, itemCodes: new Set(['R']), documentValues: { PLANT_CD: 'A', SL_CD: 'AP' } });
    expect(names(inMoveOrder([issue('가'), issue('나')]))).toEqual(['가', '나']);
  });
});
