import { Injectable, NotFoundException } from '@nestjs/common';

import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import {
  CONSUMED_RELATION,
  INPUT_ROW_SELECT,
  InputWindow,
  WORK_ORDER_LOT_SOURCE,
  inputWindows,
  lotWithSplitDescendants,
  lotsAt,
  madeAt,
  tracedWorkOrders,
} from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { fourMChangeView } from '../../quality/inspection/four-m-change';
import { NOT_FINALIZED, workOrderTraceStates } from './final-close-state';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';

/** 투입 시각 기준 계보로 셌다(omf-all-around#166 · 장부 P-107) — 그래도 「추정」이다. */
export const GENEALOGY_BASIS = 'LOT_GENEALOGY_ESTIMATE';
/** 계보가 없는 W/O(#166 배포 전 실적) — 그 W/O 의 투입 전부·생산 LOT 전부로 센다(#108 방식). */
export const WORK_ORDER_BASIS = 'WORK_ORDER_ESTIMATE';
/** 최종 마감 일괄 매칭(피처 017) — 투입 스캔·출고·앞 공정 반제품 순서로 덜어 낸 추정. */
export const FINAL_CLOSE_BASIS = 'FINAL_CLOSE_ESTIMATE';
export type TraceBasis = typeof GENEALOGY_BASIS | typeof WORK_ORDER_BASIS | typeof FINAL_CLOSE_BASIS;

export interface InputMaterialView {
  lotId: number;
  lotNo: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  fourMChange?: { changeTypeCode?: string; remarks?: string };
}

export interface InputMaterials {
  basis: TraceBasis;
  items: InputMaterialView[];
  /** 관련 W/O 가 모두 최종 마감 전이라 투입 자재를 볼 수 없다(피처 020 FR-023) — 아니면 키가 없다. */
  traceBlockedCode?: typeof NOT_FINALIZED;
}

export interface UsedSerialView {
  serialNumberId: number;
  serialNo: string;
  lotId: number;
  lotNo: string;
  producedAt?: string;
}

export type UsedSerials = PagedResponse<UsedSerialView> & { basis: TraceBasis; traceBlockedCode?: typeof NOT_FINALIZED };


/**
 * 투입 자재 계보 조회(omf-all-around#166 · 장부 P-107) — 생산 LOT·시리얼의 투입 자재와 자재 LOT 이 들어간 시리얼.
 * 생산 LOT 은 실적이 남긴 `trace.lot_relation` 을 읽고, 시리얼은 같은 규칙(`lotsAt`)을 생산 시각에 대어 그 자리에서 센다.
 */
