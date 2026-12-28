import { actionPendingSql, disposalRequestedSql, reinstateRemainingSql } from './disposition-pending';
import { dispositionCountQuery, dispositionRowsQuery } from './disposition-query';

describe('disposition pending (omf-all-around#375)', () => {
  it('measures the reinstate remainder against the decision qty for NORMAL and the applied concession qty for CONCESSION', () => {
    const sql = reinstateRemainingSql('d');
    expect(sql).toContain("WHEN d.disposition_type_code IN ('NORMAL', 'REWORK') THEN d.decision_qty");
    expect(sql).toContain("c.status_code = 'APPROVED'");
    expect(sql).toContain('sum(tl.received_qty)');
    expect(sql).toContain('t.disposition_decision_id = d.disposition_decision_id');
  });

  it('counts a disposal request as live unless it is a registered issue whose approval was rejected', () => {
    const sql = disposalRequestedSql('d');
    expect(sql).toContain("rgi.status_code IN ('REGISTERED', 'POSTED', 'CANCEL_REQUESTED')");
    expect(sql).toContain("NOT (rgi.status_code = 'REGISTERED' AND rar.status_code IS NOT DISTINCT FROM 'REJECTED')");
    // 공장간 반송의 반품 처분은 반송 이동이 그 요청이다.
    expect(sql).toContain('rrt.return_decision_id = d.disposition_decision_id');
  });

  it('treats NORMAL/CONCESSION by remainder and SCRAP/RETURN by live request, and nothing else', () => {
    const sql = actionPendingSql('d');
    expect(sql).toContain("d.disposition_type_code IN ('NORMAL', 'CONCESSION')");
    expect(sql).toContain("d.disposition_type_code = 'REWORK' AND EXISTS");
    expect(sql).toContain("rl.status_code = 'NORMAL'");
    expect(sql).toContain("d.disposition_type_code IN ('SCRAP', 'RETURN') AND NOT (EXISTS");
    // 폐기만 뺄 재고가 남았는지 본다.
    expect(sql).toContain("AND (d.disposition_type_code <> 'SCRAP' OR EXISTS");
  });

  it('adds the item type and pending filters only when asked, to rows and count alike', () => {
    const page = { skip: 0, take: 50 };
    expect(dispositionRowsQuery({}, page).sql).not.toContain('item_type_code = ANY');
    const asked = { itemTypeCode: ['FINISHED', 'MERCHANDISE'], actionPending: true };
    for (const { sql, params } of [dispositionRowsQuery(asked, page), dispositionCountQuery(asked)]) {
      expect(sql).toMatch(/i\.item_type_code = ANY\(\$\d+::text\[\]\)/);
      expect(sql).toContain("d.disposition_type_code IN ('NORMAL', 'CONCESSION')");
      expect(params).toContainEqual(['FINISHED', 'MERCHANDISE']);
    }
    expect(dispositionCountQuery({ actionPending: false }).sql).toContain('NOT (');
  });
});
