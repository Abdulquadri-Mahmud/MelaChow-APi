import prisma from "../../config/prisma.js";
import { idOrLegacyWhere } from "./identity.util.js";

const allowedOpenResolutionStatuses = ["open", "returned"];

function resolveAdminRole(role, action) {
  if (role === "super-admin") return;
  if (action === "returned" && role === "admin") return;
  if (["refund", "no_refund"].includes(action) && role === "finance-admin") return;
  throw Object.assign(new Error("Your role cannot perform this delivery-issue action."), { statusCode: 403 });
}

function issueView(mapping, canMarkReturned, canResolveFinancial) {
  const service = mapping.shoppingOrderId ? "SHOP" : "SEND";
  const order = mapping.shoppingOrder || mapping.parcelOrder;
  return {
    id: mapping.id,
    service,
    orderId: order.id,
    orderReference: order.orderReference,
    orderStatus: order.status,
    paymentStatus: order.paymentStatus,
    amountRefundedKobo: String(order.amountRefunded || 0n),
    paidTotalKobo: String(service === "SHOP" ? order.totalPaid : order.quotedTotal),
    verifiedSpendKobo: String(service === "SHOP" ? order.actualPurchaseAmount : 0n),
    pickupVerifiedAt: order.pickupVerifiedAt,
    externalDeliveryId: mapping.externalDeliveryId,
    externalStatus: mapping.externalStatus,
    riderId: mapping.assignedRiderId,
    lastError: mapping.lastError,
    resolutionStatus: mapping.resolutionStatus,
    resolutionNotes: mapping.resolutionNotes,
    returnedAt: mapping.resolutionStatus === "returned" ? mapping.updatedAt : null,
    customer: order.customer ? { name: order.customer.fullName || [order.customer.firstname, order.customer.lastname].filter(Boolean).join(" "), email: order.customer.email, phone: order.customer.phone } : null,
    items: service === "SHOP" ? order.items.map((item) => ({ itemName: item.itemName, actualTotalKobo: item.actualTotal == null ? null : String(item.actualTotal) })) : [],
    canMarkReturned,
    canResolveFinancial,
  };
}

async function adminIdFrom(identity) {
  const where = idOrLegacyWhere(identity?.id || identity?._id);
  const admin = where ? await prisma.admin.findFirst({ where, select: { id: true } }) : null;
  if (!admin) throw Object.assign(new Error("Staff identity could not be matched to the Go service."), { statusCode: 401 });
  return admin.id;
}

export async function listGoDeliveryIssues(identity) {
  const rows = await prisma.goLogisticsDelivery.findMany({
    where: { externalStatus: { in: [9, 10] }, resolutionStatus: { in: allowedOpenResolutionStatuses } },
    include: {
      shoppingOrder: { include: { customer: { select: { fullName: true, firstname: true, lastname: true, email: true, phone: true } }, items: true } },
      parcelOrder: { include: { customer: { select: { fullName: true, firstname: true, lastname: true, email: true, phone: true } } } },
    },
    orderBy: [{ lastSyncedAt: "asc" }, { createdAt: "asc" }],
    take: 200,
  });
  return rows.map((row) => issueView(row, ["admin", "super-admin"].includes(identity?.role), ["finance-admin", "super-admin"].includes(identity?.role)));
}

