-- 자동 보충이 관리 품목 말고도 배포된 W/O 의 출고 예정으로 생산 창고를 채운다(사용자 결정 2026-12-09).
-- 결과 줄에 무엇 때문에 본 품목인지와, 그때 센 출고 예정(생산일이 3근무일 뒤까지)을 남긴다.
-- 기존 행은 기본값 MANAGED·0 으로 옛 뜻 그대로다. 배포 중 옛 코드가 넣는 행도 기본값을 받는다.
ALTER TABLE logistics.replenishment_run_line
    ADD COLUMN basis_code varchar(10) NOT NULL DEFAULT 'MANAGED',
    ADD COLUMN demand_qty decimal(20, 6) NOT NULL DEFAULT 0,
    ADD CONSTRAINT ck_replenishment_run_line_basis CHECK (basis_code IN ('MANAGED', 'DEMAND', 'BOTH'));

COMMENT ON COLUMN logistics.replenishment_run_line.basis_code IS
    'MANAGED(관리 품목만) | DEMAND(관리 품목 아님 · 출고 예정 때문) | BOTH(관리 품목이고 출고 예정도 있음)';
COMMENT ON COLUMN logistics.replenishment_run_line.demand_qty IS
    '계산 당시 이 생산 창고의 출고 예정 가운데 생산일이 3근무일 뒤까지인 배포된 W/O 의 양';
