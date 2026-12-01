-- 피처 017 최종 마감 일괄 매칭(omf-all-around#363) — W/O 최종 마감 표·자재 사용량 칸·배포 전 마감 W/O 의 LEGACY 줄·권한.
-- ⭐ forward-only — 새 표와 NULL 칸을 더하기만 한다. 마감 불변 트리거(trg_work_order_closed_immutable)는 고치지 않는다(R-1).

-- ① 최종 마감 — W/O 하나에 한 줄. 줄이 있으면 최종 마감됨(W/O 상태는 CLOSED 그대로 · FR-008).
--    추가만 한다 — 고치거나 지우는 경로가 없다(최종 마감 취소 없음 · FR-011).
CREATE TABLE production.work_order_final_close (
    work_order_id           bigint      PRIMARY KEY REFERENCES production.work_order(work_order_id),
    finalized_at            timestamptz NOT NULL,
    finalized_by            bigint      REFERENCES app.app_user(app_user_id),
    method_code             varchar(20) NOT NULL,
    matched_relation_count  integer     NOT NULL DEFAULT 0,
    created_at              timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ck_work_order_final_close_method CHECK (method_code IN ('MANUAL', 'AUTO', 'TRACKING', 'LEGACY')),
    CONSTRAINT ck_work_order_final_close_count CHECK (matched_relation_count >= 0)
);
COMMENT ON TABLE production.work_order_final_close IS
  'W/O 최종 마감(피처 017) — 줄이 있으면 그 W/O 는 투입·실적·정정·불량을 받지 않고, 자재 LOT ↔ 생산 LOT 매칭이 이때 만들어진다';
COMMENT ON COLUMN production.work_order_final_close.finalized_by IS '관리웹 계정(MANUAL). 자동(AUTO)·연동(TRACKING)·배포 전 마감(LEGACY)은 NULL';
COMMENT ON COLUMN production.work_order_final_close.method_code IS
  'MANUAL 관리웹 · AUTO 자동 최종 마감 러너 · TRACKING 추적 시스템 연동 마감 · LEGACY 017 배포 전에 마감된 W/O(추적은 옛 계보 그대로)';
COMMENT ON COLUMN production.work_order_final_close.matched_relation_count IS '최종 마감 때 만든 매칭 줄(trace.lot_relation) 수';

-- ② 매칭 줄의 자재 사용량 — 재료 LOT(자재·반제품)에서 이 생산 LOT 으로 덜어 낸 양과 그 단위(재료 LOT 재고 단위).
--    relation_qty 는 지금 뜻(관여 생산 수량) 그대로다. 옛 줄·분할 줄은 NULL.
ALTER TABLE trace.lot_relation
    ADD COLUMN material_qty numeric(18, 6),
    ADD COLUMN material_uom_id bigint REFERENCES mdm.uom(uom_id),
    ADD CONSTRAINT ck_lot_relation_material_qty CHECK (material_qty IS NULL OR material_qty > 0),
    ADD CONSTRAINT ck_lot_relation_material_pair CHECK ((material_qty IS NULL) = (material_uom_id IS NULL));
COMMENT ON COLUMN trace.lot_relation.material_qty IS '최종 마감 매칭(피처 017)만 채운다 — 재료 LOT 에서 이 생산 LOT 으로 덜어 낸 양';
COMMENT ON COLUMN trace.lot_relation.material_uom_id IS 'material_qty 의 단위(재료 LOT 재고 단위) — material_qty 와 함께 있거나 함께 비어 있다';

-- ③ 배포 전에 마감된 W/O — 최종 마감된 것으로 본다(LEGACY). 추적은 지금 계보(없으면 W/O 단위)를 그대로 읽는다(SC-007 · R-11).
INSERT INTO production.work_order_final_close (work_order_id, finalized_at, finalized_by, method_code, matched_relation_count)
SELECT work_order_id, now(), NULL, 'LEGACY', 0
  FROM production.work_order
 WHERE closed_at IS NOT NULL
ON CONFLICT (work_order_id) DO NOTHING;

-- ④ 권한 — W/O 최종 마감(W-02-05-FINAL)은 W/O 마감(W-02-05) 보유 역할에 준다(20261127190000 선례).
INSERT INTO app.role_permission (role_id, permission_code)
SELECT rp.role_id, 'W-02-05-FINAL'
  FROM app.role_permission rp
 WHERE rp.permission_code = 'W-02-05'
ON CONFLICT (role_id, permission_code) DO NOTHING;
