/** 배포 · 취소를 저장한 뒤의 자재창고 요청. 구현은 `logistics/material-readiness` 에 있다 — 그쪽이 W/O 의 실물 수량을 읽어, 여기서 바로 가져오면 서로 부르게 된다. */
export abstract class MaterialRequestHook {
  abstract afterRelease(workOrderId: bigint, actorId: number | null): Promise<void>;
  abstract afterCancel(cancelled: readonly { workOrderId: bigint; itemIds: readonly bigint[] }[], actorId: number | null): Promise<void>;
}