async function creditWalletRefund(tx, { order, service, orderId, amount, reason, actorId }) {
  const idempotencyKey = `go_delivery_issue_refund:${service}:${orderId}`;
  const existing = await tx.walletTransaction.findUnique({ where: { idempotencyKey }, select: { id: true } });
  if (existing) throw Object.assign(new Error("A delivery-issue refund has already been recorded for this order."), { statusCode: 409 });
  if (amount <= 0n || amount > 2_147_483_647n) throw Object.assign(new Error("Refund amount is outside the wallet ledger limit."), { statusCode: 400 });
  const reference = `GO_ISSUE_REFUND_${service}_${orderId.replaceAll("-", "")}`;
  const wallet = await tx.wallet.upsert({ where: { ownerId_ownerModel: { ownerId: order.customerId, ownerModel: "User" } }, create: { ownerId: order.customerId, ownerModel: "User", balance: Number(amount), totalEarned: 0, totalWithdrawn: 0 }, update: { balance: { increment: Number(amount) } } });
  await tx.walletTransaction.create({ data: { walletId: wallet.id, type: "credit", amount: Number(amount), transactionType: "refund", reference, idempotencyKey, description: `MelaChow Go ${service} delivery issue refund for ${order.orderReference}.`, metadata: { source: "melachow_go_delivery_issue", service, orderId, orderReference: order.orderReference, amountKobo: String(amount), actorId } } });
  await tx.refund.create({ data: { userId: order.customerId, amount, reason, status: "completed", idempotencyKey, paymentReference: reference, refundChannel: "wallet", walletAmountKobo: amount, externalAmountKobo: 0n, reconciliationStatus: "reconciled", reconciledAt: new Date(), completedAt: new Date(), metadata: { source: "melachow_go_delivery_issue", service, orderId, orderReference: order.orderReference, actorId } } });
  await tx.transaction.create({ data: { userId: order.customerId, ...(service === "SHOP" ? { shoppingOrderId: orderId } : { parcelOrderId: orderId }), reference, amount, type: `melachow_go_${service.toLowerCase()}_delivery_issue_refund`, status: "success", provider: "wallet", metadata: { orderReference: order.orderReference, actorId } } });
  if (service === "SHOP") await tx.shoppingTransaction.create({ data: { shoppingOrderId: orderId, ...(order.assignedAgentId ? { agentId: order.assignedAgentId } : {}), transactionType: "delivery_issue_refund", amount, direction: "debit", reference, paymentMethod: "wallet", description: reason, createdBy: actorId } });
  return reference;
}

