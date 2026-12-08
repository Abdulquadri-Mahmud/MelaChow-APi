import crypto from "crypto";
import prisma from "../../config/prisma.js";
import { idOrLegacyWhere } from "./identity.util.js";
import { releasePendingSourceCreditsForOrder } from "./fulfillmentSource.service.js";
import { sendNotification } from "../notification.service.js";

export function notifyCustomerGoOrderStatus({ customerId, orderId, orderReference, service = "SHOP", status }) {
  if (!customerId || !orderId || !status) return;
  const svc = String(service || "SHOP").toUpperCase();
  const isSend = svc === "SEND";
  const ref = orderReference || (isSend ? "MelaChow Go Send" : "MelaChow Go Shop");
  const url = `/go/orders/${orderId}?type=${isSend ? "send" : "shop"}`;

  let title = "";
  let body = "";
  switch (status) {
    case "assigned":
    case "shopping":
      title = `Shopping Started · ${ref}`;
      body = `Your MelaChow Go shopper has accepted your order and is picking your items now.`;
      break;
    case "shopping_complete":
      title = `Ready for Pickup · ${ref}`;
      body = `Your items for ${ref} are packed and ready! We are matching a rider for pickup.`;
      break;
    case "rider_assigned":
      title = `Rider Assigned · ${ref}`;
      body = isSend
        ? `A rider is on the way to pick up your package. Keep your pickup code ready!`
        : `A rider has been assigned and is heading to pick up your MelaChow Go order.`;
      break;
    case "picked_up":
      title = isSend ? `Package Picked Up · ${ref}` : `Order Picked Up · ${ref}`;
      body = isSend
        ? `Your package has been picked up and is heading to the recipient.`
        : `Your rider has picked up your order and is heading your way!`;
      break;
    case "in_transit":
      title = `Out for Delivery · ${ref}`;
      body = isSend
        ? `Your package is out for delivery! Share the delivery code with the recipient.`
        : `Your rider is on the way to your location! Keep your 6-digit delivery code ready.`;
      break;
    case "delivered":
      title = isSend ? `Package Delivered · ${ref}` : `Order Delivered · ${ref}`;
      body = isSend
        ? `Your package (${ref}) has been delivered safely!`
        : `Your MelaChow Go order (${ref}) has been delivered. Enjoy!`;
      break;
    case "failed_pickup":
    case "failed_delivery":
    case "return_pending":
    case "refund_pending":
      title = `Delivery Update · ${ref}`;
      body = `There is an update on your delivery (${ref}). Tap to view order details or contact support.`;
      break;
    default:
      return;
  }

  setImmediate(() => {
    sendNotification(
      customerId,
      "order_update",
      { title, body, url, orderId, service: svc, status },
      "user"
    ).catch((err) => {
      console.warn(`[GoNotify] Failed to send ${status} push for ${ref}:`, err?.message);
    });
  });
}

const digest = (sourceOrderId, codeType, code) => crypto.createHash("sha256").update(`${process.env.GO_VERIFICATION_PEPPER || process.env.SAMKA_LOGISTICS_CALLBACK_SIGNING_SECRET || ""}:${sourceOrderId}:${codeType}:${code}`).digest("hex");
const code = () => crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");

