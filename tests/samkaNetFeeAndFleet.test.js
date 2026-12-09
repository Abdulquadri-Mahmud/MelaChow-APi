import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const db = {
  vendor: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
  },
  logisticsDelivery: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  goLogisticsDelivery: {
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  vendorOrder: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  order: {
    update: jest.fn(),
  },
  wallet: {
    findFirst: jest.fn(),
    upsert: jest.fn(),
    update: jest.fn(),
  },
  walletTransaction: {
    createMany: jest.fn(),
  },
  $executeRawUnsafe: jest.fn(),
  $transaction: jest.fn(),
};

jest.unstable_mockModule("../config/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../services/go/verification.service.js", () => ({
  applyGoLogisticsStatus: jest.fn().mockResolvedValue({ id: "go-order-1", status: "delivered" }),
}));
jest.unstable_mockModule("../services/platformConfig.service.js", () => ({
  getPlatformConfig: jest.fn().mockResolvedValue({
    riderSplitMode: "ownership_tiers",
    companyFleetUsageSharePct: 20,
    companyFleetRiderCommissionPct: 10,
    independentRiderCommissionPct: 10,
  }),
}));
jest.unstable_mockModule("../services/notification.service.js", () => ({
  sendOrderNotification: jest.fn().mockResolvedValue(true),
  sendVendorNotification: jest.fn().mockResolvedValue(true),
}));

const {
  buildSamkaDeliveryPayload,
  calculateSamkaNetFeeSplit,
  dispatchSamkaDelivery,
  processSamkaCallback,
} = await import("../services/logistics/samkaLogistics.service.js");
const {
  toSamkaBusinessRecord,
  syncSamkaBusinesses,
  syncAllVendorsToSamka,
} = await import("../services/logistics/samkaBusinessSync.service.js");
const { samkaLogisticsAdmin } = await import("../services/logistics/samkaLogisticsAdmin.service.js");

const VENDOR_UUID = "11111111-1111-4111-8111-111111111111";
const ADMIN_UUID = "0199d2d7-5f40-7b6d-87dd-c3e7558da245";
const EXT_DELIVERY_UUID = "22222222-2222-4222-8222-222222222222";

const sampleDelivery = () => ({
  id: "handoff-1",
  vendorOrderId: "vo-1",
  sourceOrderId: "vo-1",
  sourceOrderReference: "ORD-NET1:vo-1",
  externalDeliveryId: null,
  dispatchStatus: "pending",
  attempts: 0,
  vendorOrder: {
    id: "vo-1",
    restaurantId: VENDOR_UUID,
    userOrderId: "ord-1",
    deliveryShare: 0,
    escrowAmount: 250000,
    escrowReleased: false,
    orderStatus: "ready_for_pickup",
    items: [{ name: "Jollof Rice", quantity: 1 }],
    restaurant: {
      id: VENDOR_UUID,
      storeName: "Mela Kitchen",
      phone: "+2348011111111",
      pickupLatitude: 6.5244,
      pickupLongitude: 3.3792,
      pickupFormattedAddress: "10 Admiralty Way, Lekki",
    },
    userOrder: {
      id: "ord-1",
      orderCode: "ORD-NET1",
      userId: "user-1",
      phone: "+2348022222222",
      deliveryFee: 100000, // ₦1,000 in kobo
      vendorDeliveryFees: [{ restaurantId: VENDOR_UUID, deliveryFee: 100000, distanceMeters: 4200 }],
      deliveryAddress: { latitude: 6.55, longitude: 3.39, address: "22 Isaac John, Ikeja" },
      vendorOrders: [{ id: "vo-1", orderStatus: "ready_for_pickup" }],
      riderAssignment: {},
      statusLog: [],
    },
  },
});

