-- 개발(테스트) 서버 전용: PDA 에 남은 적치 · 피킹 건 정리 (사용자 결정 2026-12-23 「DB 에서 직접 지우기」 · 「재고는 두고 목록에서만 빼기」)
-- 지움: REGISTERED 자재 출고 피킹(+줄 · 예약, 다른 피킹 없는 출고 요청) · PENDING 적치 지시 (모든 공장)
-- 바꿈: 적치 대기 LOT(어제 입하·입고 문서만 지워진 LOT) 의 출처를 STOCK_DIRECT_REGISTRATION 으로 — 재고 · 원장은 그대로
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL session_replication_role = replica;

CREATE TEMP TABLE del_pick ON COMMIT DROP AS
SELECT p.picking_order_id, p.picking_order_no, p.source_document_id mir_id FROM logistics.picking_order p JOIN mdm.warehouse w ON w.warehouse_id=p.warehouse_id
 WHERE p.status_code='REGISTERED' AND NOT p.whole_lot AND p.source_document_type_code='MATERIAL_ISSUE_REQUEST';
CREATE TEMP TABLE del_mir ON COMMIT DROP AS
SELECT DISTINCT d.mir_id FROM del_pick d
 WHERE NOT EXISTS (SELECT 1 FROM logistics.picking_order o WHERE o.source_document_type_code='MATERIAL_ISSUE_REQUEST' AND o.source_document_id=d.mir_id
                    AND o.picking_order_id NOT IN (SELECT picking_order_id FROM del_pick));
CREATE TEMP TABLE del_task ON COMMIT DROP AS
SELECT t.putaway_task_id, t.putaway_task_no, t.lot_id FROM logistics.putaway_task t JOIN trace.lot l ON l.lot_id=t.lot_id WHERE t.status_code='PENDING';
CREATE TEMP TABLE pend_lot ON COMMIT DROP AS
SELECT l.plant_id, l.lot_id, l.lot_no, i.item_code, l.source_type_code, l.initial_qty,
       EXISTS (SELECT 1 FROM inventory.inventory_balance b WHERE b.lot_id=l.lot_id) has_bal,
       EXISTS (SELECT 1 FROM inventory.inventory_transaction_line x WHERE x.lot_id=l.lot_id) has_ledger
  FROM trace.lot l JOIN mdm.item i ON i.item_id=l.item_id LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id=l.inbound_lot_id
 WHERE l.status_code IN ('NORMAL','DEFECTIVE') AND l.source_type_code = 'INBOUND_RECEIPT_LINE' AND l.inbound_lot_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM logistics.inbound_receipt_line rl WHERE rl.inbound_receipt_line_id=l.source_id)
   AND NOT EXISTS (SELECT 1 FROM logistics.goods_receipt_line g JOIN logistics.goods_receipt r ON r.goods_receipt_id=g.goods_receipt_id WHERE g.lot_id=l.lot_id AND r.status_code IN ('POSTED','CANCEL_REQUESTED'))
   AND NOT EXISTS (SELECT 1 FROM logistics.putaway_task t WHERE t.lot_id=l.lot_id AND t.status_code='PENDING');

\echo '== 지울 피킹 지시'
SELECT d.picking_order_no, m.issue_request_no, m.status_code mir_st, (d.mir_id IN (SELECT mir_id FROM del_mir)) mir_del,
       (SELECT count(*) FROM logistics.picking_line pl WHERE pl.picking_order_id=d.picking_order_id) lines
  FROM del_pick d LEFT JOIN logistics.material_issue_request m ON m.material_issue_request_id=d.mir_id;
\echo '== 지울 적치 지시'
SELECT d.putaway_task_no, l.lot_no FROM del_task d JOIN trace.lot l ON l.lot_id=d.lot_id;
\echo '== 출처를 바꿀 LOT (입하 줄이 이미 없는 것만)'
SELECT * FROM pend_lot ORDER BY lot_id;