export async function issueGoVerificationCode({ sourceOrderId, service, codeType, actorId = null, actorRole = "system", assignedRiderId = null, expiresInMinutes = 30 }) {
  if (!process.env.GO_VERIFICATION_PEPPER && !process.env.SAMKA_LOGISTICS_CALLBACK_SIGNING_SECRET) throw Object.assign(new Error("Go verification code signing secret is not configured."), { statusCode: 503 });
  const id = String(sourceOrderId);
  const generated = code();
  const ttlMin = Math.min(1440, Math.max(5, Number(expiresInMinutes) || 30));
  const expiresAt = new Date(Date.now() + ttlMin * 60_000);
  await prisma.$transaction(async (tx) => {
    if (service === "SHOP") await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${id}::uuid FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM "parcel_orders" WHERE id = ${id}::uuid FOR UPDATE`;
    const model = service === "SHOP" ? tx.shoppingOrder : tx.parcelOrder;
    const order = await model.findUnique({ where: { id } });
    if (!order || order.paymentStatus !== "paid") throw Object.assign(new Error("A paid Go order is required to issue a verification code."), { statusCode: 409 });
    const revoked = await tx.goVerificationCode.updateMany({ where: { sourceOrderId: id, service, codeType, verifiedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    if (revoked.count) await tx.goAuditEvent.create({ data: { actorId, actorRole, action: `go.${codeType}_code.reissued`, entityType: service === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: id, details: { revokedCount: revoked.count } } });
    const row = await tx.goVerificationCode.create({ data: { sourceOrderId: id, service, codeType, codeHash: digest(id, codeType, generated), assignedRiderId, expiresAt, issuedBy: actorId } });
    await tx.goAuditEvent.create({ data: { actorId, actorRole, action: `go.${codeType}_code.issued`, entityType: service === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: id, details: { codeId: row.id, expiresAt: expiresAt.toISOString(), riderBound: Boolean(assignedRiderId) } } });
  });
  return { code: generated, expiresAt };
}

export async function verifyGoCode({ sourceOrderId, codeType, code, assignedRiderId = null, externalDeliveryId = null, validationOnly = false }) {
  const id = String(sourceOrderId || "");
  if (!/^\d{6}$/.test(String(code || ""))) throw Object.assign(new Error("A six-digit verification code is required."), { statusCode: 400 });
  const result = await prisma.$transaction(async (tx) => {
    const row = await tx.goVerificationCode.findFirst({ where: { sourceOrderId: id, codeType, verifiedAt: null, revokedAt: null }, orderBy: { issuedAt: "desc" } });
    const invalid = () => Object.assign(new Error("Verification code is invalid or expired."), { statusCode: 422 });
    if (!row) throw invalid();
    if (row.expiresAt <= new Date()) throw invalid();
    if (row.attempts >= row.maxAttempts) throw Object.assign(new Error("Verification attempt limit reached."), { statusCode: 429 });
    if (row.assignedRiderId && String(assignedRiderId || "") !== row.assignedRiderId) throw Object.assign(new Error("This code is bound to the assigned rider."), { statusCode: 403 });
    const providedHash = Buffer.from(digest(id, codeType, String(code)), "hex");
    const storedHash = Buffer.from(row.codeHash, "hex");
    if (providedHash.length !== storedHash.length || !crypto.timingSafeEqual(providedHash, storedHash)) {
      await tx.goVerificationCode.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
      await tx.goAuditEvent.create({ data: { actorRole: "system", action: `go.${codeType}_code.failed`, entityType: "GoVerificationCode", entityId: row.id, details: { attempts: row.attempts + 1 } } });
      return { failure: Object.assign(new Error("Verification code is invalid or expired."), { statusCode: 422 }) };
    }
    const service = row.service;
    const model = service === "SHOP" ? tx.shoppingOrder : tx.parcelOrder;
    const order = await model.findUnique({ where: { id } });
    if (!order || order.paymentStatus !== "paid") throw Object.assign(new Error("Order is not eligible for verification."), { statusCode: 409 });
    if (codeType === "pickup") {
      if (service === "SHOP" && !["shopping_complete", "rider_assigned"].includes(order.status)) throw Object.assign(new Error("Shopping must be complete and a rider assigned before pickup."), { statusCode: 409 });
      if (service === "SEND" && order.status !== "rider_assigned") throw Object.assign(new Error("A Send rider must be assigned before pickup."), { statusCode: 409 });
      if (!order.logisticsDeliveryId || (externalDeliveryId && String(order.logisticsDeliveryId) !== String(externalDeliveryId))) throw Object.assign(new Error("Logistics delivery does not match this order."), { statusCode: 409 });
    } else if (codeType === "delivery") {
      if (!order.pickupVerifiedAt) throw Object.assign(new Error("Pickup must be verified before delivery."), { statusCode: 409 });
      if (!order.logisticsDeliveryId || (externalDeliveryId && String(order.logisticsDeliveryId) !== String(externalDeliveryId))) throw Object.assign(new Error("Logistics delivery does not match this order."), { statusCode: 409 });
    } else throw Object.assign(new Error("Unknown verification code type."), { statusCode: 400 });
    if (validationOnly) {
      await tx.goVerificationCode.update({ where: { id: row.id }, data: { validationAt: new Date() } });
      await tx.goAuditEvent.create({ data: { actorRole: "system", action: `go.${codeType}_code.validated`, entityType: row.service === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: id, details: { codeId: row.id, deliveryId: externalDeliveryId || null } } });
      return { verified: true, service: row.service, order };
    }
    if (codeType === "pickup") {
      await model.update({ where: { id }, data: { pickupVerifiedAt: new Date(), status: "picked_up" } });
      if (service === "SHOP") {
        await releasePendingSourceCreditsForOrder(tx, id);
      }
    } else {
      await model.update({ where: { id }, data: { deliveryVerifiedAt: new Date(), status: "delivered" } });
    }
    await tx.goVerificationCode.update({ where: { id: row.id }, data: { verifiedAt: new Date(), attempts: { increment: 1 } } });
    await tx.goAuditEvent.create({ data: { actorRole: "system", action: `go.${codeType}_code.verified`, entityType: service === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: id, details: { codeId: row.id, riderId: assignedRiderId || null, deliveryId: externalDeliveryId || null } } });
    return { verified: true, service, order };
  }, { isolationLevel: "Serializable", maxWait: 10000, timeout: 20000 });
  if (result.failure) throw result.failure;
  if (!validationOnly && result.verified && result.order?.customerId) {
    notifyCustomerGoOrderStatus({
      customerId: result.order.customerId,
      orderId: result.order.id,
      orderReference: result.order.orderReference,
      service: result.service,
      status: codeType === "pickup" ? "picked_up" : "delivered",
    });
  }
  return result;
}

export async function applyGoLogisticsStatus({ sourceOrderId, externalDeliveryId, status }) {
  const delivery = await prisma.goLogisticsDelivery.findFirst({ where: { sourceOrderId: String(sourceOrderId || ""), externalDeliveryId: String(externalDeliveryId || "") } });
  if (!delivery) return null;
  const service = delivery.shoppingOrderId ? "SHOP" : "SEND";
  const orderId = delivery.shoppingOrderId || delivery.parcelOrderId;
  if (!orderId) throw Object.assign(new Error("Go logistics mapping has no source order."), { statusCode: 409 });
  const model = service === "SHOP" ? prisma.shoppingOrder : prisma.parcelOrder;
  if (status === 6) {
    let notified = null;
    const res = await prisma.$transaction(async (tx) => {
      const current = await (service === "SHOP" ? tx.shoppingOrder : tx.parcelOrder).findUnique({ where: { id: orderId } });
      if (current && ["picked_up", "in_transit", "delivered"].includes(current.status)) return current;
      const code = await tx.goVerificationCode.findFirst({ where: { sourceOrderId: orderId, codeType: "pickup", verifiedAt: null, revokedAt: null, validationAt: { not: null }, expiresAt: { gt: new Date() } }, orderBy: { issuedAt: "desc" } });
      if (!code) throw Object.assign(new Error("Pickup code must validate before Samka confirms collection."), { statusCode: 409 });
      const updated = await (service === "SHOP" ? tx.shoppingOrder : tx.parcelOrder).update({ where: { id: orderId }, data: { pickupVerifiedAt: new Date(), status: "picked_up" } });
      if (service === "SHOP") {
        await releasePendingSourceCreditsForOrder(tx, orderId);
      }
      await tx.goVerificationCode.update({ where: { id: code.id }, data: { verifiedAt: new Date() } });
      await tx.goAuditEvent.create({ data: { actorRole: "system", action: "go.pickup_code.verified", entityType: service === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: orderId, details: { codeId: code.id, externalDeliveryId } } });
      notified = updated;
      return updated;
    }, { isolationLevel: "Serializable", maxWait: 10000, timeout: 20000 });
    if (notified?.customerId) {
      notifyCustomerGoOrderStatus({ customerId: notified.customerId, orderId: notified.id, orderReference: notified.orderReference, service, status: "picked_up" });
    }
    return res;
  }
  if (status === 8) {
    let notified = null;
    const res = await prisma.$transaction(async (tx) => {
      const current = await (service === "SHOP" ? tx.shoppingOrder : tx.parcelOrder).findUnique({ where: { id: orderId } });
      if (current && current.status === "delivered") return current;
      const code = await tx.goVerificationCode.findFirst({ where: { sourceOrderId: orderId, codeType: "delivery", verifiedAt: null, revokedAt: null, validationAt: { not: null }, expiresAt: { gt: new Date() } }, orderBy: { issuedAt: "desc" } });
      if (!code) throw Object.assign(new Error("Delivery code must validate before Samka confirms delivery."), { statusCode: 409 });
      const updated = await (service === "SHOP" ? tx.shoppingOrder : tx.parcelOrder).update({ where: { id: orderId }, data: { deliveryVerifiedAt: new Date(), status: "delivered" } });
      await tx.goVerificationCode.update({ where: { id: code.id }, data: { verifiedAt: new Date() } });
      await tx.goAuditEvent.create({ data: { actorRole: "system", action: "go.delivery_code.verified", entityType: service === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: orderId, details: { codeId: code.id, externalDeliveryId } } });
      notified = updated;
      return updated;
    }, { isolationLevel: "Serializable" });
    if (notified?.customerId) {
      notifyCustomerGoOrderStatus({ customerId: notified.customerId, orderId: notified.id, orderReference: notified.orderReference, service, status: "delivered" });
    }
    return res;
  }
  if (status === 9 || status === 10) {
    let notified = null;
    const res = await prisma.$transaction(async (tx) => {
      if (service === "SHOP") await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${orderId}::uuid FOR UPDATE`;
      else await tx.$queryRaw`SELECT id FROM "parcel_orders" WHERE id = ${orderId}::uuid FOR UPDATE`;
      const current = await (service === "SHOP" ? tx.shoppingOrder : tx.parcelOrder).findUnique({ where: { id: orderId } });
      if (!current) throw Object.assign(new Error("Go order for failed delivery was not found."), { statusCode: 404 });
      if (["delivered", "returned", "refunded"].includes(current.status)) return current;
      const nextStatus = service === "SHOP"
        ? "refund_pending"
        : current.pickupVerifiedAt
          ? status === 9 ? "return_pending" : "failed_delivery"
          : "failed_pickup";
      if (current.status === nextStatus) return current;
      const updated = await (service === "SHOP" ? tx.shoppingOrder : tx.parcelOrder).update({ where: { id: orderId }, data: { status: nextStatus } });
      await tx.goAuditEvent.create({ data: { actorRole: "system", action: "go.delivery.issue.opened", entityType: service === "SHOP" ? "ShoppingOrder" : "ParcelOrder", entityId: orderId, details: { service, externalDeliveryId, externalStatus: status, previousStatus: current.status, status: nextStatus } } });
      notified = updated;
      return updated;
    }, { isolationLevel: "Serializable" });
    if (notified?.customerId) {
      notifyCustomerGoOrderStatus({ customerId: notified.customerId, orderId: notified.id, orderReference: notified.orderReference, service, status: notified.status });
    }
    return res;
  }
  const next = status === 7 ? "in_transit" : [3, 4, 5].includes(status) ? "rider_assigned" : null;
  if (!next) return null;
  const current = await model.findUnique({ where: { id: orderId }, select: { status: true } });
  if (!current) return null;
  const blocked = next === "rider_assigned"
    ? ["rider_assigned", "picked_up", "in_transit", "delivered", "cancelled", "returned", "refunded"]
    : ["in_transit", "delivered", "cancelled", "returned", "refunded"];
  if (blocked.includes(current.status)) return current;
  const updated = await model.update({ where: { id: orderId }, data: { status: next } });
  if (updated?.customerId) {
    notifyCustomerGoOrderStatus({
      customerId: updated.customerId,
      orderId: updated.id,
      orderReference: updated.orderReference,
      service,
      status: next,
    });
  }
  return updated;
}

