import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const orderId = "11111111-1111-4111-8111-111111111111";
const actorId = "22222222-2222-4222-8222-222222222222";
const customerId = "33333333-3333-4333-8333-333333333333";
const mapping = () => ({ id: "mapping-id", shoppingOrderId: orderId, parcelOrderId: null, externalDeliveryId: "44444444-4444-4444-8444-444444444444", externalStatus: 10, dispatchStatus: "terminal", resolutionStatus: "open", lastError: "Rider failed delivery", shoppingOrder: shopOrder(), parcelOrder: null });
const shopOrder = () => ({ id: orderId, customerId, orderReference: "SHOP-ISSUE-001", status: "refund_pending", paymentStatus: "paid", totalPaid: 5000n, actualPurchaseAmount: 1000n, amountRefunded: 500n, assignedAgentId: actorId, customer: { fullName: "Test Customer", email: "customer@example.com", phone: "08000000000" }, items: [{ itemName: "Rice", actualTotal: 1000n }], receipts: [{ purchaseAmount: 1000n }] });
const tx = {
  $queryRaw: jest.fn(),
  goLogisticsDelivery: { findFirst: jest.fn(), update: jest.fn() },
  shoppingOrder: { update: jest.fn() },
  parcelOrder: { update: jest.fn() },
  wallet: { upsert: jest.fn() },
  walletTransaction: { findUnique: jest.fn(), create: jest.fn() },
  refund: { create: jest.fn() },
  transaction: { create: jest.fn() },
  shoppingTransaction: { create: jest.fn() },
  goAuditEvent: { create: jest.fn() },
};
const db = {
  admin: { findFirst: jest.fn() },
  goLogisticsDelivery: { findMany: jest.fn() },
  $transaction: jest.fn(async (fn) => fn(tx)),
};

jest.unstable_mockModule("../../config/prisma.js", () => ({ default: db }));
const { listGoDeliveryIssues, resolveGoDeliveryIssue } = await import("../../services/go/deliveryIssue.service.js");

beforeEach(() => {
  jest.clearAllMocks();
  db.admin.findFirst.mockResolvedValue({ id: actorId });
  db.goLogisticsDelivery.findMany.mockResolvedValue([mapping()]);
  tx.goLogisticsDelivery.findFirst.mockResolvedValue(mapping());
  tx.goLogisticsDelivery.update.mockImplementation(async ({ data }) => ({ ...mapping(), ...data }));
  tx.shoppingOrder.update.mockImplementation(async ({ data }) => ({ ...shopOrder(), ...data }));
  tx.parcelOrder.update.mockImplementation(async ({ data }) => ({ id: orderId, status: data.status, customer: { fullName: "Test Customer", email: "customer@example.com", phone: "08000000000" } }));
  tx.walletTransaction.findUnique.mockResolvedValue(null);
  tx.wallet.upsert.mockResolvedValue({ id: "wallet-id" });
});

describe("Go delivery issue queue and resolution", () => {
  it("limits refund and close actions to Finance and super-admin", async () => {
    await expect(resolveGoDeliveryIssue({ id: actorId, role: "admin" }, "SHOP", orderId, { action: "refund", reason: "Partial delivery fee refund", refundAmountKobo: "1000" })).rejects.toMatchObject({ statusCode: 403 });
    await expect(resolveGoDeliveryIssue({ id: actorId, role: "agent" }, "SHOP", orderId, { action: "no_refund", reason: "Reviewed with support" })).rejects.toMatchObject({ statusCode: 403 });
    expect(db.admin.findFirst).not.toHaveBeenCalled();
  });

  it("returns role-specific actions in the issue queue", async () => {
    const operations = await listGoDeliveryIssues({ role: "admin" });
    const finance = await listGoDeliveryIssues({ role: "finance-admin" });
    expect(operations[0]).toMatchObject({ service: "SHOP", canMarkReturned: true, canResolveFinancial: false });
    expect(finance[0]).toMatchObject({ canMarkReturned: false, canResolveFinancial: true, customer: { name: "Test Customer" } });
    expect(db.goLogisticsDelivery.findMany.mock.calls[0][0].where).toMatchObject({ externalStatus: { in: [9, 10] }, resolutionStatus: { in: ["open", "returned"] } });
  });

  it("lets Operations confirm a Send return while leaving Finance review open", async () => {
    const send = { ...mapping(), shoppingOrderId: null, parcelOrderId: orderId, shoppingOrder: null, parcelOrder: { ...shopOrder(), status: "return_pending", pickupVerifiedAt: new Date(), quotedTotal: 7000n, amountRefunded: 0n } };
    tx.goLogisticsDelivery.findFirst.mockResolvedValue(send);
    tx.goLogisticsDelivery.update.mockImplementation(async ({ data }) => ({ ...send, ...data }));
    const result = await resolveGoDeliveryIssue({ id: actorId, role: "admin" }, "SEND", orderId, { action: "returned", reason: "Parcel received at pickup branch" });
    expect(tx.parcelOrder.update).toHaveBeenCalledWith({ where: { id: orderId }, data: { status: "returned" } });
    expect(tx.goLogisticsDelivery.update).toHaveBeenCalledWith({ where: { id: "mapping-id" }, data: { resolutionStatus: "returned", resolutionNotes: "Parcel received at pickup branch" } });
    expect(result).toMatchObject({ service: "SEND", orderStatus: "returned", resolutionStatus: "returned", canResolveFinancial: false });
  });

  it("does not permit Operations to process a refund", async () => {
    await expect(resolveGoDeliveryIssue({ id: actorId, role: "admin" }, "SHOP", orderId, { action: "refund", reason: "Refund delivery charges", refundAmountKobo: "1000" })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("blocks Finance refunds when Shop receipts do not reconcile", async () => {
    tx.goLogisticsDelivery.findFirst.mockResolvedValue({ ...mapping(), shoppingOrder: { ...shopOrder(), receipts: [{ purchaseAmount: 500n }] } });
    await expect(resolveGoDeliveryIssue({ id: actorId, role: "finance-admin" }, "SHOP", orderId, { action: "refund", reason: "Refund after failed rider handoff", refundAmountKobo: "1000" })).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.wallet.upsert).not.toHaveBeenCalled();
  });

  it("caps Finance refunds after purchase and prior refunds, then credits the wallet once", async () => {
    tx.shoppingOrder.update.mockImplementation(async ({ data }) => ({ ...shopOrder(), ...data, amountRefunded: shopOrder().amountRefunded + data.amountRefunded.increment }));
    const result = await resolveGoDeliveryIssue({ id: actorId, role: "finance-admin" }, "SHOP", orderId, { action: "refund", reason: "Refund remaining eligible funds", refundAmountKobo: "2000" });
    expect(tx.wallet.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { balance: { increment: 2000 } } }));
    expect(tx.refund.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount: 2000n, status: "completed", refundChannel: "wallet" }) }));
    expect(tx.shoppingOrder.update).toHaveBeenCalledWith({ where: { id: orderId }, data: { amountRefunded: { increment: 2000n }, paymentStatus: "partially_refunded", status: "refund_pending" } });
    expect(tx.goLogisticsDelivery.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ resolutionStatus: "refunded", resolvedBy: actorId }) }));
    expect(result).toMatchObject({ resolutionStatus: "refunded", paymentStatus: "partially_refunded", amountRefundedKobo: "2500" });
  });
});
