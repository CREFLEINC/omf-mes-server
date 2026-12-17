import { Prisma } from '@prisma/client';

import { optional } from '../../common/master';
import { InspectionMeasurementInput } from './inspection-result-write-input';
import { prepareXrf } from './inspection-xrf';

/**
 * 검사 결과의 측정치 쓰기 — IQC·PQC·OQC 결과 저장과 출하 OQC 새 흐름(피처 010 T052 · FR-009)이 같은 함수를 쓴다.
 * 비었거나 없으면 아무것도 쓰지 않는다. 고칠 때는 부르는 쪽이 먼저 지운다(`replaceMeasurementsWithin`).
 */
export async function writeMeasurementsWithin(
  tx: Prisma.TransactionClient,
  inspectionResultId: bigint,
  measurements: readonly InspectionMeasurementInput[] | undefined,
  appUserId: number | undefined,
): Promise<void> {
  if (measurements === undefined || measurements.length === 0) return;
  // XRF 항목(부위)은 원소 값을 따로 쓰고, 측정값 판정은 서버가 정한다(사용자 결정 2026-12-17).
  const xrf = await prepareXrf(tx, measurements, inspectionResultId);
  const created = await tx.inspection_measurement.createManyAndReturn({
    data: measurements.map((measurement, index) => ({
      inspection_result_id: inspectionResultId,
      inspection_item_spec_id: BigInt(measurement.inspectionItemSpecId),
      sample_no: measurement.sampleNo,
      ...optional('numeric_value', measurement.numericValue),
      ...optional('text_value', measurement.textValue),
      ...optional('boolean_value', measurement.booleanValue),
      judgment_code: xrf.get(index)?.judgmentCode ?? measurement.judgmentCode,
      measured_at: new Date(measurement.measuredAt),
      ...optional('inspection_equipment_id', measurement.inspectionEquipmentId === undefined ? undefined : BigInt(measurement.inspectionEquipmentId)),
      created_by: appUserId ?? null,
    })),
    select: { inspection_measurement_id: true, inspection_item_spec_id: true, sample_no: true },
  });
  if (xrf.size === 0) return;
  // 한 결과 안에서 (항목, 표본)이 유일하다(uq_inspection_measurement) — 돌려받은 줄을 그것으로 맞춘다.
  const idOf = new Map(created.map((row) => [`${row.inspection_item_spec_id}:${row.sample_no}`, row.inspection_measurement_id]));
  const written = [...xrf].map(([index, prepared]) => {
    const measurement = measurements[index];
    return { id: idOf.get(`${measurement.inspectionItemSpecId}:${measurement.sampleNo}`) as bigint, prepared };
  });
  await tx.inspection_xrf_reading.createMany({
    data: written.map(({ id, prepared }) => ({ inspection_measurement_id: id, ...prepared.reading })),
  });
  await tx.inspection_xrf_value.createMany({
    data: written.flatMap(({ id, prepared }) => prepared.values.map((value) => ({ inspection_measurement_id: id, ...value }))),
  });
}

/** PUT — 본문에 측정치가 오면 통째로 바꾼다(빈 배열이면 지운다). 안 오면 그대로 둔다. */
export async function replaceMeasurementsWithin(
  tx: Prisma.TransactionClient,
  inspectionResultId: bigint,
  measurements: readonly InspectionMeasurementInput[] | undefined,
  appUserId: number | undefined,
): Promise<void> {
  if (measurements === undefined) return;
  await tx.inspection_measurement.deleteMany({ where: { inspection_result_id: inspectionResultId } });
  await writeMeasurementsWithin(tx, inspectionResultId, measurements, appUserId);
}
