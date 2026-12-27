-- W/O 의 양품 합(성능 2단계) — ERP W/O 목록·계획 수량이 실적 전부를 더하지 않고 읽는다. 정정된 실적은 정정본만 센다(`plan-quantity.ts` 와 같은 식).
-- W/O 표의 칸으로 두지 않는다 — 마감된 W/O 는 수정이 막혀 있고(trg_work_order_closed_immutable), 고치면 취소 시각으로 읽는 updated_at 이 바뀐다.
-- DB 가 맞춘다 — 블루-그린으로 바뀌는 동안 옛 서버가 쓴 실적과 손으로 고친 자료도 빠지지 않는다.
CREATE TABLE production.work_order_result_total (
    work_order_id bigint PRIMARY KEY REFERENCES production.work_order (work_order_id) ON DELETE CASCADE,
    good_qty      numeric(20,6) NOT NULL DEFAULT 0
);
COMMENT ON TABLE production.work_order_result_total IS 'W/O 의 양품 합 — 실적을 쓸 때 트리거가 다시 센다. 행이 없으면 실적이 없다.';

CREATE FUNCTION production.refresh_work_order_result_total() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_id bigint;
BEGIN
    FOR v_id IN
        SELECT DISTINCT x FROM unnest(ARRAY[
            CASE WHEN TG_OP <> 'DELETE' THEN NEW.work_order_id END,
            CASE WHEN TG_OP <> 'INSERT' THEN OLD.work_order_id END]) x
         WHERE x IS NOT NULL ORDER BY x
    LOOP
        -- 합계 행을 먼저 잠근다. 다음 문장이 잠금을 얻은 뒤의 실적을 읽어야 같은 W/O 에 동시에 쓴 실적이 빠지지 않는다.
        INSERT INTO production.work_order_result_total AS t (work_order_id) VALUES (v_id)
            ON CONFLICT (work_order_id) DO UPDATE SET good_qty = t.good_qty;
        UPDATE production.work_order_result_total t
           SET good_qty = (SELECT COALESCE(sum(r.good_qty), 0) FROM production.production_result r
                            WHERE r.work_order_id = v_id
                              AND NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = r.production_result_id))
         WHERE t.work_order_id = v_id;
    END LOOP;
    RETURN NULL;
END;
$$;

-- 트리거를 채우기보다 먼저 만든다 — 만드는 동안 실적 쓰기가 멈추므로 채우는 사이에 들어온 실적이 빠지지 않는다.
CREATE TRIGGER trg_production_result_refresh_total
    AFTER INSERT OR DELETE OR UPDATE OF work_order_id, good_qty, corrects_production_result_id ON production.production_result
    FOR EACH ROW EXECUTE FUNCTION production.refresh_work_order_result_total();

INSERT INTO production.work_order_result_total (work_order_id, good_qty)
SELECT r.work_order_id, sum(r.good_qty) FROM production.production_result r
 WHERE NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = r.production_result_id)
 GROUP BY r.work_order_id;

-- TRUNCATE 는 행 트리거를 부르지 않는다.
CREATE FUNCTION production.clear_work_order_result_total() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM production.work_order_result_total;
    RETURN NULL;
END;
$$;
CREATE TRIGGER trg_production_result_clear_total
    AFTER TRUNCATE ON production.production_result
    FOR EACH STATEMENT EXECUTE FUNCTION production.clear_work_order_result_total();
