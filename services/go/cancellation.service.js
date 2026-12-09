import prisma from "../../config/prisma.js";
import { idOrLegacyWhere } from "./identity.util.js";
import { notifyCustomerGoOrderStatus } from "./verification.service.js";

async function customerIdFromToken(tokenUserId) {
  const where = idOrLegacyWhere(tokenUserId);
  const user = where ? await prisma.user.findFirst({ where, select: { id: true } }) : null;
  if (!user) throw Object.assign(new Error("Customer account could not be matched to the Go service."), { statusCode: 401 });
  return user.id;
}

async function walletRefund(tx, { customerId, orderId, service, orderReference, amount, spent }) {
  if (amount <= 0n) return null;
  if (amount > 2_147_483_647n) throw Object.assign(new Error("Refund exceeds the wallet ledger limit and needs Finance review."), { statusCode: 409 });
  const key = `melachow_go_cancel:${service}:${orderId}`;
  const existing = await tx.walletTransaction.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
  if (existing) return null;
  const wallet = await tx.wallet.upsert({ where: { ownerId_ownerModel: { ownerId: customerId, ownerModel: "User" } }, create: { ownerId: customerId, ownerModel: "User", balance: Number(amount), totalEarned: 0, totalWithdrawn: 0 }, update: { balance: { increment: Number(amount) } } });
  const reference = `GO_CANCEL_${service}_${orderId.replaceAll("-", "")}`;
  await tx.walletTransaction.create({ data: { walletId: wallet.id, type: "credit", amount: Number(amount), transactionType: "refund", reference, idempotencyKey: key, description: `MelaChow Go ${service} cancellation refund for ${orderReference}.`, metadata: { source: "melachow_go_cancellation", service, orderId, orderReference, amountKobo: String(amount), retainedVerifiedSpendKobo: String(spent) } } });
  await tx.refund.create({ data: { userId: customerId, amount, reason: `MelaChow Go ${service} cancellation; verified purchase spend retained`, status: "completed", idempotencyKey: key, paymentReference: reference, refundChannel: "wallet", walletAmountKobo: amount, externalAmountKobo: 0n, reconciliationStatus: "reconciled", reconciledAt: new Date(), completedAt: new Date(), metadata: { service, orderId, orderReference, retainedVerifiedSpendKobo: String(spent) } } });
  await tx.transaction.upsert({ where: { reference }, create: { userId: customerId, ...(service === "SHOP" ? { shoppingOrderId: orderId } : { parcelOrderId: orderId }), reference, amount, type: `melachow_go_${service.toLowerCase()}_cancellation_refund`, status: "success", provider: "wallet", metadata: { orderReference, retainedVerifiedSpendKobo: String(spent) } }, update: {} });
  return { amountKobo: String(amount), channel: "wallet" };
}

async function ensureCancellable(tx, service, order) {
  const mapping = service === "SHOP"
    ? await tx.goLogisticsDelivery.findUnique({ where: { shoppingOrderId: order.id } })
    : await tx.goLogisticsDelivery.findUnique({ where: { parcelOrderId: order.id } });
  if (mapping?.dispatchStatus === "dispatching" || mapping?.externalDeliveryId || [3, 4, 5, 6, 7, 8].includes(Number(mapping?.externalStatus))) {
    throw Object.assign(new Error("This Go order has entered Samka dispatch. Contact support to cancel and reconcile rider fees."), { statusCode: 409 });
  }
  if (service === "SHOP" && ["picked_up", "in_transit", "delivered"].includes(order.status)) throw Object.assign(new Error("A picked-up shopping order cannot be cancelled by the customer."), { statusCode: 409 });
  if (service === "SEND" && ["picked_up", "in_transit", "delivered", "returned"].includes(order.status)) throw Object.assign(new Error("A parcel already in rider custody cannot be cancelled by the customer."), { statusCode: 409 });
  const activeTopUp = service === "SHOP" ? await tx.paymentAttempt.findFirst({ where: { shoppingOrderId: order.id, transactionType: "melachow_go_shop_additional_budget", status: { in: ["initialized", "pending", "processing"] } }, select: { id: true } }) : null;
  if (activeTopUp) throw Object.assign(new Error("An additional shopping payment is still in progress. Complete or expire it before cancellation."), { statusCode: 409 });
  const activePayment = await tx.paymentAttempt.findFirst({ where: { ...(service === "SHOP" ? { shoppingOrderId: order.id } : { parcelOrderId: order.id }), transactionType: { not: "melachow_go_shop_additional_budget" }, status: { in: ["initialized", "pending", "processing"] } }, select: { id: true } });
  if (activePayment) throw Object.assign(new Error("A payment is still in progress. Complete or resolve it before cancellation."), { statusCode: 409 });
  return mapping;
}

