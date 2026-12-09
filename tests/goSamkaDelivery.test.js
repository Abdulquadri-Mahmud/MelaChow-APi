import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const db = {
  goLogisticsDelivery: {
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    update: jest.fn(),
  },
  shoppingOrder: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  parcelOrder: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  $executeRawUnsafe: jest.fn(),
  $transaction: jest.fn(),
};

jest.unstable_mockModule("../config/prisma.js", () => ({ default: db }));
jest.unstable_mockModule("../services/platformConfig.service.js", () => ({
  getPlatformConfig: jest.fn().mockResolvedValue({
    independentRiderCommissionPct: 10,
  }),
}));
jest.unstable_mockModule("../services/go/verification.service.js", () => ({
  applyGoLogisticsStatus: jest.fn(),
}));

const { dispatchGoSamkaDelivery } = await import("../services/go/samkaGoDelivery.service.js");
const { calculateGoDeliveryMarginKobo } = await import("../services/go/samkaSettlement.js");

const DELIVERY_UUID = "22222222-2222-4222-8222-222222222222";

const delivery = {
  id: "go-logistics-1",
  sourceOrderId: "shop-order-1",
  sourceOrderReference: "SHOP-1",
  shoppingOrderId: "shop-order-1",
  parcelOrderId: null,
  externalDeliveryId: null,
  dispatchStatus: "pending",
  attempts: 0,
};

const shopOrder = {
  id: "shop-order-1",
  paymentStatus: "paid",
  status: "shopping_complete",
  deliveryFee: 100000,
  pickupPointMode: "branch",
  branch: { latitude: 6.5, longitude: 3.4, address: "Pickup address" },
  deliveryAddress: { latitude: 6.6, longitude: 3.5, address: "Dropoff address" },
  items: [{ itemName: "Rice", requestedQuantity: 1 }],
};

const response = (body) => ({
  ok: true,
  text: async () => JSON.stringify(body),
});

describe("Go Samka dispatch fee split", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SAMKA_LOGISTICS_BASE_URL = "https://samka.test";
    process.env.SAMKA_LOGISTICS_SOURCE_KEY = "source-key";
    delete process.env.SAMKA_NET_FEE_ENABLED;
    db.goLogisticsDelivery.findUnique.mockResolvedValue(delivery);
    db.goLogisticsDelivery.updateMany.mockResolvedValue({ count: 1 });
    db.goLogisticsDelivery.update.mockImplementation(async ({ data }) => ({ ...delivery, ...data }));
    db.shoppingOrder.findUnique.mockResolvedValue(shopOrder);
    db.shoppingOrder.update.mockResolvedValue(shopOrder);
    db.$executeRawUnsafe.mockResolvedValue(1);
    db.$transaction.mockImplementation((callback) => callback(db));
    global.fetch = jest.fn()
      .mockResolvedValueOnce(response({ id: DELIVERY_UUID }))
      .mockResolvedValueOnce(response({
        id: DELIVERY_UUID,
        sourceOrderId: delivery.sourceOrderId,
        sourceOrderReference: delivery.sourceOrderReference,
      }));
  });

  describe("Go delivery margin settlement", () => {
    it("uses actual rider payout and Samka commission while retaining the fleet share", () => {
      expect(calculateGoDeliveryMarginKobo({
        deliveryFeeKobo: 100000n,
        dispatchCostKobo: 90000n,
        riderEarningKobo: 72000n,
        riderCommissionKobo: 0n,
        fleetCommissionKobo: 18000n,
      })).toBe(28000n);
    });

    it("uses the confirmed dispatch cost and fleet share when rider payout is missing", () => {
      expect(calculateGoDeliveryMarginKobo({
        deliveryFeeKobo: 100000n,
        dispatchCostKobo: 90000n,
        riderEarningKobo: null,
        riderCommissionKobo: null,
        fleetCommissionKobo: 18000n,
      })).toBe(28000n);
    });

    it("does not invent a delivery margin until provider cost is confirmed", () => {
      expect(calculateGoDeliveryMarginKobo({
        deliveryFeeKobo: 100000n,
        dispatchCostKobo: null,
        riderEarningKobo: 72000n,
        riderCommissionKobo: 0n,
        fleetCommissionKobo: 18000n,
      })).toBeNull();
    });
  });

  it("retains the configured independent-rider commission before sending the net rider fee", async () => {
    await dispatchGoSamkaDelivery(delivery.id);

    const [postUrl, postOptions] = global.fetch.mock.calls[0];
    expect(postUrl).toBe("https://samka.test/api/source-deliveries/net-fee");
    const sentPayload = JSON.parse(postOptions.body);
    expect(sentPayload.riderFee).toBe(900);
    expect(sentPayload).not.toHaveProperty("riderCommission");
    expect(db.goLogisticsDelivery.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ melachowCommissionKobo: 10000n }),
    }));
  });

  it("sends the net rider fee through the legacy endpoint when net-fee mode is disabled", async () => {
    process.env.SAMKA_NET_FEE_ENABLED = "false";

    await dispatchGoSamkaDelivery(delivery.id);

    const [postUrl, postOptions] = global.fetch.mock.calls[0];
    expect(postUrl).toBe("https://samka.test/api/source-deliveries");
    expect(JSON.parse(postOptions.body)).toMatchObject({
      estimatedFee: 900,
      riderCommission: 0,
    });
  });
});
