-- 검사 항목 「검사 단위」에 밀리미터가 없다(사용자 지시 2026-11-30 · W-06-02). 단위는 관리 화면이 없어 여기서 넣는다.
-- 현장은 seed.ts 를 돌리지 않는다 — 운영 초기 데이터(`deploy/seed/mes-initial-data.sql`)처럼 있으면 덮지 않는다.
INSERT INTO mdm.uom (uom_code, uom_name, decimal_scale)
VALUES ('MM', '밀리미터', 3)
ON CONFLICT (uom_code) DO NOTHING;