@Injectable()
export class LotGenealogyQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async ofProductionLot(lotId: number): Promise<InputMaterials> {
    const lot = await this.prisma.lot.findUnique({
      where: { lot_id: BigInt(lotId) },
      select: { source_type_code: true, source_id: true },
    });
    if (lot === null) throw new NotFoundException('없는 LOT 입니다.');
    if (lot.source_type_code !== WORK_ORDER_LOT_SOURCE) return { basis: GENEALOGY_BASIS, items: [] };
    // 피처 017 R-8 — 최종 마감 전 W/O 는 투입 자재를 내지 않는다(시리얼과 같이 `NOT_FINALIZED` · 피처 020 계약 §7) · 최종 마감은 매칭 줄 ·
    // 배포 전 마감(LEGACY)은 지금 그대로.
    const state = (await workOrderTraceStates(this.prisma, [lot.source_id])).get(lot.source_id) ?? 'OPEN';
    if (state === 'OPEN') return { basis: FINAL_CLOSE_BASIS, items: [], traceBlockedCode: NOT_FINALIZED };
    if (state === 'LEGACY' && (await tracedWorkOrders(this.prisma, [lot.source_id])).size === 0) {
      return { basis: WORK_ORDER_BASIS, items: await this.materials(await this.inputLotIds(lot.source_id)) };
    }
    const relations = await this.prisma.lot_relation.findMany({
      where: { target_lot_id: BigInt(lotId), relation_type_code: CONSUMED_RELATION },
      distinct: ['source_lot_id'],
      select: { source_lot_id: true },
    });
    return { basis: state === 'FINAL' ? FINAL_CLOSE_BASIS : GENEALOGY_BASIS, items: await this.materials(relations.map((row) => row.source_lot_id)) };
  }

  async ofSerial(serialNo: string): Promise<InputMaterials> {
    const serial = await this.prisma.serial_number.findUnique({
      where: { serial_no: serialNo },
      select: { produced_at: true, created_at: true, lot_id: true, lot: { select: { source_type_code: true, source_id: true } } },
    });
    if (serial === null) throw new NotFoundException('없는 시리얼입니다.');
    if (serial.lot.source_type_code !== WORK_ORDER_LOT_SOURCE) return { basis: GENEALOGY_BASIS, items: [] };
    const workOrderId = serial.lot.source_id;
    // 피처 020 FR-023 — 최종 마감 전 W/O 는 투입 자재를 내지 않고, 최종 마감 W/O 는 시리얼이 속한 생산 LOT 의 계보(매칭 줄)다.
    // 배포 전 마감(LEGACY)만 투입 시각 창(017 결정 3)·W/O 단위 폴백 그대로다.
    const state = (await workOrderTraceStates(this.prisma, [workOrderId])).get(workOrderId) ?? 'OPEN';
    if (state === 'OPEN') return { basis: FINAL_CLOSE_BASIS, items: [], traceBlockedCode: NOT_FINALIZED };
    if (state === 'FINAL') {
      const relations = await this.prisma.lot_relation.findMany({
        where: { target_lot_id: serial.lot_id, relation_type_code: CONSUMED_RELATION }, distinct: ['source_lot_id'], select: { source_lot_id: true },
      });
      return { basis: FINAL_CLOSE_BASIS, items: await this.materials(relations.map((row) => row.source_lot_id)) };
    }
    if (await this.untracedLegacy(workOrderId)) {
      return { basis: WORK_ORDER_BASIS, items: await this.materials(await this.inputLotIds(workOrderId)) };
    }
    const windows = await this.windowsOf(workOrderId);
    return { basis: GENEALOGY_BASIS, items: await this.materials(lotsAt(windows, madeAt(serial)).map((w) => w.lotId)) };
  }

  /**
   * 자재 LOT 이 들어간 시리얼(피처 020 FR-023) — 최종 마감 W/O 는 그 LOT 이 계보로 이어진 생산 LOT 의 시리얼, 배포 전 마감(LEGACY) W/O 는
   * 지금처럼 투입 시각 창(계보 없으면 W/O 단위). 최종 마감 전 W/O 는 빼고, 관련 W/O 가 모두 그렇다면 `NOT_FINALIZED` 다.
   */
  async usedSerials(lotId: number, query: { page?: number; size?: number }): Promise<UsedSerials> {
    const page = pageRequest(query);
    const lot = await this.prisma.lot.findUnique({ where: { lot_id: BigInt(lotId) }, select: { lot_id: true } });
    if (lot === null) throw new NotFoundException('없는 LOT 입니다.');
    // 부분 출고 분할 LOT 은 이 LOT 의 일부다 — 자손이 들어간 시리얼도 낸다(피처 008 D-13).
    const family = new Set(await lotWithSplitDescendants(this.prisma, [BigInt(lotId)]));
    const [consumed, related] = await Promise.all([
      this.prisma.material_consumption.findMany({ where: { lot_id: { in: [...family] }, ...COUNTED_CONSUMPTION }, distinct: ['work_order_id'], select: { work_order_id: true } }),
      this.prisma.lot_relation.findMany({
        where: { source_lot_id: { in: [...family] }, relation_type_code: CONSUMED_RELATION, lot_lot_relation_target_lot_idTolot: { source_type_code: WORK_ORDER_LOT_SOURCE } },
        select: { target_lot_id: true, lot_lot_relation_target_lot_idTolot: { select: { source_id: true } } },
      }),
    ]);
    const workOrderIds = [...new Set([...consumed.map((row) => row.work_order_id), ...related.map((row) => row.lot_lot_relation_target_lot_idTolot.source_id)])];
    const states = await workOrderTraceStates(this.prisma, workOrderIds);
    const fallback = new Set<bigint>();
    const found: UsedSerialView[] = [];
    for (const workOrderId of workOrderIds) {
      const state = states.get(workOrderId) ?? 'OPEN';
      if (state === 'OPEN') continue;
      const finalTargets = state === 'FINAL'
        ? new Set(related.filter((row) => row.lot_lot_relation_target_lot_idTolot.source_id === workOrderId).map((row) => row.target_lot_id))
        : null;
      if (state === 'LEGACY' && (await this.untracedLegacy(workOrderId))) fallback.add(workOrderId);
      const mine = finalTargets === null && !fallback.has(workOrderId)
        ? (await this.windowsOf(workOrderId)).filter((w) => family.has(w.lotId))
        : null;
      const serials = await this.prisma.serial_number.findMany({
        where: finalTargets === null
          ? { lot: { source_type_code: WORK_ORDER_LOT_SOURCE, source_id: workOrderId } }
          : { lot_id: { in: [...finalTargets] } },
        select: {
          serial_number_id: true,
          serial_no: true,
          lot_id: true,
          produced_at: true,
          created_at: true,
          lot: { select: { lot_no: true } },
        },
      });
      for (const serial of serials) {
        if (mine !== null && lotsAt(mine, madeAt(serial)).length === 0) continue;
        found.push({
          serialNumberId: Number(serial.serial_number_id),
          serialNo: serial.serial_no,
          lotId: Number(serial.lot_id),
          lotNo: serial.lot.lot_no,
          ...(serial.produced_at === null ? {} : { producedAt: serial.produced_at.toISOString() }),
        });
      }
    }
    found.sort((a, b) => a.serialNumberId - b.serialNumberId);
    const open = workOrderIds.filter((id) => (states.get(id) ?? 'OPEN') === 'OPEN');
    const finals = workOrderIds.filter((id) => states.get(id) === 'FINAL');
    const blocked = workOrderIds.length > 0 && open.length === workOrderIds.length;
    const basis = fallback.size > 0 ? WORK_ORDER_BASIS
      : blocked || (finals.length > 0 && finals.length + open.length === workOrderIds.length) ? FINAL_CLOSE_BASIS : GENEALOGY_BASIS;
    return {
      basis, ...pagedResponse(found.slice(page.skip, page.skip + page.take), found.length, page), ...(blocked ? { traceBlockedCode: NOT_FINALIZED } : {}),
    };
  }

  /** 계보가 한 줄도 없는 배포 전 마감(LEGACY) W/O — W/O 단위로 물러난다(#166 전 실적). 그 밖은 시각 창으로 센다. */
  private async untracedLegacy(workOrderId: bigint): Promise<boolean> {
    const state = (await workOrderTraceStates(this.prisma, [workOrderId])).get(workOrderId);
    return state === 'LEGACY' && (await tracedWorkOrders(this.prisma, [workOrderId])).size === 0;
  }

  private async windowsOf(workOrderId: bigint): Promise<InputWindow[]> {
    return inputWindows(
      await this.prisma.material_consumption.findMany({ where: { work_order_id: workOrderId }, select: INPUT_ROW_SELECT }),
    );
  }

  private async inputLotIds(workOrderId: bigint): Promise<bigint[]> {
    const rows = await this.prisma.material_consumption.findMany({
      where: { work_order_id: workOrderId, ...COUNTED_CONSUMPTION },
      distinct: ['lot_id'],
      select: { lot_id: true },
    });
    return rows.map((row) => row.lot_id);
  }

  private async materials(lotIds: readonly bigint[]): Promise<InputMaterialView[]> {
    if (lotIds.length === 0) return [];
    const rows = await this.prisma.lot.findMany({
      where: { lot_id: { in: [...new Set(lotIds)] } },
      select: {
        lot_id: true,
        lot_no: true,
        item_id: true,
        item: { select: { item_code: true, item_name: true } },
        lot_four_m_change: { select: { change_type_code: true, remarks: true } },
      },
      orderBy: [{ item: { item_code: 'asc' } }, { lot_no: 'asc' }],
    });
    return rows.map((row) => {
      const fourMChange = fourMChangeView(row.lot_four_m_change);
      return {
        lotId: Number(row.lot_id),
        lotNo: row.lot_no,
        itemId: Number(row.item_id),
        itemCode: row.item.item_code,
        itemName: row.item.item_name,
        ...(fourMChange === undefined ? {} : { fourMChange }),
      };
    });
  }
}
