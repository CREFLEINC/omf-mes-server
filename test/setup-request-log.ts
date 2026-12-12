// 요청 시간 기록은 시험 출력에 섞이지 않게 끈다 — 기록 자체는 request-timing e2e 가 켜고 본다.
process.env.REQUEST_LOG ??= 'off';
