import { Prisma } from "@prisma/client";

import { DocumentIssueTargetFacts } from "./document-issue-create-rules";
import { assertDocumentIssueTerminalPermission } from "./document-issue-terminal-permission";

describe("발행 생산 단말 권한 (I-27 C3a)", () => {
  it("관리웹과 생산 외 출력물에는 기능 구성을 확대 적용하지 않는다", async () => {
    const setup = fake([]);
    await assertDocumentIssueTerminalPermission(
      setup.tx,
      "PRODUCTION_LOT_LABEL",
      null,
      [lot(1n, 10n)],
    );
    await assertDocumentIssueTerminalPermission(
      setup.tx,
      "MATERIAL_LOT_LABEL",
      7n,
      [lot(1n, 10n)],
    );
    expect(setup.query).not.toHaveBeenCalled();
  });

  it("생산 LOT의 실제 W/O 공정별 can_print_label을 한 번 검사한다", async () => {
    const setup = fake([
      { work_order_id: 10n, can_print_label: true },
      { work_order_id: 20n, can_print_label: true },
    ]);

    await expect(
      assertDocumentIssueTerminalPermission(
        setup.tx,
        "PRODUCTION_LOT_LABEL",
        7n,
        [lot(3n, 20n), lot(1n, 10n), lot(2n, 20n)],
      ),
    ).resolves.toBeUndefined();
    expect(setup.sql).toMatch(
      /production\.work_order[\s\S]*planning\.routing_operation[\s\S]*mdm\.terminal_process[\s\S]*process_id/,
    );
    expect(setup.values).toEqual([7n, 10n, 20n]);
  });

  it("권한 false·행 누락·WORK_ORDER 아닌 원천은 403이다", async () => {
    for (const [rows, facts] of [
      [[{ work_order_id: 10n, can_print_label: false }], [lot(1n, 10n)]],
      [[], [lot(1n, 10n)]],
      [[], [lot(1n, undefined, "INBOUND_RECEIPT_LINE")]],
    ] as const) {
      await expect(
        assertDocumentIssueTerminalPermission(
          fake([...rows]).tx,
          "PRODUCTION_LOT_LABEL",
          7n,
          [...facts],
        ),
      ).rejects.toMatchObject({
        status: 403,
        errors: [expect.objectContaining({ code: "PERMISSION_DENIED" })],
      });
    }
  });

  it("D-7 제품 분리 가족 LOT 은 라벨 공정이 하나라도 있는 단말(P-04-08)이 낸다 — 자식은 원천이 W/O 가 아니어도", async () => {
    const query = jest.fn()
      .mockResolvedValueOnce([{ work_order_id: 10n, can_print_label: false }])
      .mockResolvedValueOnce([{ family: 2, label: true }]);
    const tx = { $queryRaw: query } as unknown as Prisma.TransactionClient;

    await expect(
      assertDocumentIssueTerminalPermission(tx, "PRODUCTION_LOT_LABEL", 7n, [lot(1n, 10n), lot(2n, 5n, "PRODUCT_LOT_SPLIT")]),
    ).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("D-7 가족이 아닌 LOT 이 섞이거나 단말에 라벨 공정이 없으면 403 이다", async () => {
    for (const second of [{ family: 1, label: true }, { family: 2, label: false }]) {
      const query = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([second]);
      await expect(
        assertDocumentIssueTerminalPermission(
          { $queryRaw: query } as unknown as Prisma.TransactionClient, "PRODUCTION_LOT_LABEL", 7n,
          [lot(1n, 10n), lot(2n, 5n, "PRODUCT_LOT_SPLIT")],
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  it("재고 직접 등록 LOT 은 라벨 공정이 하나라도 있는 단말이 낸다, 없으면 403 (omf-all-around#376)", async () => {
    for (const [count, ok] of [[1, true], [0, false]] as const) {
      const tx = {
        $queryRaw: jest.fn(),
        terminal_process: { count: jest.fn().mockResolvedValue(count) },
        terminal: { findUnique: jest.fn().mockResolvedValue({ plant_id: 2n }) },
        lot: { count: jest.fn().mockResolvedValue(0) },
      } as unknown as Prisma.TransactionClient;
      const run = assertDocumentIssueTerminalPermission(tx, "PRODUCTION_LOT_LABEL", 7n, [lot(1n, 11n, "STOCK_DIRECT_REGISTRATION")]);
      if (ok) await expect(run).resolves.toBeUndefined();
      else await expect(run).rejects.toMatchObject({ status: 403 });
    }
  });

  it("창고 단말은 라벨 공정이 없어도 지금 재고가 단말 창고에 다 있는 직접 등록 LOT 을 낸다 — 하나라도 밖이면 403(사용자 결정 2026-12-15)", async () => {
    for (const [stocked, ok] of [[[{ lot_id: 1n }, { lot_id: 2n }], true], [[{ lot_id: 1n }], false]] as const) {
      const balances = jest.fn().mockResolvedValue(stocked);
      const tx = {
        $queryRaw: jest.fn(),
        terminal_process: { count: jest.fn().mockResolvedValue(0) },
        terminal: { findUnique: jest.fn().mockResolvedValue({ plant_id: 2n, warehouse_id: 9n }) },
        lot: { count: jest.fn().mockResolvedValue(0) },
        inventory_balance: { findMany: balances },
      } as unknown as Prisma.TransactionClient;
      const run = assertDocumentIssueTerminalPermission(tx, "PRODUCTION_LOT_LABEL", 7n,
        [lot(1n, 11n, "STOCK_DIRECT_REGISTRATION"), lot(2n, 12n, "STOCK_DIRECT_REGISTRATION")]);
      if (ok) await expect(run).resolves.toBeUndefined();
      else await expect(run).rejects.toMatchObject({ status: 403 });
      expect(balances).toHaveBeenCalledWith(expect.objectContaining({
        where: { lot_id: { in: [1n, 2n] }, warehouse_id: 9n, on_hand_qty: { gt: 0 } },
      }));
    }
  });

  it("재고 직접 등록 LOT 이 다른 공장 것이면 라벨 공정이 있어도 403 (PR #1225 리뷰)", async () => {
    const lotCount = jest.fn().mockResolvedValue(1);
    const tx = {
      $queryRaw: jest.fn(),
      terminal_process: { count: jest.fn().mockResolvedValue(1) },
      terminal: { findUnique: jest.fn().mockResolvedValue({ plant_id: 2n }) },
      lot: { count: lotCount },
    } as unknown as Prisma.TransactionClient;
    await expect(
      assertDocumentIssueTerminalPermission(tx, "PRODUCTION_LOT_LABEL", 7n, [lot(1n, 11n, "STOCK_DIRECT_REGISTRATION")]),
    ).rejects.toMatchObject({ status: 403 });
    expect(lotCount).toHaveBeenCalledWith({ where: { lot_id: { in: [1n] }, NOT: { plant_id: 2n } } });
  });

  it("없는 대상 facts는 권한을 지어내지 않고 후속 미존재 판정에 맡긴다", async () => {
    const setup = fake([]);
    await expect(
      assertDocumentIssueTerminalPermission(
        setup.tx,
        "PRODUCTION_LOT_LABEL",
        7n,
        [],
      ),
    ).resolves.toBeUndefined();
    expect(setup.query).not.toHaveBeenCalled();
  });
});

function fake(rows: unknown[]) {
  let sql = "";
  let values: unknown[] = [];
  const query = jest.fn(async (statement: Prisma.Sql) => {
    sql = statement.strings.join("?");
    values = statement.values;
    return rows;
  });
  return {
    tx: { $queryRaw: query } as unknown as Prisma.TransactionClient,
    query,
    get sql() {
      return sql;
    },
    get values() {
      return values;
    },
  };
}

function lot(
  targetId: bigint,
  sourceId: bigint | undefined,
  sourceTypeCode = "WORK_ORDER",
): Extract<DocumentIssueTargetFacts, { targetTypeCode: "LOT" }> {
  return {
    targetTypeCode: "LOT",
    targetId,
    lotTypeCode: "PRODUCTION",
    statusCode: "NORMAL",
    completedAt: new Date(),
    sourceTypeCode,
    sourceId,
  };
}