export async function resolveGoDeliveryIssue(identity, service, orderId, body = {}) {
  const normalizedService = String(service || "").toUpperCase();
  const action = String(body.action || "").toLowerCase();
  const reason = String(body.reason || "").trim();
  if (!["SHOP", "SEND"].includes(normalizedService)) throw Object.assign(new Error("Service must be SHOP or SEND."), { statusCode: 400 });
  if (!["returned", "refund", "no_refund"].includes(action)) throw Object.assign(new Error("Choose returned, refund, or no_refund."), { statusCode: 400 });
  if (reason.length < 5 || reason.length > 500) throw Object.assign(new Error("A resolution note between 5 and 500 characters is required."), { statusCode: 400 });
  resolveAdminRole(identity?.role, action);
  if (action === "returned" && normalizedService !== "SEND") throw Object.assign(new Error("Only a Send parcel can be marked returned."), { statusCode: 400 });
  const refundAmount = action === "refund" && /^\d+$/.test(String(body.refundAmountKobo || "")) ? BigInt(String(body.refundAmountKobo)) : action === "refund" ? -1n : 0n;
  if (action === "refund" && refundAmount <= 0n) throw Object.assign(new Error("Enter a positive refund amount in kobo."), { statusCode: 400 });
  const actorId = await adminIdFrom(identity);
  const id = String(orderId);

  return prisma.$transaction(async (tx) => {
    if (normalizedService === "SHOP") await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${id}::uuid FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM "parcel_orders" WHERE id = ${id}::uuid FOR UPDATE`;
    const mapping = await tx.goLogisticsDelivery.findFirst({
      where: normalizedService === "SHOP" ? { shoppingOrderId: id } : { parcelOrderId: id },
      include: { shoppingOrder: { include: { customer: { select: { fullName: true, firstname: true, lastname: true, email: true, phone: true } }, items: true, receipts: true } }, parcelOrder: { include: { customer: { select: { fullName: true, firstname: true, lastname: true, email: true, phone: true } } } } },
    });
    const order = normalizedService === "SHOP" ? mapping?.shoppingOrder : mapping?.parcelOrder;
    if (!mapping || !order || ![9, 10].includes(Number(mapping.externalStatus))) throw Object.assign(new Error("An unresolved Samka delivery issue was not found."), { statusCode: 404 });
    if (!allowedOpenResolutionStatuses.includes(mapping.resolutionStatus)) {
      const target = action === "returned" ? "returned" : action === "refund" ? "refunded" : "closed";
      if (mapping.resolutionStatus === target) return issueView(mapping, false, false);
      throw Object.assign(new Error("This delivery issue has already been resolved."), { statusCode: 409 });
    }
    const now = new Date();
    if (action === "returned") {
      if (!order.pickupVerifiedAt || !["return_pending", "failed_delivery"].includes(order.status)) throw Object.assign(new Error("Confirm a return only after Samka has collected the parcel and a delivery attempt has failed or been cancelled."), { statusCode: 409 });
      const updatedOrder = await tx.parcelOrder.update({ where: { id }, data: { status: "returned" } });
      const updatedMapping = await tx.goLogisticsDelivery.update({ where: { id: mapping.id }, data: { resolutionStatus: "returned", resolutionNotes: reason } });
      await tx.goAuditEvent.create({ data: { actorId, actorRole: identity.role, action: "go.delivery_issue.returned", entityType: "ParcelOrder", entityId: id, details: { externalDeliveryId: mapping.externalDeliveryId, previousStatus: order.status, reason } } });
      return issueView({ ...updatedMapping, parcelOrder: { ...updatedOrder, customer: order.customer } }, false, ["finance-admin", "super-admin"].includes(identity.role));
    }
    if (action === "no_refund") {
      const updatedOrder = normalizedService === "SHOP"
        ? await tx.shoppingOrder.update({ where: { id }, data: { status: "cancelled" } })
        : order.status === "returned"
          ? order
          : await tx.parcelOrder.update({ where: { id }, data: { status: "cancelled" } });
      const updatedMapping = await tx.goLogisticsDelivery.update({ where: { id: mapping.id }, data: { resolutionStatus: "closed", resolutionNotes: reason, resolvedAt: now, resolvedBy: actorId } });
      await tx.goAuditEvent.create({ data: { actorId, actorRole: identity.role, action: "go.delivery_issue.closed_no_refund", entityType: normalizedService === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: id, details: { externalDeliveryId: mapping.externalDeliveryId, orderStatus: updatedOrder.status, reason } } });
      return issueView({ ...updatedMapping, ...(normalizedService === "SHOP" ? { shoppingOrder: { ...updatedOrder, customer: order.customer, items: order.items } } : { parcelOrder: { ...updatedOrder, customer: order.customer } }) }, false, false);
    }

    const verifiedSpend = normalizedService === "SHOP" ? order.actualPurchaseAmount : 0n;
    if (normalizedService === "SHOP") {
      const receiptTotal = order.receipts.reduce((sum, receipt) => sum + receipt.purchaseAmount, 0n);
      const itemTotal = order.items.reduce((sum, item) => sum + (item.actualTotal || 0n), 0n);
      if (receiptTotal !== verifiedSpend || itemTotal > receiptTotal) throw Object.assign(new Error("Shop receipts and purchase records do not reconcile. Finance review is required."), { statusCode: 409 });
    }
    const paidTotal = normalizedService === "SHOP" ? order.totalPaid : order.quotedTotal;
    const alreadyRefunded = order.amountRefunded || 0n;
    const eligibleRefund = paidTotal - verifiedSpend - alreadyRefunded;
    if (eligibleRefund < 0n || refundAmount > eligibleRefund) throw Object.assign(new Error("Refund exceeds paid funds remaining after verified Shop spend and prior refunds."), { statusCode: 409 });
    const refundReference = await creditWalletRefund(tx, { order, service: normalizedService, orderId: id, amount: refundAmount, reason, actorId });
    const fullyRefunded = alreadyRefunded + refundAmount >= paidTotal;
    const updatedOrder = normalizedService === "SHOP"
      ? await tx.shoppingOrder.update({ where: { id }, data: { amountRefunded: { increment: refundAmount }, paymentStatus: fullyRefunded ? "refunded" : "partially_refunded", status: fullyRefunded ? "refunded" : order.status } })
      : await tx.parcelOrder.update({ where: { id }, data: { amountRefunded: { increment: refundAmount }, paymentStatus: fullyRefunded ? "refunded" : "partially_refunded", status: fullyRefunded ? "refunded" : order.status } });
    const updatedMapping = await tx.goLogisticsDelivery.update({ where: { id: mapping.id }, data: { resolutionStatus: "refunded", resolutionNotes: reason, resolvedAt: now, resolvedBy: actorId } });
    await tx.goAuditEvent.create({ data: { actorId, actorRole: identity.role, action: "go.delivery_issue.refunded", entityType: normalizedService === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: id, details: { externalDeliveryId: mapping.externalDeliveryId, refundReference, refundAmountKobo: String(refundAmount), verifiedSpendKobo: String(verifiedSpend), eligibleRefundKobo: String(eligibleRefund), fullyRefunded, reason } } });
    return issueView({ ...updatedMapping, ...(normalizedService === "SHOP" ? { shoppingOrder: { ...updatedOrder, customer: order.customer, items: order.items } } : { parcelOrder: { ...updatedOrder, customer: order.customer } }) }, false, false);
  }, { isolationLevel: "Serializable" });
}
