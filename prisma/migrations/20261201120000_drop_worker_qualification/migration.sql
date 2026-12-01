-- omf-all-around#373 — 작업자 자격 기능을 없앤다(사용자 결정 2026-12-01).
-- ⛔ 사용을 뗀 판(자격 API·4M 자격 경고·자격자 추천 제거)이 배포된 «다음» 릴리스에만 싣는다 —
--    블루-그린 전환 중 옛 판이 이 표와 코드 그룹을 본다.

DROP TABLE mdm.worker_qualification;

-- 자격 유형 코드 그룹 — 시드(seed.ts)에서도 뺐다. 이 그룹을 가리키는 컬럼은 위 표뿐이었다.
DELETE FROM mdm.code_value cv USING mdm.code_group cg
 WHERE cv.code_group_id = cg.code_group_id
   AND cg.group_code = 'QUALIFICATION_TYPE';
DELETE FROM mdm.code_group WHERE group_code = 'QUALIFICATION_TYPE';
