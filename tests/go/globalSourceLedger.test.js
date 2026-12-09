import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const db = {
  goFulfillmentSource: { findMany: jest.fn() },
  goSourceLedgerEntry: { count: jest.fn(), findMany: jest.fn() },
};

jest.unstable_mockModule("../../config/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../../services/go/goSchemaEnsure.js", () => ({
  ensureGoFulfillmentSchema: jest.fn().mockResolvedValue(undefined),
}));
jest.unstable_mockModule("../../services/paystackTransfer.service.js", () => ({
  checkPaystackBalance: jest.fn(),
  createTransferRecipient: jest.fn(),
  initiatePaystackTransfer: jest.fn(),
  verifyPaystackTransfer: jest.fn(),
}));

const { listAllSourceLedger } = await import("../../services/go/fulfillmentSource.service.js");

describe("Global Go source ledger", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns entries across matching branch sources with search and pagination", async () => {
    db.goFulfillmentSource.findMany.mockResolvedValue([
      { id: "source-1", name: "Nurus Gadgets" },
      { id: "source-2", name: "Mama Tunde Pepper" },
    ]);
    db.goSourceLedgerEntry.count.mockResolvedValue(26);
    db.goSourceLedgerEntry.findMany.mockResolvedValue([{ id: "entry-1", amountKobo: 748800n }]);

    const result = await listAllSourceLedger({
      branchId: "branch-1",
      days: "30",
      page: "2",
      limit: "25",
      search: "Nurus",
    });

    expect(db.goFulfillmentSource.findMany).toHaveBeenCalledWith({
      where: { branchId: "branch-1" },
      select: { id: true, name: true },
    });
    expect(db.goSourceLedgerEntry.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        sourceId: { in: ["source-1", "source-2"] },
        OR: expect.arrayContaining([
          { sourceId: { in: ["source-1"] } },
          { reference: { contains: "Nurus", mode: "insensitive" } },
        ]),
      }),
    });
    expect(db.goSourceLedgerEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      skip: 25,
      take: 25,
      orderBy: { createdAt: "desc" },
      include: expect.objectContaining({
        source: expect.any(Object),
        shoppingOrder: expect.any(Object),
      }),
    }));
    expect(result).toMatchObject({
      entries: [{ id: "entry-1" }],
      total: 26,
      page: 2,
      pageSize: 25,
    });
  });

  it("returns an empty result without querying ledger entries when no sources match", async () => {
    db.goFulfillmentSource.findMany.mockResolvedValue([]);

    await expect(listAllSourceLedger({ branchId: "branch-empty" })).resolves.toMatchObject({
      entries: [],
      total: 0,
      page: 1,
      pageSize: 50,
    });
    expect(db.goSourceLedgerEntry.count).not.toHaveBeenCalled();
    expect(db.goSourceLedgerEntry.findMany).not.toHaveBeenCalled();
  });
});
