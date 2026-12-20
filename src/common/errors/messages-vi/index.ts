import { COMMON_VI } from './common';
import { CUSTOMS_VI } from './customs';
import { INSPECTION_VI } from './inspection';
import { INVENTORY_VI } from './inventory';
import { LABEL_VI } from './label';
import { LOGISTICS_VI } from './logistics';
import { LOT_VI } from './lot';
import { MAINTENANCE_VI } from './maintenance';
import { MATERIAL_VI } from './material';
import { PRODUCTION_VI } from './production';
import { QUALITY_VI } from './quality';
import { SHIPMENT_VI } from './shipment';

/** 「한국어 문장 → 베트남어 문장」 표 — 도메인마다 파일 하나. 같은 한국어 문장은 한 표에만 적는다. */
export const MESSAGE_TABLES_VI: readonly Readonly<Record<string, string>>[] = [
  COMMON_VI, PRODUCTION_VI, MATERIAL_VI, LOT_VI, LABEL_VI, QUALITY_VI, MAINTENANCE_VI, INSPECTION_VI, SHIPMENT_VI, CUSTOMS_VI, LOGISTICS_VI, INVENTORY_VI,
];
