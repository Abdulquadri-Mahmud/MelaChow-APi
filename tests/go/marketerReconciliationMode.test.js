import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const query = {
  sort: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  select: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue([]),
};
const withdrawals = { find: jest.fn(() => query) };
const riderWithdrawals = { find: jest.fn(() => query) };
const reconcileMarketers = jest.fn();

jest.unstable_mockModule("mongoose", () => ({ default: { startSession: jest.fn() } }));
jest.unstable_mockModule("../../model/wallet/Withdrawal.model.js", () => ({ default: withdrawals }));
jest.unstable_mockModule("../../model/wallet/RiderWithdrawal.model.js", () => ({ default: riderWithdrawals }));
jest.unstable_mockModule("../../model/wallet/wallet.mode.js", () => ({ default: {} }));
jest.unstable_mockModule("../../services/paystackTransfer.service.js", () => ({
  verifyPaystackTransfer: jest.fn(),
}));
jest.unstable_mockModule("../../services/postgres/compat.js", () => ({
  usePostgresPayoutWrites: jest.fn(() => false),
}));
jest.unstable_mockModule("../../services/postgres/payout.repository.js", () => ({ payoutRepository: {} }));
jest.unstable_mockModule("../../services/go/marketerAutoPayout.service.js", () => ({
  MARKETER_AUTO_PAYOUT_PREFIX: "AUTO_MARKETER_",
  MARKETER_MANUAL_PAYOUT_PREFIX: "MANUAL_MARKETER_",
  applyMarketerTransferOutcome: jest.fn(),
  reconcileStaleMarketerPayouts: reconcileMarketers,
}));

const { reconcileStaleWithdrawals } = await import("../../services/transferReconciliation.service.js");

describe("Go payout reconciliation outside Postgres vendor mode", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    reconcileMarketers.mockResolvedValue({ checked: 1, reconciled: 1, manualReview: 0, errors: [] });
  });

  it("still verifies Go source payouts when legacy vendor/rider withdrawals use Mongo", async () => {
    const result = await reconcileStaleWithdrawals({ olderThanMinutes: 10, limit: 50 });

    expect(reconcileMarketers).toHaveBeenCalledWith({ olderThanMinutes: 10, limit: 50 });
    expect(result).toMatchObject({ checked: 1, reconciled: 1, manualReview: 0, errors: [] });
  });
});
