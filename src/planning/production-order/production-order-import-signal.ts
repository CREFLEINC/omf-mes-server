import { Injectable } from '@nestjs/common';

/**
 * 엑셀 업로드로 ERP W/O 가 섰다는 알림 — OA 자동 W/O 실행기가 5분을 기다리지 않고 바로 돈다(사용자 결정 2026-12-22).
 * 실행기는 연동 모듈에 있고 연동 모듈이 계획 모듈을 쓰므로, 계획 쪽은 실행기를 부르지 않고 알림만 낸다.
 */
@Injectable()
export class ProductionOrderImportSignal {
  private readonly listeners = new Set<() => void>();

  /** 듣기를 그만두는 함수를 낸다. */
  listen(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  imported(): void {
    for (const listener of this.listeners) listener();
  }
}
