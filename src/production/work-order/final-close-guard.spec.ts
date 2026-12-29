import { ContractException } from '../../common/errors';
import { FinalizedWriteAction, assertNotFinalized, finalizedWorkOrderIds } from './final-close-guard';

/** `$queryRaw` 대역 — 받은 SQL 조각을 남기고 정해 둔 행을 돌려준다. */
function db(rows: unknown[]) {
  const calls: string[] = [];
  return {
    calls,
    $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
      calls.push(strings.join('?'));
      return rows;
    }),
  } as unknown as { calls: string[]; $queryRaw: jest.Mock };
}

async function rejection(action: FinalizedWriteAction): Promise<ContractException> {
  try {
    await assertNotFinalized(db([{ finalized: true }]) as never, 7n, action);
  } catch (error) {
    return error as ContractException;
  }
  throw new Error('거절되지 않았다');
}

describe('최종 마감 잠금 판정 (피처 017 T008)', () => {
  it('US3-1·US3-2·FR-012 최종 마감 줄이 있으면 400 STATE_LOCKED·field=workOrderId·동작별 문구', async () => {
    const cases: [FinalizedWriteAction, string][] = [
      ['INPUT', '자재 사용이 확정된 W/O라 투입할 수 없습니다'],
      ['RESULT', '자재 사용이 확정된 W/O라 실적을 등록할 수 없습니다'],
      ['CORRECT', '자재 사용이 확정된 W/O라 실적을 정정할 수 없습니다'],
      ['DEFECT', '자재 사용이 확정된 W/O라 불량을 등록할 수 없습니다'],
    ];
    for (const [action, message] of cases) {
      const error = await rejection(action);
      expect(error.getStatus()).toBe(400);
      expect(error.errors).toEqual([{ scope: 'field', field: 'workOrderId', code: 'STATE_LOCKED', message }]);
    }
  });

  it('US3-3 최종 마감 줄이 없으면(POP 마감만) 통과한다 · 없는 W/O 도 통과한다(호출자가 거른다)', async () => {
    await expect(assertNotFinalized(db([{ finalized: false }]) as never, 7n, 'INPUT')).resolves.toBeUndefined();
    await expect(assertNotFinalized(db([]) as never, 7n, 'INPUT')).resolves.toBeUndefined();
  });

  it('R-3 W/O 행을 FOR SHARE 로 읽는다 — 최종 마감(FOR UPDATE)과 엇갈리지 않는다', async () => {
    const fake = db([{ finalized: false }]);
    await assertNotFinalized(fake as never, 7n, 'DEFECT');
    expect(fake.calls[0]).toMatch(/FOR SHARE OF w/);
    expect(fake.calls[0]).toMatch(/production\.work_order_final_close/);
  });

  it('여러 W/O 를 한 번에 — 빈 목록이면 묻지 않는다', async () => {
    const empty = db([]);
    expect(await finalizedWorkOrderIds(empty as never, [])).toEqual(new Set());
    expect(empty.$queryRaw).not.toHaveBeenCalled();
    const some = db([{ work_order_id: 3n }]);
    expect(await finalizedWorkOrderIds(some as never, [3n, 4n, 3n])).toEqual(new Set([3n]));
  });
});