export async function getCustomerGoVerificationCode(customerId, sourceOrderId, service) {
  const model = service === "SHOP" ? prisma.shoppingOrder : prisma.parcelOrder;
  const whereCustomer = idOrLegacyWhere(customerId);
  const customer = whereCustomer ? await prisma.user.findFirst({ where: whereCustomer, select: { id: true } }) : null;
  const order = customer ? await model.findFirst({ where: { id: String(sourceOrderId), customerId: customer.id, paymentStatus: "paid" }, include: { logistics: true } }) : null;
  if (!order) throw Object.assign(new Error("Paid Go order was not found."), { statusCode: 404 });
  if (["delivered", "cancelled", "returned", "refunded"].includes(order.status)) {
    throw Object.assign(new Error("This order is already completed or closed."), { statusCode: 409 });
  }
  const addrField = service === "SHOP" ? "deliveryAddress" : "destinationAddress";
  const addrObj = order[addrField] && typeof order[addrField] === "object" ? order[addrField] : {};
  const existingSavedCode = String(addrObj.deliveryConfirmationCode || "");
  const existingExpiresAt = addrObj.deliveryConfirmationCodeExpiresAt ? new Date(addrObj.deliveryConfirmationCodeExpiresAt) : null;
  if (/^\d{6}$/.test(existingSavedCode) && existingExpiresAt && existingExpiresAt > new Date()) {
    const activeRow = await prisma.goVerificationCode.findFirst({
      where: { sourceOrderId: order.id, service, codeType: "delivery", verifiedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true, expiresAt: true },
    });
    if (activeRow) {
      return { code: existingSavedCode, expiresAt: activeRow.expiresAt };
    }
  }
  const issued = await issueGoVerificationCode({
    sourceOrderId: order.id,
    service,
    codeType: "delivery",
    actorId: order.customerId,
    actorRole: "customer",
    assignedRiderId: null,
    expiresInMinutes: 1440,
  });
  await model.update({
    where: { id: order.id },
    data: {
      [addrField]: {
        ...addrObj,
        deliveryConfirmationCode: issued.code,
        deliveryConfirmationCodeExpiresAt: issued.expiresAt.toISOString(),
      },
    },
  }).catch(() => null);
  return issued;
}