describe("SamkaTech Logistics Net-Fee, Business Sync & Fleet Admin Integration", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SAMKA_LOGISTICS_BASE_URL = "https://samka.test";
    process.env.SAMKA_LOGISTICS_SOURCE_KEY = "source-key-123";
    process.env.SAMKA_LOGISTICS_SOURCE_ADMIN_KEY = "admin-key-456";
    delete process.env.SAMKA_NET_FEE_ENABLED;
    global.fetch = jest.fn();
  });

  describe("A. Delivery fee and net-fee contract", () => {
    it("retains MelaChow base commission (without double-deducting fleet share) and builds net-fee payload with businessId", async () => {
      const split = calculateSamkaNetFeeSplit(100000, {
        riderSplitMode: "ownership_tiers",
        companyFleetUsageSharePct: 20,
        companyFleetRiderCommissionPct: 10,
        independentRiderCommissionPct: 10,
      });
      // 10% retained by MelaChow (₦100), ₦900 sent to SamkaTech (fleet share NOT deducted in MelaChow)
      expect(split.melachowCommissionKobo).toBe(10000);
      expect(split.riderFeeKobo).toBe(90000);
      expect(split.riderFeeNaira).toBe(900);

      const { payload } = await buildSamkaDeliveryPayload(sampleDelivery());
      expect(payload).toMatchObject({
        source: "MelaChow",
        sourceOrderId: "vo-1",
        sourceOrderReference: "ORD-NET1:vo-1",
        riderFee: 900,
        businessId: VENDOR_UUID,
        currency: "NGN",
        estimatedDistance: 4.2,
      });
      expect(payload).not.toHaveProperty("riderCommission");
      expect(payload).not.toHaveProperty("estimatedFee");
    });

    it("dispatches to POST /api/source-deliveries/net-fee using X-Logistics-Source-Key and prevents duplicate dispatch", async () => {
      const delivery = sampleDelivery();
      db.logisticsDelivery.findUnique.mockResolvedValue(delivery);
      db.logisticsDelivery.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 1 });

      global.fetch
        .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ id: EXT_DELIVERY_UUID }) })
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({
            id: EXT_DELIVERY_UUID,
            sourceOrderId: "vo-1",
            sourceOrderReference: "ORD-NET1:vo-1",
            status: "SearchingForRider",
          }),
        });

      await dispatchSamkaDelivery("handoff-1");

      const [postUrl, postInit] = global.fetch.mock.calls[0];
      expect(postUrl).toBe("https://samka.test/api/source-deliveries/net-fee");
      expect(postInit.method).toBe("POST");
      expect(postInit.headers["X-Logistics-Source-Key"]).toBe("source-key-123");
      const sentBody = JSON.parse(postInit.body);
      expect(sentBody.riderFee).toBe(900);
      expect(sentBody.businessId).toBe(VENDOR_UUID);
      expect(sentBody).not.toHaveProperty("riderCommission");

      // Duplicate dispatch attempt is a no-op once externalDeliveryId is present
      global.fetch.mockClear();
      db.logisticsDelivery.findUnique.mockResolvedValue({ ...delivery, externalDeliveryId: EXT_DELIVERY_UUID, dispatchStatus: "dispatched" });
      await dispatchSamkaDelivery("handoff-1");
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe("B. Restaurant directory synchronization", () => {
    it("maps vendor to { businessId, name, isActive } using stable UUID and posts array to /api/source-deliveries/businesses?source=MelaChow", async () => {
      const activeRecord = toSamkaBusinessRecord({
        id: VENDOR_UUID,
        storeName: "Mela Kitchen",
        active: true,
        isApproved: true,
        suspended: false,
        deletedAt: null,
      });
      expect(activeRecord).toEqual({
        businessId: VENDOR_UUID,
        name: "Mela Kitchen",
        isActive: true,
      });

      const suspendedRecord = toSamkaBusinessRecord({
        id: VENDOR_UUID,
        storeName: "Mela Kitchen",
        active: true,
        isApproved: true,
        suspended: true,
        deletedAt: null,
      });
      expect(suspendedRecord.isActive).toBe(false);

      db.vendor.findMany.mockResolvedValue([
        { id: VENDOR_UUID, storeName: "Mela Kitchen", active: true, isApproved: true, suspended: false, deletedAt: null },
      ]);
      global.fetch.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ synced: 1 }) });

      const result = await syncAllVendorsToSamka();
      expect(result.synced).toBe(1);
      const [url, init] = global.fetch.mock.calls[0];
      expect(url).toBe("https://samka.test/api/source-deliveries/businesses?source=MelaChow");
      expect(init.method).toBe("POST");
      expect(init.headers["X-Logistics-Source-Key"]).toBe("source-key-123");
      expect(JSON.parse(init.body)).toEqual([
        { businessId: VENDOR_UUID, name: "Mela Kitchen", isActive: true },
      ]);
    });

    it("handles empty business sync gracefully without HTTP call", async () => {
      const result = await syncSamkaBusinesses([]);
      expect(result.synced).toBe(0);
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe("C. Administrator-managed fleet riders & revenue", () => {
    it("creates Fixed and Percentage commission fleet riders via POST /api/source-admin/riders?source=MelaChow", async () => {
      global.fetch.mockResolvedValue({ ok: true, text: async () => JSON.stringify({ id: "rider-1" }) });

      const riderPayload = {
        fullName: "Chidi Rider",
        email: "chidi@melachow.com",
        phoneNumber: "+2348033333333",
        bankVerificationToken: "bvt_valid_token",
        idDocumentUrl: "https://cdn.melachow.com/id.jpg",
        vehicleDocumentUrl: "https://cdn.melachow.com/veh.jpg",
      };

      await samkaLogisticsAdmin.createRider(ADMIN_UUID, {
        rider: riderPayload,
        commissionMode: "Fixed",
        commissionValue: 150,
      });

      const [url1, init1] = global.fetch.mock.calls[0];
      expect(url1).toBe("https://samka.test/api/source-admin/riders?source=MelaChow");
      expect(init1.method).toBe("POST");
      expect(init1.headers["X-Logistics-Source-Admin-Key"]).toBe("admin-key-456");
      expect(init1.headers["X-Source-Admin-Id"]).toBe(ADMIN_UUID);
      expect(JSON.parse(init1.body)).toEqual({
        rider: riderPayload,
        commissionMode: "Fixed",
        commissionValue: 150,
      });

      await samkaLogisticsAdmin.createRider(ADMIN_UUID, {
        rider: riderPayload,
        commissionMode: "Percentage",
        commissionValue: 20,
      });
      expect(JSON.parse(global.fetch.mock.calls[1][1].body)).toMatchObject({
        commissionMode: "Percentage",
        commissionValue: 20,
      });
    });

    it("rejects invalid commissionMode or percentage > 100", () => {
      expect(() =>
        samkaLogisticsAdmin.createRider(ADMIN_UUID, { rider: { fullName: "A" }, commissionMode: "Invalid", commissionValue: 10 })
      ).toThrow(/commissionMode/);
      expect(() =>
        samkaLogisticsAdmin.createRider(ADMIN_UUID, { rider: { fullName: "A" }, commissionMode: "Percentage", commissionValue: 150 })
      ).toThrow(/exceed 100/);
    });

    it("retrieves fleet revenue from GET /api/source-admin/fleet-revenue?source=MelaChow without recalculation", async () => {
      global.fetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ totalRevenue: 45000, completedDeliveries: 120 }),
      });

      const res = await samkaLogisticsAdmin.getFleetRevenue(ADMIN_UUID, { from: "2026-11-01" });
      expect(res).toEqual({ totalRevenue: 45000, completedDeliveries: 120 });
      const [url, init] = global.fetch.mock.calls[0];
      expect(url).toBe("https://samka.test/api/source-admin/fleet-revenue?source=MelaChow&from=2026-11-01");
      expect(init.headers["X-Logistics-Source-Admin-Key"]).toBe("admin-key-456");
      expect(init.headers["X-Source-Admin-Id"]).toBe(ADMIN_UUID);
    });
  });

  describe("D. Settlement only on Delivered & duplicate completion callback idempotency", () => {
    it("does NOT release escrow or record settlement on Accepted (status 4), settles once on Delivered (status 8), and ignores duplicate Delivered", async () => {
      const delivery = { ...sampleDelivery(), externalDeliveryId: EXT_DELIVERY_UUID, dispatchStatus: "dispatched" };
      db.logisticsDelivery.findFirst.mockResolvedValue(delivery);

      const tx = {
        vendorOrder: { findUnique: jest.fn(), update: jest.fn() },
        logisticsDelivery: { findUnique: jest.fn(), update: jest.fn() },
        order: { update: jest.fn() },
        wallet: { findFirst: jest.fn(), upsert: jest.fn(), update: jest.fn() },
        walletTransaction: { createMany: jest.fn() },
      };
      db.$transaction.mockImplementation(async (cb) => cb(tx));

      // 1. Accepted callback (status 4) — NO settlement, NO escrow release
      tx.vendorOrder.findUnique.mockResolvedValue({ ...delivery.vendorOrder, escrowReleased: false });
      tx.logisticsDelivery.findUnique.mockResolvedValue({ externalStatus: 2 });
      await processSamkaCallback({
        eventType: "delivery.rider.assigned",
        externalDeliveryId: EXT_DELIVERY_UUID,
        sourceOrderId: "vo-1",
        data: { rider: { id: "r-1", name: "Chidi" } },
      });
      expect(tx.walletTransaction.createMany).not.toHaveBeenCalled();
      expect(tx.order.update.mock.calls[0][0].data.riderAssignment.settlement).toBeUndefined();

      // 2. First Delivered callback (status 8) — releases escrow & records MelaChow commission settlement once
      tx.vendorOrder.findUnique.mockResolvedValue({ ...delivery.vendorOrder, escrowReleased: false });
      tx.logisticsDelivery.findUnique.mockResolvedValue({ externalStatus: 7 });
      tx.wallet.findFirst.mockResolvedValue({ id: "admin-wallet", balance: 1000000 });
      tx.wallet.upsert.mockResolvedValue({ id: "vendor-wallet", balance: 0 });
      await processSamkaCallback({
        eventType: "delivery.completed",
        externalDeliveryId: EXT_DELIVERY_UUID,
        sourceOrderId: "vo-1",
        data: {},
      });
      expect(tx.walletTransaction.createMany).toHaveBeenCalledTimes(1);
      const settledOrderUpdate = tx.order.update.mock.calls[1][0].data;
      expect(settledOrderUpdate.riderEarnings).toBe(90000);
      expect(settledOrderUpdate.riderAssignment.settlement).toMatchObject({
        grossFeeKobo: 100000,
        melachowCommissionKobo: 10000,
        riderFeeKobo: 90000,
        logisticsCreditsRiderWallet: true,
      });

      // 3. Duplicate Delivered callback — escrowReleased is already true, so NO duplicate settlement
      tx.walletTransaction.createMany.mockClear();
      tx.order.update.mockClear();
      tx.vendorOrder.findUnique.mockResolvedValue({ ...delivery.vendorOrder, escrowReleased: true, orderStatus: "delivered" });
      tx.logisticsDelivery.findUnique.mockResolvedValue({ externalStatus: 8 });
      await processSamkaCallback({
        eventType: "delivery.completed",
        externalDeliveryId: EXT_DELIVERY_UUID,
        sourceOrderId: "vo-1",
        data: {},
      });
      expect(tx.walletTransaction.createMany).not.toHaveBeenCalled();
      expect(tx.order.update.mock.calls[0][0].data.riderEarnings).toBeUndefined();
    });
  });

  describe("E. Go dispatch settlement callback", () => {
    it("stores the provider final fee as a confirmed Go dispatch cost in kobo", async () => {
      const goDelivery = {
        id: "go-logistics-1",
        sourceOrderId: "go-order-1",
        externalDeliveryId: EXT_DELIVERY_UUID,
        externalStatus: 7,
        resolutionStatus: "open",
      };
      db.goLogisticsDelivery.findFirst.mockResolvedValue(goDelivery);
      db.goLogisticsDelivery.update.mockImplementation(async ({ data }) => ({ ...goDelivery, ...data }));
      db.$executeRawUnsafe.mockResolvedValue(1);

      const result = await processSamkaCallback({
        eventType: "delivery.completed",
        externalDeliveryId: EXT_DELIVERY_UUID,
        sourceOrderId: "go-order-1",
        data: {
          status: "Delivered",
          finalFee: 5.75,
          riderEarning: 5.75,
          riderCommission: 0,
          fleetCommissionAmount: 0,
        },
        payload: { eventType: "delivery.completed" },
      });

      expect(db.goLogisticsDelivery.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: goDelivery.id },
        data: expect.objectContaining({
          dispatchCostKobo: 575n,
          riderEarningKobo: 575n,
          riderCommissionKobo: 0n,
          fleetCommissionKobo: 0n,
          costConfirmedAt: expect.any(Date),
        }),
      }));
      expect(result.goDelivery.dispatchCostKobo).toBe(575n);
    });

    it("retains reported rider earnings without falsely confirming a missing provider fee", async () => {
      const goDelivery = {
        id: "go-logistics-2",
        sourceOrderId: "go-order-2",
        externalDeliveryId: EXT_DELIVERY_UUID,
        externalStatus: 7,
        resolutionStatus: "open",
      };
      db.goLogisticsDelivery.findFirst.mockResolvedValue(goDelivery);
      db.goLogisticsDelivery.update.mockImplementation(async ({ data }) => ({ ...goDelivery, ...data }));

      await processSamkaCallback({
        eventType: "delivery.completed",
        externalDeliveryId: EXT_DELIVERY_UUID,
        sourceOrderId: "go-order-2",
        data: { status: "Delivered", riderEarning: 5.75 },
        payload: { eventType: "delivery.completed" },
      });

      const updateData = db.goLogisticsDelivery.update.mock.calls[0][0].data;
      expect(updateData).not.toHaveProperty("dispatchCostKobo");
      expect(updateData).not.toHaveProperty("costConfirmedAt");
      expect(updateData.riderEarningKobo).toBe(575n);
    });

    it("reconciles a missing finalFee from the complete Samka settlement breakdown", async () => {
      const goDelivery = {
        id: "go-logistics-3",
        sourceOrderId: "go-order-3",
        externalDeliveryId: EXT_DELIVERY_UUID,
        externalStatus: 7,
        resolutionStatus: "open",
      };
      db.goLogisticsDelivery.findFirst.mockResolvedValue(goDelivery);
      db.goLogisticsDelivery.update.mockImplementation(async ({ data }) => ({ ...goDelivery, ...data }));

      await processSamkaCallback({
        eventType: "delivery.completed",
        externalDeliveryId: EXT_DELIVERY_UUID,
        sourceOrderId: "go-order-3",
        data: {
          status: "Delivered",
          riderEarning: 5.2,
          riderCommission: 0,
          fleetCommissionAmount: 0.55,
        },
        payload: { eventType: "delivery.completed" },
      });

      const updateData = db.goLogisticsDelivery.update.mock.calls[0][0].data;
      expect(updateData.dispatchCostKobo).toBe(575n);
      expect(updateData.riderEarningKobo).toBe(520n);
      expect(updateData.fleetCommissionKobo).toBe(55n);
      expect(updateData.costConfirmedAt).toEqual(expect.any(Date));
    });
  });
});