export async function cancelCustomerGoOrder(tokenUserId, service, orderId) {
  const customerId = await customerIdFromToken(tokenUserId);
  const model = service === "SHOP" ? "shoppingOrder" : "parcelOrder";
  let newlyCancelledOrder = null;
  const result = await prisma.$transaction(async (tx) => {
    if (service === "SHOP") await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${String(orderId)}::uuid FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM "parcel_orders" WHERE id = ${String(orderId)}::uuid FOR UPDATE`;
    const order = await tx[model].findFirst({ where: { id: String(orderId), customerId }, ...(service === "SHOP" ? { include: { items: true, receipts: true, floats: true } } : {}) });
    if (!order) throw Object.assign(new Error("Go order was not found."), { statusCode: 404 });
    if (order.status === "cancelled") return { order, refund: null };
    const mapping = await ensureCancellable(tx, service, order);
    let spent = 0n;
    let paid = 0n;
    let previouslyRefunded = 0n;
    if (order.paymentStatus === "paid" || order.paymentStatus === "partially_refunded") {
      if (service === "SHOP") {
        spent = order.receipts.reduce((sum, receipt) => sum + receipt.purchaseAmount, 0n);
        const recordedSpend = order.items.reduce((sum, item) => sum + (item.actualTotal || 0n), 0n);
        if (spent > order.authorisedShoppingBudget || recordedSpend > spent || order.actualPurchaseAmount > 0n && spent < order.actualPurchaseAmount) throw Object.assign(new Error("Receipt reconciliation is incomplete. Finance review is required before cancellation."), { statusCode: 409 });
        paid = order.totalPaid;
        previouslyRefunded = order.amountRefunded || 0n;
      } else paid = order.quotedTotal;
      if (spent > paid) throw Object.assign(new Error("Verified purchase spend exceeds customer payments. Finance review is required."), { statusCode: 409 });
    }
    const refundAmount = paid - spent - previouslyRefunded;
    if (refundAmount < 0n) throw Object.assign(new Error("Refund and verified spend totals exceed customer payments. Finance review is required."), { statusCode: 409 });
    const refund = await walletRefund(tx, { customerId, orderId: order.id, service, orderReference: order.orderReference, amount: refundAmount, spent });
    if (service === "SHOP" && refundAmount > 0n) await tx.shoppingTransaction.upsert({ where: { reference: `GO_CANCEL_SHOP_${order.id}` }, create: { shoppingOrderId: order.id, transactionType: "cancellation_refund", amount: refundAmount, direction: "debit", reference: `GO_CANCEL_SHOP_${order.id}`, paymentMethod: "wallet", description: "Customer cancellation refund after receipt reconciliation." }, update: {} });
    const paymentStatus = paid === 0n ? order.paymentStatus : refundAmount === paid ? "refunded" : refundAmount > 0n ? "partially_refunded" : order.paymentStatus;
    const updated = await tx[model].update({ where: { id: order.id }, data: { status: "cancelled", paymentStatus, amountRefunded: { increment: refundAmount } } });
    if (mapping) await tx.goLogisticsDelivery.update({ where: { id: mapping.id }, data: { dispatchStatus: "terminal", lastError: "Cancelled by customer before rider assignment", nextAttemptAt: new Date("9999-12-31T23:59:59.999Z") } });
    if (service === "SHOP") await tx.shoppingApproval.updateMany({ where: { shoppingOrderId: order.id, customerDecision: "pending" }, data: { customerDecision: "expired", respondedAt: new Date() } });
    if (service === "SHOP") {
      for (const float of order.floats.filter((entry) => entry.status === "allocated")) {
        if (spent > float.amountAllocated) throw Object.assign(new Error("Receipt spend exceeds the allocated company float. Finance review is required."), { statusCode: 409 });
        await tx.shoppingFloat.update({ where: { id: float.id }, data: { amountSpent: spent, status: "cancelled", reconciledAt: new Date(), notes: `${float.notes || ""}\nOrder cancelled; verified receipts: ${spent} kobo.`.trim().slice(0, 1000) } });
        const returned = float.amountAllocated - spent;
        if (returned > 0n) await tx.shoppingTransaction.upsert({ where: { reference: `GO_CANCEL_FLOAT_${float.id}` }, create: { shoppingOrderId: order.id, agentId: order.assignedAgentId, transactionType: "float_return", amount: returned, direction: "credit", reference: `GO_CANCEL_FLOAT_${float.id}`, paymentMethod: "shopping_float", description: "Unused company float returned when the customer cancelled the order." }, update: {} });
      }
    }
    await tx.goVerificationCode.updateMany({ where: { sourceOrderId: order.id, verifiedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.goAuditEvent.create({ data: { actorId: customerId, actorRole: "customer", action: `go.${service.toLowerCase()}_order.cancelled`, entityType: service === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: order.id, details: { orderReference: order.orderReference, refundKobo: String(refundAmount), verifiedSpendKobo: String(spent), refundChannel: refundAmount > 0n ? "wallet" : null } } });
    newlyCancelledOrder = updated;
    return { order: updated, refund };
  }, { isolationLevel: "Serializable" });

  if (newlyCancelledOrder?.customerId) {
    notifyCustomerGoOrderStatus({
      customerId: newlyCancelledOrder.customerId,
      orderId: newlyCancelledOrder.id,
      orderReference: newlyCancelledOrder.orderReference,
      service: String(service || "SHOP").toUpperCase(),
      status: "cancelled",
    });
  }
  return result;
}
