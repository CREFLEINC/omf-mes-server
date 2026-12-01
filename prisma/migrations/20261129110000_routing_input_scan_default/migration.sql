-- 피처 017(omf-all-around#363) — Routing 공정 줄 「자재 투입 관리」를 「투입 스캔 사용」 뜻으로 쓴다(FR-025·026 · R-10).
-- 켜짐: 투입 스캔이 최종 마감 매칭 재료 · 꺼짐: POP 투입을 받지 않고 출고된 자재로 매칭한다.
-- 새 줄 기본값은 켜짐이고, 지금 줄은 확정 Rev 까지 모두 켠다(확정 Rev 잠금은 앱 계층이라 DB 는 막지 않는다).
-- 추적 시스템 연동이 만든 자동 Routing(코드 `RT-<품목 코드>-01` · auto-routing.ts)의 줄만 꺼짐으로 둔다 — 연동은 백플러시 투입을 남긴다.
ALTER TABLE planning.routing_operation ALTER COLUMN material_input_managed SET DEFAULT true;

UPDATE planning.routing_operation ro
   SET material_input_managed = true
 WHERE ro.material_input_managed = false
   AND NOT EXISTS (
       SELECT 1
         FROM planning.routing r
         JOIN mdm.item i ON i.item_id = r.item_id
        WHERE r.routing_id = ro.routing_id
          AND r.routing_code = 'RT-' || i.item_code || '-01');

COMMENT ON COLUMN planning.routing_operation.material_input_managed IS
  '투입 스캔 사용(피처 017) — 켜짐: POP 투입 스캔이 최종 마감 매칭 재료 · 꺼짐: 투입을 받지 않고 W/O 출고(또는 앞 공정 반제품)로 매칭. W/O 는 배포 때 가리킨 줄을 따른다';