export async function getCustomerSendPickupCode(customerId, sourceOrderId) {
  const whereCustomer = idOrLegacyWhere(customerId);
  const customer = whereCustomer ? await prisma.user.findFirst({ where: whereCustomer, select: { id: true } }) : null;
  const order = customer ? await prisma.parcelOrder.findFirst({ where: { id: String(sourceOrderId), customerId: customer.id, paymentStatus: "paid" }, include: { logistics: true } }) : null;
  if (!order) throw Object.assign(new Error("Paid Send order was not found."), { statusCode: 404 });
  if (order.pickupVerifiedAt || ["picked_up", "in_transit", "delivered", "cancelled", "returned", "refunded"].includes(order.status)) {
    throw Object.assign(new Error("This parcel has already been collected or closed."), { statusCode: 409 });
  }
  if (!order.logistics?.externalDeliveryId || ![3, 4, 5].includes(Number(order.logistics.externalStatus))) {
    throw Object.assign(new Error("A pickup code is available after a rider has been assigned."), { statusCode: 409 });
  }
  if (!order.logistics.assignedRiderId) throw Object.assign(new Error("Samka has not provided the assigned rider identity yet."), { statusCode: 409 });
  return issueGoVerificationCode({ sourceOrderId: order.id, service: "SEND", codeType: "pickup", actorId: order.customerId, actorRole: "customer", assignedRiderId: order.logistics.assignedRiderId });
}
