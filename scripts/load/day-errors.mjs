// 충돌을 처리할 호출만 방식을 지정한다. 재시도에는 지정하지 않는다.
function conflictAction(status, body, onConflict) {
  if (status !== 409) return null;
  if (onConflict === 'skipPick') return { counter: 'skippedPicks' };
  if (onConflict !== 'retryComplete') return null;
  try {
    const changed = JSON.parse(body);
    if (changed?.code === 'COMPLETION_CHANGED') {
      return { counter: 'recompleted', preview: changed.preview };
    }
  } catch {
    // 응답을 해석할 수 없으면 원래 HTTP 오류를 남긴다.
  }
  return null;
}

export function recordFailure(summary, key, status, body, onConflict) {
  const action = conflictAction(status, body, onConflict);
  if (action) summary.handled[action.counter] += 1;
  else summary.errors[key] = (summary.errors[key] ?? 0) + 1;
  return action;
}
