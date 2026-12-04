import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import crypto from "crypto";

const orderId = "11111111-1111-4111-8111-111111111111";
const deliveryId = "22222222-2222-4222-8222-222222222222";
const riderId = "33333333-3333-4333-8333-333333333333";
const tx = {
  $queryRaw: jest.fn(),
  shoppingOrder: { findUnique: jest.fn(), update: jest.fn() },
  parcelOrder: { findUnique: jest.fn(), update: jest.fn() },
  goVerificationCode: { updateMany: jest.fn(), create: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  goAuditEvent: { create: jest.fn() },
};
const db = {
  $transaction: jest.fn(async (fn) => fn(tx)),
  goLogisticsDelivery: { findFirst: jest.fn() },
  shoppingOrder: { update: jest.fn() },
  parcelOrder: { update: jest.fn() },
};

jest.unstable_mockModule("../../config/prisma.js", () => ({ default: db }));
const { verifyGoCode, applyGoLogisticsStatus } = await import("../../services/go/verification.service.js");

const rowFor = (code, overrides = {}) => ({
  id: "verification-id",
  sourceOrderId: orderId,
  service: "SHOP",
  codeType: "pickup",
  codeHash: crypto.createHash("sha256").update(`test-pepper:${orderId}:pickup:${code}`).digest("hex"),
  assignedRiderId: riderId,
  expiresAt: new Date(Date.now() + 60_000),
  attempts: 0,
  maxAttempts: 5,
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GO_VERIFICATION_PEPPER = "test-pepper";
  tx.$queryRaw.mockResolvedValue([]);
  tx.goVerificationCode.findFirst.mockResolvedValue(rowFor("001234"));
  tx.goVerificationCode.updateMany.mockResolvedValue({ count: 0 });
  tx.shoppingOrder.findUnique.mockResolvedValue({ id: orderId, paymentStatus: "paid", status: "rider_assigned", logisticsDeliveryId: deliveryId, pickupVerifiedAt: null });
  tx.shoppingOrder.update.mockResolvedValue({ id: orderId, status: "picked_up" });
  db.goLogisticsDelivery.findFirst.mockResolvedValue({ shoppingOrderId: orderId, parcelOrderId: null, sourceOrderId: orderId, externalDeliveryId: deliveryId });
});

describe("MelaChow Go handoff codes", () => {
  it("rejects malformed codes before database access", async () => {
    await expect(verifyGoCode({ sourceOrderId: orderId, codeType: "pickup", code: "123" })).rejects.toMatchObject({ statusCode: 400 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a code issued to another rider", async () => {
    await expect(verifyGoCode({ sourceOrderId: orderId, codeType: "pickup", code: "001234", assignedRiderId: "other-rider", externalDeliveryId: deliveryId })).rejects.toMatchObject({ statusCode: 403 });
    expect(tx.goVerificationCode.update).not.toHaveBeenCalled();
  });

  it("counts an incorrect guess and does not advance the order", async () => {
    await expect(verifyGoCode({ sourceOrderId: orderId, codeType: "pickup", code: "999999", assignedRiderId: riderId, externalDeliveryId: deliveryId })).rejects.toMatchObject({ statusCode: 422 });
    expect(tx.goVerificationCode.update).toHaveBeenCalledWith({ where: { id: "verification-id" }, data: { attempts: { increment: 1 } } });
    expect(tx.shoppingOrder.update).not.toHaveBeenCalled();
  });

  it("rejects expired codes", async () => {
    tx.goVerificationCode.findFirst.mockResolvedValue(rowFor("001234", { expiresAt: new Date(Date.now() - 1) }));
    await expect(verifyGoCode({ sourceOrderId: orderId, codeType: "pickup", code: "001234", assignedRiderId: riderId, externalDeliveryId: deliveryId })).rejects.toMatchObject({ statusCode: 422 });
    expect(tx.shoppingOrder.update).not.toHaveBeenCalled();
  });

  it("requires a rider-bound code and matching logistics delivery", async () => {
    await expect(verifyGoCode({ sourceOrderId: orderId, codeType: "pickup", code: "001234", assignedRiderId: riderId, externalDeliveryId: "wrong-delivery" })).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.goVerificationCode.update).not.toHaveBeenCalled();
  });

  it("accepts the leading-zero code for the assigned rider and advances pickup", async () => {
    const result = await verifyGoCode({ sourceOrderId: orderId, codeType: "pickup", code: "001234", assignedRiderId: riderId, externalDeliveryId: deliveryId });
    expect(result.verified).toBe(true);
    expect(tx.shoppingOrder.update).toHaveBeenCalledWith({ where: { id: orderId }, data: { pickupVerifiedAt: expect.any(Date), status: "picked_up" } });
    expect(tx.goVerificationCode.update).toHaveBeenCalledWith({ where: { id: "verification-id" }, data: { verifiedAt: expect.any(Date), attempts: { increment: 1 } } });
  });

  it("keeps a validated pickup pending until Samka confirms collection", async () => {
    await verifyGoCode({ sourceOrderId: orderId, codeType: "pickup", code: "001234", assignedRiderId: riderId, externalDeliveryId: deliveryId, validationOnly: true });
    expect(tx.goVerificationCode.update).toHaveBeenCalledWith({ where: { id: "verification-id" }, data: { validationAt: expect.any(Date), attempts: { increment: 1 } } });
    expect(tx.shoppingOrder.update).not.toHaveBeenCalled();

    tx.goVerificationCode.findFirst.mockResolvedValue(rowFor("001234", { validationAt: new Date() }));
    await applyGoLogisticsStatus({ sourceOrderId: orderId, externalDeliveryId: deliveryId, status: 6 });
    expect(tx.shoppingOrder.update).toHaveBeenCalledWith({ where: { id: orderId }, data: { pickupVerifiedAt: expect.any(Date), status: "picked_up" } });
    expect(tx.goVerificationCode.update).toHaveBeenLastCalledWith({ where: { id: "verification-id" }, data: { verifiedAt: expect.any(Date) } });
  });

  it("routes a cancelled Send after pickup to the return queue", async () => {
    db.goLogisticsDelivery.findFirst.mockResolvedValue({ shoppingOrderId: null, parcelOrderId: orderId, sourceOrderId: orderId, externalDeliveryId: deliveryId });
    tx.parcelOrder.findUnique.mockResolvedValue({ id: orderId, status: "picked_up", paymentStatus: "paid", pickupVerifiedAt: new Date() });
    await applyGoLogisticsStatus({ sourceOrderId: orderId, externalDeliveryId: deliveryId, status: 9 });
    expect(tx.parcelOrder.update).toHaveBeenCalledWith({ where: { id: orderId }, data: { status: "return_pending" } });
    expect(tx.goAuditEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "go.delivery.issue.opened" }) }));
  });

  it("routes a failed Send before pickup to failed collection", async () => {
    db.goLogisticsDelivery.findFirst.mockResolvedValue({ shoppingOrderId: null, parcelOrderId: orderId, sourceOrderId: orderId, externalDeliveryId: deliveryId });
    tx.parcelOrder.findUnique.mockResolvedValue({ id: orderId, status: "rider_assigned", paymentStatus: "paid", pickupVerifiedAt: null });
    await applyGoLogisticsStatus({ sourceOrderId: orderId, externalDeliveryId: deliveryId, status: 10 });
    expect(tx.parcelOrder.update).toHaveBeenCalledWith({ where: { id: orderId }, data: { status: "failed_pickup" } });
  });

  it("routes a failed Send after pickup to failed delivery", async () => {
    db.goLogisticsDelivery.findFirst.mockResolvedValue({ shoppingOrderId: null, parcelOrderId: orderId, sourceOrderId: orderId, externalDeliveryId: deliveryId });
    tx.parcelOrder.findUnique.mockResolvedValue({ id: orderId, status: "in_transit", paymentStatus: "paid", pickupVerifiedAt: new Date() });
    await applyGoLogisticsStatus({ sourceOrderId: orderId, externalDeliveryId: deliveryId, status: 10 });
    expect(tx.parcelOrder.update).toHaveBeenCalledWith({ where: { id: orderId }, data: { status: "failed_delivery" } });
  });
});
