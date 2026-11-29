import { jest } from "@jest/globals";
import crypto from "crypto";

// Mock Prisma & dependent services cleanly for deterministic unit/integration testing
const mockPrisma = {
  paymentAttempt: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
    groupBy: jest.fn(),
    count: jest.fn(),
  },
  order: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
  },
  wallet: {
    findMany: jest.fn(),
  },
  walletTransaction: {
    findFirst: jest.fn(),
    groupBy: jest.fn(),
  },
  refund: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
  },
  vendorOrder: {
    findMany: jest.fn(),
  },
  paymentWebhookEvent: {
    create: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    groupBy: jest.fn(),
  },
  reconciliationRun: {
    create: jest.fn(),
    update: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  },
  reconciliationDiscrepancy: {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
  },
  activityLog: {
    create: jest.fn(),
  },
  $transaction: jest.fn(async (cb) => cb(mockPrisma)),
};

const mockPostgresPaymentRepo = {
  validateSuccessfulPaymentForOrder: jest.fn(),
  fulfillPaidOrder: jest.fn(),
  markOrderPaymentFailed: jest.fn(),
  findOrderByPaymentReference: jest.fn(),
  findPaymentAttemptByReference: jest.fn(),
  hasProcessedWebhookEvent: jest.fn(),
  markWebhookEventProcessed: jest.fn(),
  recordOrCheckWebhookEvent: jest.fn(),
  completeWebhookEvent: jest.fn(),
  recordPaymentAttemptEvent: jest.fn(),
};

const mockWalletRepo = {
  fundUserWalletFromPaystack: jest.fn(),
};

const mockPlatformConfig = jest.fn(async () => ({ paystackFeeBearer: "customer" }));

jest.unstable_mockModule("../../config/prisma.js", () => ({
  default: mockPrisma,
}));

jest.unstable_mockModule("../../services/postgres/payment.repository.js", () => ({
  postgresPaymentRepository: mockPostgresPaymentRepo,
  dispatchFulfilledOrderNotifications: jest.fn(async () => {}),
}));

jest.unstable_mockModule("../../services/postgres/wallet.repository.js", () => ({
  walletRepository: mockWalletRepo,
}));

jest.unstable_mockModule("../../services/platformConfig.service.js", () => ({
  getPlatformConfig: mockPlatformConfig,
  calculateServiceFee: jest.fn(() => 0),
}));

const {
  RECONCILIATION_STATUSES,
  DISCREPANCY_TYPES,
  reconcileSingleReference,
  scanPaystackTransactionsForOrphansAndDuplicates,
  runInternalFinancialIntegrityChecks,
  resolveDiscrepancy,
} = await import("../../services/reconciliation/paymentReconciliation.service.js");

const { enrichTransactionWithLocalStatus } = await import("../../services/paystackTransactions.service.js");
const { paystackWebhook } = await import("../../controller/order/orderController.js");

const resetMocks = () => {
  jest.clearAllMocks();
  mockPrisma.reconciliationDiscrepancy.findUnique.mockResolvedValue(null);
  mockPrisma.reconciliationDiscrepancy.create.mockImplementation(async ({ data }) => ({
    id: "11111111-1111-4111-8111-111111111111",
    ...data,
  }));
  mockPrisma.reconciliationDiscrepancy.update.mockImplementation(async ({ data }) => ({
    id: "11111111-1111-4111-8111-111111111111",
    ...data,
  }));
  mockPrisma.paymentAttempt.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.activityLog.create.mockResolvedValue({ id: "log-1" });
};

