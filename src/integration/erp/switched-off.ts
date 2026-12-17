import { PrismaService } from '../../prisma/prisma.service';
import { OUTBOUND_ITEMS } from '../outbound/outbound-item';
import { RelayValues } from './outbound-rows';

/** 보내기를 끈 것 — 공장(`erp_plant_setting`)과 송신 항목(`outbound_item_setting`). 줄이 없으면 켜짐이다. */
export interface SendSwitchedOff {
  plantCodes: string[];
  interfaceCodes: string[];
}

export async function sendSwitchedOff(prisma: PrismaService): Promise<SendSwitchedOff> {
  const [plants, items] = await Promise.all([
    prisma.erp_plant_setting.findMany({ where: { send_enabled: false }, select: { plant: { select: { plant_code: true } } } }),
    prisma.outbound_item_setting.findMany({ where: { is_enabled: false }, select: { outbound_item_code: true } }),
  ]);
  const itemCodes = new Set(items.map((item) => item.outbound_item_code));
  return {
    plantCodes: plants.map(({ plant }) => plant.plant_code),
    interfaceCodes: OUTBOUND_ITEMS.flatMap((item) => (itemCodes.has(item.code) && item.interfaceCode !== undefined ? [item.interfaceCode] : [])),
  };
}

/** 받기를 끈 공장. */
export async function receiveSwitchedOff(prisma: PrismaService): Promise<string[]> {
  const rows = await prisma.erp_plant_setting.findMany({ where: { receive_enabled: false }, select: { plant: { select: { plant_code: true } } } });
  return rows.map(({ plant }) => plant.plant_code);
}

/** 이 행들이 걸친 공장 가운데 보내기를 끈 곳. 재고이동은 받는 공장(TO_PLANT_CD)도 본다 — 한쪽 ERP 재고만 움직일 수 없다. */
export function heldPlants(rows: readonly RelayValues[], off: SendSwitchedOff): string[] {
  const codes = new Set(rows.flatMap((values) => [values.PLANT_CD, values.TO_PLANT_CD]));
  return off.plantCodes.filter((code) => codes.has(code));
}
