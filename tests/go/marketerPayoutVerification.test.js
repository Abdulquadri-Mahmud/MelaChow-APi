import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const source = {
  id: "source-1",
  name: "Nurus Gadgets",
  sourceType: "marketer",
  isActive: true,
  autoPayoutEnabled: true,
  availableBalanceKobo: 120000n,
  bankName: "PalmPay",
  bankAccountNumber: "9130116049",
  bankAccountName: "Nurus Seller",
  bankCode: "999",
  paystackRecipientCode: "RCP_source",
};

const entry = {
  id: "entry-1",
  sourceId: source.id,
  entryType: "payout_auto",
  reference: "AUTO_MARKETER_REF1",
  amountKobo: 50000n,
  status: "processing",
  providerStatus: "pending",
  transferCode: "TRF_1",
  notes: "Go payout",
};

const tx = {
  $queryRaw: jest.fn(),
  goFulfillmentSource: { findUnique: jest.fn(), update: jest.fn() },
  goSourceLedgerEntry: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  goAuditEvent: { create: jest.fn() },
};

const prisma = {
  $transaction: jest.fn(),
  goFulfillmentSource: { findUnique: jest.fn(), update: jest.fn() },
  goSourceLedgerEntry: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
};

const paystack = {
  checkPaystackBalance: jest.fn(),
  createTransferRecipient: jest.fn(),
  initiatePaystackTransfer: jest.fn(),
  verifyPaystackTransfer: jest.fn(),
};

jest.unstable_mockModule("../../config/prisma.js", () => ({ default: prisma }));
jest.unstable_mockModule("../../services/go/goSchemaEnsure.js", () => ({
  ensureGoFulfillmentSchema: jest.fn().mockResolvedValue(undefined),
}));
jest.unstable_mockModule("../../config/payouts.js", () => ({ MARKETER_PAYOUT_THRESHOLD: 2000 }));
jest.unstable_mockModule("../../services/paystackTransfer.service.js", () => paystack);

const {
  applyMarketerTransferOutcome,
  initiateManualMarketerPayout,
  processMarketerPayout,
  reconcileStaleMarketerPayouts,
} = await import("../../services/go/marketerAutoPayout.service.js");