DO $$ DECLARE r record; n bigint; m bigint; BEGIN
  -- 1) 피킹 예약 풀기: 남은 예약 수량을 그 자리 잔액에서 뺀다
  FOR r IN SELECT v.* FROM inventory.inventory_reservation v JOIN logistics.picking_line pl ON pl.inventory_reservation_id=v.inventory_reservation_id
            WHERE pl.picking_order_id IN (SELECT picking_order_id FROM del_pick) AND v.reserved_qty - v.released_qty - v.consumed_qty > 0 LOOP
    SELECT count(*) INTO m FROM inventory.inventory_balance b WHERE b.location_id=r.location_id AND b.item_id=r.item_id AND b.lot_id IS NOT DISTINCT FROM r.lot_id AND b.reserved_qty > 0;
    IF m <> 1 THEN RAISE EXCEPTION '예약 % 의 잔액 행이 % 개 — 멈춘다', r.reservation_no, m; END IF;
    UPDATE inventory.inventory_balance b SET reserved_qty = reserved_qty - (r.reserved_qty - r.released_qty - r.consumed_qty), updated_at=now()
     WHERE b.location_id=r.location_id AND b.item_id=r.item_id AND b.lot_id IS NOT DISTINCT FROM r.lot_id AND b.reserved_qty > 0;
    RAISE NOTICE 'UPD 잔액 예약 풀기 % = %', r.reservation_no, r.reserved_qty - r.released_qty - r.consumed_qty;
  END LOOP;
  CREATE TEMP TABLE del_res ON COMMIT DROP AS SELECT inventory_reservation_id FROM logistics.picking_line
   WHERE picking_order_id IN (SELECT picking_order_id FROM del_pick) AND inventory_reservation_id IS NOT NULL;
  DELETE FROM logistics.picking_line WHERE picking_order_id IN (SELECT picking_order_id FROM del_pick); GET DIAGNOSTICS n=ROW_COUNT; RAISE NOTICE 'DEL picking_line = %', n;
  DELETE FROM inventory.inventory_reservation WHERE inventory_reservation_id IN (SELECT inventory_reservation_id FROM del_res); GET DIAGNOSTICS n=ROW_COUNT; RAISE NOTICE 'DEL inventory_reservation = %', n;
  DELETE FROM logistics.picking_order WHERE picking_order_id IN (SELECT picking_order_id FROM del_pick); GET DIAGNOSTICS n=ROW_COUNT; RAISE NOTICE 'DEL picking_order = %', n;
  DELETE FROM logistics.material_issue_request_line WHERE material_issue_request_id IN (SELECT mir_id FROM del_mir); GET DIAGNOSTICS n=ROW_COUNT; RAISE NOTICE 'DEL material_issue_request_line = %', n;
  DELETE FROM logistics.material_issue_request WHERE material_issue_request_id IN (SELECT mir_id FROM del_mir); GET DIAGNOSTICS n=ROW_COUNT; RAISE NOTICE 'DEL material_issue_request = %', n;
  -- 2) 적치 지시
  DELETE FROM logistics.putaway_task WHERE putaway_task_id IN (SELECT putaway_task_id FROM del_task); GET DIAGNOSTICS n=ROW_COUNT; RAISE NOTICE 'DEL putaway_task = %', n;
  -- 3) 입하 문서가 지워진 적치 대기 LOT: 재고는 그대로, 출처만 직접 등록으로
  UPDATE trace.lot SET source_type_code='STOCK_DIRECT_REGISTRATION', updated_at=now() WHERE lot_id IN (SELECT lot_id FROM pend_lot); GET DIAGNOSTICS n=ROW_COUNT; RAISE NOTICE 'UPD lot 출처 = %', n;
END $$;

