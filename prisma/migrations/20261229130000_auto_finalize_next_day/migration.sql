-- W/O 자동 최종 마감을 마감 다음 날 한다(사용자 결정 2026-12-29 · client#3172) — 정책 일수의 뜻이 「마감일 + 일수 + 1」에서 「마감일 + 일수」로 바뀐다.
-- 이미 넣은 일수는 1 을 더해 처리 날짜를 지킨다. 0(끔)은 그대로다. 정책이 없는 공장은 코드가 다음 날(1)로 본다.
-- 배포 중 잠깐 옛 코드가 늘어난 값을 읽어도 하루 늦게 볼 뿐이다 — 새 코드가 켜지면 그날 회차를 다시 돈다.
UPDATE app.operation_policy
   SET value_numeric = value_numeric + 1, version_no = version_no + 1, updated_at = clock_timestamp()
 WHERE policy_code = 'WORK_ORDER_AUTO_FINALIZE_DAYS' AND value_numeric > 0;