describe("Go source payout verification", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation((callback) => callback(tx));
    prisma.goFulfillmentSource.findUnique.mockResolvedValue(source);
    prisma.goSourceLedgerEntry.findFirst.mockResolvedValue(null);
    prisma.goSourceLedgerEntry.findMany.mockResolvedValue([]);
    prisma.goSourceLedgerEntry.update.mockImplementation(({ where, data }) => Promise.resolve({
      ...entry,
      id: where.id,
      ...data,
    }));
    tx.goFulfillmentSource.findUnique.mockResolvedValue(source);
    tx.goFulfillmentSource.update.mockResolvedValue({});
    tx.goSourceLedgerEntry.findFirst.mockResolvedValue(null);
    tx.goSourceLedgerEntry.findUnique.mockResolvedValue(entry);
    tx.goSourceLedgerEntry.create.mockResolvedValue({ ...entry, entryType: "payout_manual" });
    tx.goSourceLedgerEntry.update.mockImplementation(({ where, data }) => Promise.resolve({
      ...entry,
      id: where.id,
      ...data,
    }));
    tx.goAuditEvent.create.mockResolvedValue({});
    paystack.checkPaystackBalance.mockResolvedValue({ sufficient: true, available: 1000000 });
    paystack.initiatePaystackTransfer.mockResolvedValue({ transferCode: "TRF_MANUAL", status: "pending" });
    paystack.verifyPaystackTransfer.mockResolvedValue({
      reference: entry.reference,
      amount: Number(entry.amountKobo),
      currency: "NGN",
      status: "success",
      transfer_code: entry.transferCode,
    });
  });

  it("submits a manual payout to Paystack and records it as processing, not settled", async () => {
    const result = await initiateManualMarketerPayout(source.id, {
      amountKobo: "50000",
      notes: "Finance reconciliation",
      actorId: "admin-1",
    });

    expect(paystack.initiatePaystackTransfer).toHaveBeenCalledWith(expect.objectContaining({
      recipientCode: "RCP_source",
      amountKobo: 50000,
      reference: expect.stringMatching(/^MANUAL_MARKETER_/),
    }));
    expect(tx.goSourceLedgerEntry.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entryType: "payout_manual",
        amountKobo: 50000n,
        status: "processing",
        providerStatus: "pending",
      }),
    });
    expect(tx.goFulfillmentSource.update).toHaveBeenCalledWith({
      where: { id: source.id },
      data: { availableBalanceKobo: { decrement: 50000n } },
    });
    expect(result).toMatchObject({ success: true, status: "processing", providerStatus: "pending" });
  });

  it("restores the source balance and records a definitive Paystack rejection", async () => {
    const manualEntry = { ...entry, entryType: "payout_manual", status: "processing" };
    tx.goSourceLedgerEntry.findUnique.mockResolvedValue(manualEntry);
    paystack.initiatePaystackTransfer.mockRejectedValue({
      response: { status: 400, data: { message: "Invalid recipient" } },
      message: "Bad Request",
    });

    await expect(initiateManualMarketerPayout(source.id, { amountKobo: "50000" })).rejects.toMatchObject({
      statusCode: 502,
    });

    expect(tx.goFulfillmentSource.update).toHaveBeenCalledWith({
      where: { id: source.id },
      data: { availableBalanceKobo: { increment: 50000n } },
    });
    expect(tx.goSourceLedgerEntry.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "failed", providerStatus: "failed" }),
    }));
  });

  it("keeps automatic payouts on the same Paystack submission and verification lifecycle", async () => {
    const autoSource = { ...source, availableBalanceKobo: 500000n };
    prisma.goFulfillmentSource.findUnique.mockResolvedValue(autoSource);
    tx.goFulfillmentSource.findUnique.mockResolvedValue(autoSource);

    const result = await processMarketerPayout(source.id, { triggerSource: "manual" });

    expect(paystack.initiatePaystackTransfer).toHaveBeenCalledWith(expect.objectContaining({
      recipientCode: "RCP_source",
      amountKobo: 500000,
      reference: expect.stringMatching(/^AUTO_MARKETER_/),
    }));
    expect(tx.goSourceLedgerEntry.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entryType: "payout_auto",
        amountKobo: 500000n,
        status: "processing",
        providerStatus: "pending",
      }),
    });
    expect(result).toMatchObject({ success: true, status: "processing", providerStatus: "pending" });
  });

  it("holds the payout for review instead of settling when Paystack reports a different amount", async () => {
    prisma.goSourceLedgerEntry.findUnique.mockResolvedValue(entry);
    tx.goSourceLedgerEntry.findUnique.mockResolvedValue(entry);

    const result = await applyMarketerTransferOutcome({
      reference: entry.reference,
      providerData: {
        reference: entry.reference,
        amount: 49000,
        currency: "NGN",
        status: "success",
      },
    });

    expect(result.outcome).toBe("manual_review");
    expect(tx.goSourceLedgerEntry.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: "manual_review",
        providerStatus: "success",
      }),
    }));
    const sourceUpdate = tx.goFulfillmentSource.update.mock.calls[0][0];
    expect(sourceUpdate.data).not.toHaveProperty("availableBalanceKobo");
    expect(sourceUpdate.data).not.toHaveProperty("totalPaidOutKobo");
  });

  it("marks a matching Paystack success as settled and updates paid totals", async () => {
    prisma.goSourceLedgerEntry.findUnique.mockResolvedValue(entry);
    tx.goSourceLedgerEntry.findUnique.mockResolvedValue(entry);

    const result = await applyMarketerTransferOutcome({
      reference: entry.reference,
      providerData: {
        reference: entry.reference,
        amount: 50000,
        currency: "NGN",
        status: "success",
        transfer_code: "TRF_1",
      },
    });

    expect(result).toMatchObject({ outcome: "matched", providerStatus: "success" });
    expect(tx.goFulfillmentSource.update).toHaveBeenCalledWith({
      where: { id: source.id },
      data: { totalPaidOutKobo: { increment: 50000n }, lastAutoPayoutStatus: "settled" },
    });
    expect(tx.goSourceLedgerEntry.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "settled", providerStatus: "success" }),
    }));
  });

  it("reconciles both automatic and finance-triggered payouts", async () => {
    await reconcileStaleMarketerPayouts({ olderThanMinutes: 10, limit: 25 });

    expect(prisma.goSourceLedgerEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        entryType: { in: ["payout_auto", "payout_manual"] },
        status: { in: ["pending", "processing"] },
      }),
      take: 25,
    }));
  });
});