describe("Payment Reconciliation & Transaction Integrity System", () => {
  beforeEach(resetMocks);

  describe("A. Single Reference Paystack Reconciliation", () => {
    it("auto-resolves pending order when Paystack verifies exact amount, currency, and reference", async () => {
      const order = {
        id: "22222222-2222-4222-8222-222222222222",
        orderCode: "MC-1001",
        userId: "33333333-3333-4333-8333-333333333333",
        total: 500000,
        walletAmountKobo: 0,
        paymentStatus: "pending",
        orderStatus: "pending",
        paymentReference: "PSK_MC-1001_1",
      };
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue({
        id: "att-1",
        reference: "PSK_MC-1001_1",
        provider: "paystack",
        status: "pending",
        expectedAmount: 500000n,
        order,
      });
      mockPostgresPaymentRepo.validateSuccessfulPaymentForOrder.mockResolvedValue({ paidKobo: 500000 });
      mockPostgresPaymentRepo.fulfillPaidOrder.mockResolvedValue({
        idempotent: false,
        order: { orderId: "MC-1001", paymentStatus: "paid" },
      });

      const res = await reconcileSingleReference("PSK_MC-1001_1", {
        allowAutoResolve: true,
        paystackVerifyFn: async () => ({
          found: true,
          data: {
            id: 9001,
            reference: "PSK_MC-1001_1",
            status: "success",
            amount: 500000,
            fees: 7500,
            currency: "NGN",
            gateway_response: "Successful",
          },
        }),
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.RECONCILED);
      expect(res.autoResolved).toBe(true);
      expect(mockPostgresPaymentRepo.validateSuccessfulPaymentForOrder).toHaveBeenCalledTimes(1);
      expect(mockPostgresPaymentRepo.fulfillPaidOrder).toHaveBeenCalledWith("PSK_MC-1001_1");
    });

    it("flags amount_mismatch and NEVER auto-fulfills when Paystack paid amount disagrees", async () => {
      const order = {
        id: "22222222-2222-4222-8222-222222222222",
        orderCode: "MC-1002",
        userId: "33333333-3333-4333-8333-333333333333",
        total: 500000,
        walletAmountKobo: 0,
        paymentStatus: "pending",
        orderStatus: "pending",
        paymentReference: "PSK_MC-1002_1",
      };
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue({
        id: "att-2",
        reference: "PSK_MC-1002_1",
        provider: "paystack",
        status: "pending",
        expectedAmount: 500000n,
        order,
      });

      const res = await reconcileSingleReference("PSK_MC-1002_1", {
        allowAutoResolve: true,
        paystackVerifyFn: async () => ({
          found: true,
          data: {
            id: 9002,
            reference: "PSK_MC-1002_1",
            status: "success",
            amount: 300000, // underpaid by ₦2,000
            fees: 4500,
            currency: "NGN",
          },
        }),
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.REQUIRES_REVIEW);
      expect(res.discrepancy.discrepancyType).toBe(DISCREPANCY_TYPES.AMOUNT_MISMATCH);
      expect(mockPostgresPaymentRepo.fulfillPaidOrder).not.toHaveBeenCalled();
    });

    it("flags currency_mismatch when Paystack returns non-NGN currency", async () => {
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue({
        id: "att-3",
        reference: "PSK_MC-1003_1",
        provider: "paystack",
        status: "pending",
        expectedAmount: 200000n,
        order: { id: "22222222-2222-4222-8222-222222222223", orderCode: "MC-1003", total: 200000, walletAmountKobo: 0, paymentStatus: "pending", orderStatus: "pending", paymentReference: "PSK_MC-1003_1" },
      });

      const res = await reconcileSingleReference("PSK_MC-1003_1", {
        paystackVerifyFn: async () => ({
          found: true,
          data: { reference: "PSK_MC-1003_1", status: "success", amount: 200000, fees: 0, currency: "USD" },
        }),
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.REQUIRES_REVIEW);
      expect(res.discrepancy.discrepancyType).toBe(DISCREPANCY_TYPES.CURRENCY_MISMATCH);
      expect(mockPostgresPaymentRepo.fulfillPaidOrder).not.toHaveBeenCalled();
    });

    it("flags reference_mismatch when Paystack reference does not match local reference", async () => {
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue({
        id: "att-4",
        reference: "PSK_MC-1004_1",
        provider: "paystack",
        status: "pending",
        expectedAmount: 200000n,
        order: { id: "22222222-2222-4222-8222-222222222224", orderCode: "MC-1004", total: 200000, walletAmountKobo: 0, paymentStatus: "pending", orderStatus: "pending", paymentReference: "PSK_MC-1004_1" },
      });

      const res = await reconcileSingleReference("PSK_MC-1004_1", {
        paystackVerifyFn: async () => ({
          found: true,
          data: { reference: "PSK_OTHER_999", status: "success", amount: 200000, fees: 0, currency: "NGN" },
        }),
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.REQUIRES_REVIEW);
      expect(res.discrepancy.discrepancyType).toBe(DISCREPANCY_TYPES.REFERENCE_MISMATCH);
    });

    it("handles transient Paystack outages safely without marking payment failed", async () => {
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue({
        id: "att-5",
        reference: "PSK_MC-1005_1",
        provider: "paystack",
        status: "pending",
        expectedAmount: 200000n,
        order: { id: "22222222-2222-4222-8222-222222222225", orderCode: "MC-1005", total: 200000, walletAmountKobo: 0, paymentStatus: "pending", orderStatus: "pending", paymentReference: "PSK_MC-1005_1" },
      });

      const res = await reconcileSingleReference("PSK_MC-1005_1", {
        paystackVerifyFn: async () => {
          const e = new Error("Paystack 503 Service Unavailable");
          e.isTransient = true;
          throw e;
        },
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.FAILED_RECONCILIATION);
      expect(res.transient).toBe(true);
      expect(mockPostgresPaymentRepo.markOrderPaymentFailed).not.toHaveBeenCalled();
    });

    it("flags internal_success_external_unverified when internal order is paid but Paystack reports failed", async () => {
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue({
        id: "att-6",
        reference: "PSK_MC-1006_1",
        provider: "paystack",
        status: "recovered",
        expectedAmount: 300000n,
        order: { id: "22222222-2222-4222-8222-222222222226", orderCode: "MC-1006", total: 300000, walletAmountKobo: 0, paymentStatus: "paid", orderStatus: "preparing", paymentReference: "PSK_MC-1006_1" },
      });

      const res = await reconcileSingleReference("PSK_MC-1006_1", {
        paystackVerifyFn: async () => ({
          found: true,
          data: { reference: "PSK_MC-1006_1", status: "failed", amount: 300000, currency: "NGN" },
        }),
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.REQUIRES_REVIEW);
      expect(res.discrepancy.discrepancyType).toBe(DISCREPANCY_TYPES.INTERNAL_SUCCESS_EXTERNAL_UNVERIFIED);
      expect(res.discrepancy.severity).toBe("critical");
    });

    it("flags missing_internal_record when Paystack confirms a charge with no local record (never auto-creates order)", async () => {
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue(null);
      mockPrisma.order.findFirst.mockResolvedValue(null);

      const res = await reconcileSingleReference("PSK_ORPHAN_99", {
        paystackVerifyFn: async () => ({
          found: true,
          data: { id: 888, reference: "PSK_ORPHAN_99", status: "success", amount: 450000, currency: "NGN" },
        }),
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.REQUIRES_REVIEW);
      expect(res.discrepancy.discrepancyType).toBe(DISCREPANCY_TYPES.MISSING_INTERNAL_RECORD);
      expect(mockPostgresPaymentRepo.fulfillPaidOrder).not.toHaveBeenCalled();
    });

    it("never resurrects an already cancelled order when a late Paystack success is discovered", async () => {
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue({
        id: "att-7",
        reference: "PSK_MC-1007_1",
        provider: "paystack",
        status: "failed",
        expectedAmount: 250000n,
        order: { id: "22222222-2222-4222-8222-222222222227", orderCode: "MC-1007", total: 250000, walletAmountKobo: 0, paymentStatus: "pending", orderStatus: "cancelled", paymentReference: "PSK_MC-1007_1" },
      });
      mockPrisma.refund.findFirst.mockResolvedValue(null);

      const res = await reconcileSingleReference("PSK_MC-1007_1", {
        allowAutoResolve: true,
        paystackVerifyFn: async () => ({
          found: true,
          data: { reference: "PSK_MC-1007_1", status: "success", amount: 250000, fees: 3750, currency: "NGN" },
        }),
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.REQUIRES_REVIEW);
      expect(mockPostgresPaymentRepo.fulfillPaidOrder).not.toHaveBeenCalled();
    });
  });

  describe("B. Split Wallet + Paystack & Wallet Funding Reconciliation", () => {
    it("validates split payment against exact Paystack remainder (total - walletAmountKobo)", async () => {
      const splitOrder = {
        id: "22222222-2222-4222-8222-222222222228",
        orderCode: "MC-SPLIT-1",
        userId: "33333333-3333-4333-8333-333333333333",
        total: 300000, // ₦3,000
        walletAmountKobo: 100000, // ₦1,000 wallet
        paymentStatus: "paid",
        orderStatus: "preparing",
        paymentReference: "PSK_MC-SPLIT-1_1",
      };
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue({
        id: "att-split",
        reference: "PSK_MC-SPLIT-1_1",
        provider: "paystack",
        transactionType: "split_order_payment",
        paymentMethod: "wallet_paystack_split",
        status: "recovered",
        expectedAmount: 200000n, // ₦2,000 Paystack
        order: splitOrder,
      });

      const res = await reconcileSingleReference("PSK_MC-SPLIT-1_1", {
        paystackVerifyFn: async () => ({
          found: true,
          data: { reference: "PSK_MC-SPLIT-1_1", status: "success", amount: 200000, fees: 3000, currency: "NGN" },
        }),
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.RECONCILED);
      expect(res.autoResolved).toBe(false);
    });

    it("auto-credits unapplied wallet funding (W_FUND_*) safely when Paystack confirms exact principal", async () => {
      mockPrisma.paymentAttempt.findUnique.mockResolvedValue({
        id: "att-wf",
        reference: "W_FUND_user1_1700000_abc",
        provider: "paystack",
        transactionType: "wallet_funding",
        userId: "33333333-3333-4333-8333-333333333333",
        status: "pending",
        expectedAmount: 500000n,
        order: null,
      });
      mockPrisma.order.findFirst.mockResolvedValue(null);
      mockPrisma.walletTransaction.findFirst.mockResolvedValue(null);
      mockWalletRepo.fundUserWalletFromPaystack.mockResolvedValue({ alreadyCredited: false, creditedKobo: 500000 });

      const res = await reconcileSingleReference("W_FUND_user1_1700000_abc", {
        allowAutoResolve: true,
        paystackVerifyFn: async () => ({
          found: true,
          data: {
            id: 777,
            reference: "W_FUND_user1_1700000_abc",
            status: "success",
            amount: 507500, // ₦5,000 principal + ₦75 fee
            fees: 7500,
            currency: "NGN",
            metadata: { type: "wallet_funding", userId: "33333333-3333-4333-8333-333333333333" },
          },
        }),
      });

      expect(res.outcome).toBe(RECONCILIATION_STATUSES.RECONCILED);
      expect(res.autoResolved).toBe(true);
      expect(mockWalletRepo.fundUserWalletFromPaystack).toHaveBeenCalledTimes(1);
    });
  });

  describe("C. Orphan & Duplicate External Payment Scanner", () => {
    it("detects both orphan Paystack payments and duplicate Paystack charges for the same order", async () => {
      const scan = await scanPaystackTransactionsForOrphansAndDuplicates({
        runId: "44444444-4444-4444-8444-444444444444",
        listPaystackFn: async () => ({
          data: [
            {
              id: 101,
              reference: "PSK_ORPHAN_01",
              status: "success",
              amount: 250000,
              currency: "NGN",
              platform: "melachow",
              localStatus: "NOT_FOUND_LOCAL",
              metadata: { platform: "melachow" },
            },
            {
              id: 102,
              reference: "PSK_DUP_ORDER_A",
              status: "success",
              amount: 300000,
              currency: "NGN",
              platform: "melachow",
              localStatus: "MATCHED",
              metadata: { platform: "melachow", orderId: "MC-DUP-1" },
            },
            {
              id: 103,
              reference: "PSK_DUP_ORDER_B",
              status: "success",
              amount: 300000,
              currency: "NGN",
              platform: "melachow",
              localStatus: "MISMATCH_UNPAID_LOCAL",
              metadata: { platform: "melachow", orderId: "MC-DUP-1" },
            },
          ],
        }),
      });

      expect(scan.scanned).toBe(3);
      expect(scan.discrepancies.length).toBe(2);
      const types = scan.discrepancies.map((d) => d.discrepancyType);
      expect(types).toContain(DISCREPANCY_TYPES.MISSING_INTERNAL_RECORD);
      expect(types).toContain(DISCREPANCY_TYPES.DUPLICATE_EXTERNAL_PAYMENT);
    });
  });

  describe("D. Internal Financial Integrity Checks", () => {
    it("detects wallet ledger drift, split allocation mismatch, over-refunds, and vendor escrow inconsistencies", async () => {
      mockPrisma.wallet.findMany.mockResolvedValue([
        { id: "w-1", ownerId: "u-1", ownerModel: "User", balance: 150000 }, // drift vs ledger 100000
      ]);
      mockPrisma.walletTransaction.groupBy.mockResolvedValue([
        { walletId: "w-1", type: "credit", _sum: { amount: 200000 } },
        { walletId: "w-1", type: "debit", _sum: { amount: 100000 } },
      ]);
      mockPrisma.order.findMany.mockResolvedValue([
        {
          id: "55555555-5555-4555-8555-555555555555",
          orderCode: "MC-BAD-SPLIT",
          userId: "33333333-3333-4333-8333-333333333333",
          total: 300000,
          walletAmountKobo: 100000,
          paymentStatus: "paid",
          paymentReference: "PSK_MC-BAD-SPLIT",
          paymentAttempts: [], // missing Paystack attempt!
          walletTransactions: [{ id: "wt-1", amount: 50000 }], // wrong debit!
          refunds: [{ id: "ref-1", amount: 350000n, status: "completed" }], // exceeds total!
          supportRefundSettlements: [],
        },
      ]);
      mockPrisma.refund.findMany.mockResolvedValue([]);
      mockPrisma.vendorOrder.findMany
        .mockResolvedValueOnce([
          {
            id: "vo-bad-release",
            userOrderId: "55555555-5555-4555-8555-555555555555",
            escrowAmount: 200000,
            escrowReleased: true,
            orderStatus: "cancelled",
            userOrder: { id: "55555555-5555-4555-8555-555555555555", orderCode: "MC-BAD-ESC", paymentStatus: "pending", paymentReference: "PSK_1" },
            restaurant: { storeName: "Test Kitchen" },
          },
        ])
        .mockResolvedValueOnce([]);

      const findings = await runInternalFinancialIntegrityChecks({ runId: "44444444-4444-4444-8444-444444444444" });
      expect(findings.walletMismatches).toBe(1);
      expect(findings.partialPaymentMismatches).toBe(1);
      expect(findings.refundMismatches).toBe(1);
      expect(findings.settlementMismatches).toBe(1);
      expect(findings.discrepancies.length).toBe(4);
    });
  });

  describe("E. Controlled Manual Discrepancy Resolution", () => {
    it("enforces valid resolutionMethod & audit reason and logs ActivityLog", async () => {
      await expect(
        resolveDiscrepancy({
          discrepancyId: "11111111-1111-4111-8111-111111111111",
          resolutionMethod: "invalid_method",
          resolutionReason: "Long enough reason",
          admin: { _id: "66666666-6666-4666-8666-666666666666", name: "Finance Lead" },
        })
      ).rejects.toThrow(/Invalid resolutionMethod/);

      mockPrisma.reconciliationDiscrepancy.findUnique.mockResolvedValue({
        id: "11111111-1111-4111-8111-111111111111",
        status: "requires_review",
        discrepancyType: DISCREPANCY_TYPES.AMOUNT_MISMATCH,
        reference: "PSK_MC-1002_1",
        orderCode: "MC-1002",
        auditTrail: [],
      });

      const resolved = await resolveDiscrepancy({
        discrepancyId: "11111111-1111-4111-8111-111111111111",
        resolutionMethod: "refund_confirmed",
        resolutionReason: "Confirmed Paystack partial refund #RF-204 and matched settlement statement",
        admin: { _id: "66666666-6666-4666-8666-666666666666", name: "Finance Lead" },
      });

      expect(resolved.status).toBe("resolved");
      expect(resolved.resolutionMethod).toBe("refund_confirmed");
      expect(mockPrisma.activityLog.create).toHaveBeenCalledTimes(1);
      expect(mockPrisma.paymentAttempt.updateMany).toHaveBeenCalledTimes(1);
    });
  });

  describe("F. Paystack Transaction Enrichment False-Mismatch Fix", () => {
    it("marks refunded orders and verified wallet top-ups as MATCHED", () => {
      const refundedOrderTx = enrichTransactionWithLocalStatus(
        { reference: "PSK_REF_1", status: "success", amount: 250000 },
        { _id: "o1", orderId: "MC-REF-1", total: 2500, status: "cancelled", paymentStatus: "refunded" },
        null
      );
      expect(refundedOrderTx.localStatus).toBe("MATCHED");

      const walletTopupTx = enrichTransactionWithLocalStatus(
        { reference: "W_FUND_u1_123", status: "success", amount: 500000, metadata: { type: "wallet_funding" } },
        null,
        { _id: "a1", reference: "W_FUND_u1_123", transactionType: "wallet_funding", status: "success" }
      );
      expect(walletTopupTx.localStatus).toBe("MATCHED");
    });
  });

  describe("G. Paystack Webhook Signature, Idempotency & Retry Safety", () => {
    const buildRes = () => {
      const res = { statusCode: 200, body: null };
      res.status = jest.fn((code) => {
        res.statusCode = code;
        return res;
      });
      res.send = jest.fn((payload) => {
        res.body = payload;
        return res;
      });
      return res;
    };

    const sign = (rawBody, secret) => crypto.createHmac("sha512", secret).update(rawBody).digest("hex");

    beforeEach(() => {
      process.env.PAYSTACK_SECRET_KEY = "sk_test_reconciliation_secret";
      process.env.DB_PRIMARY_PROVIDER = "postgres";
      process.env.POSTGRES_MIGRATION_ENABLED = "true";
      process.env.DB_PAYMENT_WRITE_PROVIDER = "postgres";
    });

    it("rejects invalid HMAC signatures with 400", async () => {
      const rawBody = Buffer.from(JSON.stringify({ event: "charge.success", data: { reference: "PSK_BAD_SIG" } }));
      const req = { body: rawBody, headers: { "x-paystack-signature": "bad_signature" } };
      const res = buildRes();

      await paystackWebhook(req, res);
      expect(res.statusCode).toBe(400);
    });

    it("deduplicates already-processed webhooks via durable PaymentWebhookEvent without re-running fulfillment", async () => {
      const rawBody = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 555, reference: "PSK_DUP_WH", status: "success", amount: 100000 } }));
      const req = { body: rawBody, headers: { "x-paystack-signature": sign(rawBody, process.env.PAYSTACK_SECRET_KEY) } };
      const res = buildRes();
      mockPostgresPaymentRepo.recordOrCheckWebhookEvent.mockResolvedValue({ alreadyProcessed: true });

      await paystackWebhook(req, res);
      expect(res.statusCode).toBe(200);
      expect(mockPostgresPaymentRepo.fulfillPaidOrder).not.toHaveBeenCalled();
    });

    it("returns HTTP 500 on transient DB fulfillment error so Paystack safely retries instead of silently dropping", async () => {
      const rawBody = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: 556, reference: "PSK_RETRY_WH", status: "success", amount: 100000, fees: 1500, currency: "NGN" } }));
      const req = { body: rawBody, headers: { "x-paystack-signature": sign(rawBody, process.env.PAYSTACK_SECRET_KEY) } };
      const res = buildRes();
      mockPostgresPaymentRepo.recordOrCheckWebhookEvent.mockResolvedValue({ alreadyProcessed: false });
      mockPostgresPaymentRepo.findOrderByPaymentReference.mockResolvedValue({
        id: "77777777-7777-4777-8777-777777777777",
        orderCode: "MC-RETRY-1",
        userId: "33333333-3333-4333-8333-333333333333",
        total: 100000,
        walletAmountKobo: 0,
        paymentStatus: "pending",
        orderStatus: "pending",
        paymentReference: "PSK_RETRY_WH",
      });
      mockPostgresPaymentRepo.hasProcessedWebhookEvent.mockResolvedValue(false);
      mockPostgresPaymentRepo.validateSuccessfulPaymentForOrder.mockResolvedValue({ paidKobo: 100000 });
      const transientErr = new Error("Transaction serialization failure P2034");
      transientErr.code = "P2034";
      mockPostgresPaymentRepo.fulfillPaidOrder.mockRejectedValue(transientErr);

      await paystackWebhook(req, res);
      expect(res.statusCode).toBe(500);
      expect(mockPostgresPaymentRepo.completeWebhookEvent).toHaveBeenCalledWith(
        expect.objectContaining({ processingStatus: "failed" })
      );
    });

    it("records Paystack charge.dispute.create events as critical dispute_open discrepancies", async () => {
      const rawBody = Buffer.from(JSON.stringify({
        event: "charge.dispute.create",
        data: { id: 9090, amount: 250000, reason: "fraudulent", transaction: { reference: "PSK_DISP_1" } },
      }));
      const req = { body: rawBody, headers: { "x-paystack-signature": sign(rawBody, process.env.PAYSTACK_SECRET_KEY) } };
      const res = buildRes();
      mockPostgresPaymentRepo.recordOrCheckWebhookEvent.mockResolvedValue({ alreadyProcessed: false });
      mockPostgresPaymentRepo.findOrderByPaymentReference.mockResolvedValue({
        id: "88888888-8888-4888-8888-888888888888",
        orderCode: "MC-DISP-1",
        userId: "33333333-3333-4333-8333-333333333333",
        paymentStatus: "paid",
      });

      await paystackWebhook(req, res);
      expect(res.statusCode).toBe(200);
      expect(mockPrisma.reconciliationDiscrepancy.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            discrepancyType: DISCREPANCY_TYPES.DISPUTE_OPEN,
            severity: "critical",
          }),
        })
      );
    });
  });
});
