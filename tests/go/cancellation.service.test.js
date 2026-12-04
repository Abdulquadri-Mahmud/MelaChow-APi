import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const orderId = "11111111-1111-4111-8111-111111111111";
const customerId = "22222222-2222-4222-8222-222222222222";
const tx = {
  $queryRaw: jest.fn(),
  shoppingOrder: { findFirst: jest.fn(), update: jest.fn() },
  parcelOrder: { findFirst: jest.fn(), update: jest.fn() },
  goLogisticsDelivery: { findUnique: jest.fn(), update: jest.fn() },
  paymentAttempt: { findFirst: jest.fn() },
  shoppingApproval: { updateMany: jest.fn() },
  shoppingFloat: { update: jest.fn() },
  shoppingTransaction: { upsert: jest.fn() },
  goVerificationCode: { updateMany: jest.fn() },
  goAuditEvent: { create: jest.fn() },
};
const db = {
  user: { findFirst: jest.fn() },
  $transaction: jest.fn(async (fn) => fn(tx)),
};

jest.unstable_mockModule("../../config/prisma.js", () => ({ default: db }));
const { cancelCustomerGoOrder } = await import("../../services/go/cancellation.service.js");

const unpaidOrder = () => ({
  id: orderId,
  customerId,
  orderReference: "SHOP-TEST-001",
  status: "pending_payment",
  paymentStatus: "pending",
  totalPaid: 0n,
  authorisedShoppingBudget: 0n,
  actualPurchaseAmount: 0n,
  amountRefunded: 0n,
  items: [],
  receipts: [],
  floats: [],
});

beforeEach(() => {
  jest.clearAllMocks();
  db.user.findFirst.mockResolvedValue({ id: customerId });
  tx.shoppingOrder.findFirst.mockResolvedValue(unpaidOrder());
  tx.goLogisticsDelivery.findUnique.mockResolvedValue(null);
  tx.paymentAttempt.findFirst.mockResolvedValue(null);
  tx.shoppingOrder.update.mockImplementation(async ({ data }) => ({ ...unpaidOrder(), ...data }));
  tx.shoppingApproval.updateMany.mockResolvedValue({ count: 0 });
  tx.goVerificationCode.updateMany.mockResolvedValue({ count: 0 });
});

describe("MelaChow Go cancellation guards", () => {
  it("allows an unpaid Shop order to be cancelled before payment starts", async () => {
    const result = await cancelCustomerGoOrder(customerId, "SHOP", orderId);
    expect(result.order.status).toBe("cancelled");
    expect(result.refund).toBeNull();
    expect(tx.shoppingOrder.update).toHaveBeenCalledWith({ where: { id: orderId }, data: { status: "cancelled", paymentStatus: "pending", amountRefunded: { increment: 0n } } });
  });

  it("blocks cancellation while a Paystack payment is in progress", async () => {
    tx.paymentAttempt.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "payment-attempt" });
    await expect(cancelCustomerGoOrder(customerId, "SHOP", orderId)).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.shoppingOrder.update).not.toHaveBeenCalled();
  });

  it("blocks cancellation once Samka has claimed dispatch", async () => {
    tx.goLogisticsDelivery.findUnique.mockResolvedValue({ id: "mapping", dispatchStatus: "dispatching", externalDeliveryId: null, externalStatus: null });
    await expect(cancelCustomerGoOrder(customerId, "SHOP", orderId)).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.paymentAttempt.findFirst).not.toHaveBeenCalled();
    expect(tx.shoppingOrder.update).not.toHaveBeenCalled();
  });
});
