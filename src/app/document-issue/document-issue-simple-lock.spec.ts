import { Prisma } from "@prisma/client";

import { PreparedDocumentIssueTarget } from "./document-issue-create-rules";
import { targetKey } from "./document-issue-target-lookup";
import { lockSimpleDocumentIssueTargets } from "./document-issue-simple-lock";

describe("발행 단순 부모 잠금 (I-27 C2a)", () => {
  it("LOT을 ID 순서로 NO KEY UPDATE 잠그고 자격 사실을 보존한다", async () => {
    const setup = fake({
      lots: [
        {
          lot_id: 3n,
          lot_type_code: "MATERIAL",
          status_code: "NORMAL",
          completed_at: null,
          source_type_code: "INBOUND_RECEIPT_LINE",
          source_id: 101n,
        },
        {
          lot_id: 7n,
          lot_type_code: "PRODUCTION",
          status_code: "NORMAL",
          completed_at: new Date("2026-09-09T00:00:00Z"),
          source_type_code: "WORK_ORDER",
          source_id: 102n,
        },
      ],
    });

    const facts = await lockSimpleDocumentIssueTargets(
      setup.tx,
      [target("LOT", 7n), target("LOT", 3n)],
    );

    expect(setup.sql[0]).toMatch(
      /FROM trace\.lot[\s\S]*ORDER BY lot_id FOR NO KEY UPDATE/,
    );
    expect(setup.values[0]).toEqual([3n, 7n]);
    expect(facts.get(targetKey("LOT", 3n))).toMatchObject({
      lotTypeCode: "MATERIAL",
      statusCode: "NORMAL",
      sourceTypeCode: "INBOUND_RECEIPT_LINE",
      sourceId: 101n,
    });
  });

  it("개체·금형·위치·설비를 각 부모 표에서 잠그고 LOT 원천을 보존한다", async () => {
    const setup = fake({
      serials: [{ serial_number_id: 11n, lot_id: 31n }],
      molds: [{ target_id: 12n }],
      locations: [{ target_id: 13n }],
      equipments: [{ target_id: 14n }],
    });

    const facts = await lockSimpleDocumentIssueTargets(
      setup.tx,
      [
        target("SERIAL_NUMBER", 11n),
        target("MOLD", 12n),
        target("LOCATION", 13n),
        target("EQUIPMENT", 14n),
      ],
    );

    expect(setup.sql).toEqual([
      expect.stringMatching(/trace\.serial_number[\s\S]*FOR NO KEY UPDATE/),
      expect.stringMatching(/mdm\.mold[\s\S]*FOR NO KEY UPDATE/),
      expect.stringMatching(/mdm\.location[\s\S]*FOR NO KEY UPDATE/),
      expect.stringMatching(/mdm\.equipment[\s\S]*FOR NO KEY UPDATE/),
    ]);
    expect(facts.get(targetKey("SERIAL_NUMBER", 11n))).toMatchObject({
      lotId: 31n,
    });
    expect(facts.has(targetKey("MOLD", 12n))).toBe(true);
    expect(facts.has(targetKey("LOCATION", 13n))).toBe(true);
    expect(facts.has(targetKey("EQUIPMENT", 14n))).toBe(true);
  });

  it("없는 부모를 가짜 사실로 채우지 않는다", async () => {
    const setup = fake();

    const facts = await lockSimpleDocumentIssueTargets(
      setup.tx,
      [target("LOCATION", 404n)],
    );

    expect(facts.has(targetKey("LOCATION", 404n))).toBe(false);
  });

  it("대상이 없으면 빈 IN 문장을 실행하지 않는다", async () => {
    const setup = fake();

    await expect(
      lockSimpleDocumentIssueTargets(setup.tx, []),
    ).resolves.toEqual(new Map());
    expect(setup.sql).toEqual([]);
  });
});

interface FakeRows {
  lots?: unknown[];
  serials?: unknown[];
  molds?: unknown[];
  locations?: unknown[];
  equipments?: unknown[];
}

function fake(rows: FakeRows = {}) {
  const sql: string[] = [];
  const values: unknown[][] = [];
  const tx = {
    $queryRaw: jest.fn(async (query: Prisma.Sql) => {
      const text = query.strings.join("?");
      sql.push(text);
      values.push(query.values);
      if (text.includes("FROM trace.lot")) return rows.lots ?? [];
      if (text.includes("FROM trace.serial_number")) return rows.serials ?? [];
      if (text.includes("FROM mdm.mold")) return rows.molds ?? [];
      if (text.includes("FROM mdm.location")) return rows.locations ?? [];
      if (text.includes("FROM mdm.equipment")) return rows.equipments ?? [];
      return [];
    }),
  };
  return { tx: tx as unknown as Prisma.TransactionClient, sql, values };
}

function target(
  targetTypeCode: PreparedDocumentIssueTarget["targetTypeCode"],
  targetId: bigint,
): PreparedDocumentIssueTarget {
  return { index: 0, targetTypeCode, targetId, requestedLotId: null };
}
