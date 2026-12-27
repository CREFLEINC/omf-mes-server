// 대시보드 집계를 30초 함께 쓰면 시험이 방금 바꾼 자료를 못 본다 — 함께 쓰기는 그것을 보는 시험이 켠다.
process.env.DASHBOARD_SHARE_SECONDS ??= '0';