-- 4) 고아 정리: 비울 수 있으면 NULL, NOT NULL 이면 멈춤(줄 표만 연쇄 허용). 바뀌지 않을 때까지 반복
DO $$ DECLARE r record; n bigint; changed boolean := true; rounds int := 0; cond text; nullable boolean; BEGIN
  WHILE changed AND rounds < 10 LOOP
    changed := false; rounds := rounds + 1;
    FOR r IN SELECT c.conrelid::regclass child, c.confrelid::regclass parent, c.conkey, c.confkey FROM pg_constraint c JOIN pg_class cc ON cc.oid=c.conrelid JOIN pg_class pc ON pc.oid=c.confrelid
              WHERE c.contype='f' AND c.conparentid = 0 AND NOT cc.relispartition AND NOT pc.relispartition
                AND c.confrelid IN ('logistics.picking_order'::regclass,'logistics.picking_line'::regclass,'inventory.inventory_reservation'::regclass,'logistics.material_issue_request'::regclass,
                                    'logistics.material_issue_request_line'::regclass,'logistics.putaway_task'::regclass) LOOP
      SELECT string_agg(format('ch.%I IS NOT NULL', a.attname), ' AND ') || ' AND NOT EXISTS (SELECT 1 FROM ' || r.parent::text || ' p WHERE ' ||
             string_agg(format('p.%I = ch.%I', pa.attname, a.attname), ' AND ') || ')', bool_and(NOT a.attnotnull)
        INTO cond, nullable
        FROM unnest(r.conkey, r.confkey) k(ck, pk) JOIN pg_attribute a ON a.attrelid = r.child AND a.attnum = k.ck JOIN pg_attribute pa ON pa.attrelid = r.parent AND pa.attnum = k.pk;
      EXECUTE format('SELECT count(*) FROM %s ch WHERE %s', r.child, cond) INTO n;
      CONTINUE WHEN n = 0;
      changed := true;
      IF nullable THEN
        EXECUTE format('UPDATE %s ch SET %s WHERE %s', r.child,
          (SELECT string_agg(format('%I = NULL', a.attname), ', ') FROM unnest(r.conkey) ck JOIN pg_attribute a ON a.attrelid=r.child AND a.attnum=ck), cond);
        RAISE NOTICE 'NULL %(→%) = %', r.child, r.parent, n;
      ELSE
        RAISE EXCEPTION '% 에 지운 % 를 가리키는 NOT NULL 행 % 건 — 멈춘다', r.child, r.parent, n;
      END IF;
    END LOOP;
  END LOOP;
  IF changed THEN RAISE EXCEPTION '고아 정리가 10회 안에 끝나지 않았다'; END IF;
  RAISE NOTICE '고아 정리 끝 (반복 %)', rounds;
END $$;

SET LOCAL session_replication_role = origin;
\echo '== 남은 수'
SELECT (SELECT count(*) FROM logistics.picking_order p JOIN mdm.warehouse w ON w.warehouse_id=p.warehouse_id WHERE p.status_code='REGISTERED' AND NOT p.whole_lot AND p.source_document_type_code='MATERIAL_ISSUE_REQUEST') pick_left,
       (SELECT count(*) FROM logistics.putaway_task t JOIN trace.lot l ON l.lot_id=t.lot_id WHERE t.status_code='PENDING') task_left,
       (SELECT count(*) FROM inventory.inventory_balance WHERE reserved_qty < 0 OR picked_qty < 0) neg_bal,
       (SELECT count(*) FROM trace.lot l LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id=l.inbound_lot_id
         WHERE l.status_code IN ('NORMAL','DEFECTIVE') AND l.source_type_code IN ('INBOUND_RECEIPT_LINE','LOT_SPLIT')
           AND (l.inbound_lot_id IS NULL OR il.status_code='RECEIVED')
           AND NOT EXISTS (SELECT 1 FROM logistics.goods_receipt_line g JOIN logistics.goods_receipt r ON r.goods_receipt_id=g.goods_receipt_id WHERE g.lot_id=l.lot_id AND r.status_code IN ('POSTED','CANCEL_REQUESTED'))
           AND NOT EXISTS (SELECT 1 FROM logistics.putaway_task t WHERE t.lot_id=l.lot_id AND t.status_code='PENDING')) pend_lot_left;
\if :{?dry}
ROLLBACK;
\echo DRY-RUN 롤백
\else
COMMIT;
\echo 커밋
\endif
