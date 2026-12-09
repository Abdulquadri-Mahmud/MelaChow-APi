import crypto from "crypto";
import prisma from "../../config/prisma.js";
import { syncShoppingBranchPoint } from "../postgres/geography.js";
import { toGoJson } from "./shopping.service.js";
import { sendNotification } from "../notification.service.js";
import { issueGoVerificationCode, notifyCustomerGoOrderStatus } from "./verification.service.js";
import { pushGoSamkaPickupCode, queueGoSamkaDelivery } from "./samkaGoDelivery.service.js";
import { idOrLegacyWhere } from "./identity.util.js";
import { ensureGoFulfillmentSchema } from "./goSchemaEnsure.js";
import { syncPendingSourceCreditsForOrder } from "./fulfillmentSource.service.js";

const activeOrderStatuses = ["confirmed", "assigned", "shopping", "awaiting_customer_approval", "shopping_complete", "rider_assigned", "picked_up", "in_transit"];
const allShoppingOrderStatuses = new Set(["pending_payment", ...activeOrderStatuses, "delivered", "cancelled", "failed", "refund_pending", "refunded", "manual_review"]);
const allParcelOrderStatuses = new Set(["pending_payment", "confirmed", "rider_assigned", "picked_up", "in_transit", "delivered", "failed_pickup", "failed_delivery", "return_pending", "returned", "cancelled", "refunded"]);

async function resolveAdminId(identity) {
  const where = idOrLegacyWhere(identity?.id || identity?._id);
  const admin = where ? await prisma.admin.findFirst({ where, select: { id: true, role: true } }) : null;
  if (!admin) throw Object.assign(new Error("Staff identity could not be matched to the Go service."), { statusCode: 401 });
  return admin;
}

async function agentProfileFor(identity) {
  const admin = await resolveAdminId(identity);
  const profile = await prisma.agentProfile.findUnique({
    where: { adminId: admin.id },
    include: { branch: { select: { id: true, name: true, coverage: true, capacity: true } } },
  });
  if (!profile || profile.accountStatus !== "active") throw Object.assign(new Error("An active MelaChow Go Agent profile is required."), { statusCode: 403 });
  return { admin, profile };
}

export function getBranchDispatchConfig(branch) {
  const cov = branch?.coverage && typeof branch.coverage === "object" ? branch.coverage : {};
  const dispatchMode = cov.dispatchMode === "manual" ? "manual" : "broadcast";
  const maxActiveOrdersPerAgent = Math.min(
    500,
    Math.max(1, Number(cov.maxActiveOrdersPerAgent) || 50)
  );
  const maxBatchClaim = Math.min(
    maxActiveOrdersPerAgent,
    Math.max(1, Number(cov.maxBatchClaim) || 15)
  );
  return { dispatchMode, maxActiveOrdersPerAgent, maxBatchClaim };
}

async function assertCanProcessOrder(req, order) {
  const admin = await resolveAdminId(req.admin);
  if (req.admin.role === "super-admin") return { admin, profile: await prisma.agentProfile.findUnique({ where: { adminId: admin.id } }) };
  const assignedProfile = order.assignedAgentId
    ? await prisma.agentProfile.findUnique({ where: { adminId: order.assignedAgentId } })
    : null;
  if (String(order.assignedAgentId || "") === String(admin.id)) {
    const ownProfile = await prisma.agentProfile.findUnique({ where: { adminId: admin.id } });
    return { admin, profile: ownProfile };
  }
  if (req.admin.role === "admin" && assignedProfile?.branchId && assignedProfile.branchId === order.branchId) return { admin, profile: await prisma.agentProfile.findUnique({ where: { adminId: admin.id } }) };
  throw Object.assign(new Error("This shopping order is assigned to another Agent."), { statusCode: 403 });
}

export async function getAgentIdentity(identity) {
  const { admin, profile } = await agentProfileFor(identity);
  const dispatchConfig = getBranchDispatchConfig(profile.branch);
  const [orders, floats, poolCount] = await Promise.all([
    prisma.shoppingOrder.findMany({ where: { assignedAgentId: admin.id }, select: { status: true } }),
    prisma.shoppingFloat.findMany({ where: { agentProfileId: profile.id, status: "allocated" }, select: { amountAllocated: true } }),
    dispatchConfig.dispatchMode === "broadcast" && profile.branchId
      ? prisma.shoppingOrder.count({
          where: {
            branchId: profile.branchId,
            paymentStatus: "paid",
            status: "confirmed",
            assignedAgentId: null,
          },
        })
      : Promise.resolve(0),
  ]);
  const counts = { assigned: 0, shopping: 0, awaiting_customer_approval: 0, ready_for_pickup: 0, delivered: 0, total: orders.length, activeCount: 0, poolAvailable: poolCount };
  for (const row of orders) {
    if (activeOrderStatuses.includes(row.status)) counts.activeCount++;
    if (row.status === "assigned") counts.assigned++;
    else if (row.status === "shopping") counts.shopping++;
    else if (row.status === "awaiting_customer_approval") counts.awaiting_customer_approval++;
    else if (["shopping_complete", "rider_assigned"].includes(row.status)) counts.ready_for_pickup++;
    else if (row.status === "delivered") counts.delivered++;
  }
  const activeFloatKobo = floats.reduce((sum, f) => sum + (f.amountAllocated || 0n), 0n);
  return {
    agent: {
      id: profile.id,
      _id: admin.id,
      adminId: admin.id,
      name: identity.name || identity.fullName || "Agent",
      email: identity.email,
      phone: profile.phone || null,
      role: identity.role || "agent",
      profileImage: profile.profileImage,
      branch: profile.branch,
      dispatchConfig,
      accountStatus: profile.accountStatus,
      stats: { ...counts, activeFloatCount: floats.length, activeFloatKobo: String(activeFloatKobo) },
    },
  };
}

export async function listAgentOrders(identity, filters = {}) {
  await ensureGoFulfillmentSchema();
  const { admin, profile } = await agentProfileFor(identity);
  const statusFilter = String(filters.status || "").trim();
  const dispatchConfig = getBranchDispatchConfig(profile.branch);

  if (statusFilter === "pool") {
    if (dispatchConfig.dispatchMode === "manual" || !profile.branchId) {
      return [];
    }
    return prisma.shoppingOrder.findMany({
      where: {
        branchId: profile.branchId,
        paymentStatus: "paid",
        status: "confirmed",
        assignedAgentId: null,
      },
      include: {
        customer: { select: { id: true, fullName: true, firstname: true, lastname: true, email: true, phone: true } },
        items: true,
        branch: { select: { id: true, name: true, address: true } },
        pickupSource: { select: { id: true, name: true, sourceType: true, contactName: true, phone: true, whatsappPhone: true, address: true, latitude: true, longitude: true } },
      },
      orderBy: { createdAt: "asc" },
      take: 100,
    });
  }

  const statusClause = statusFilter === "all"
    ? {}
    : statusFilter && allShoppingOrderStatuses.has(statusFilter)
      ? { status: statusFilter }
      : { status: { in: activeOrderStatuses } };
  const rows = await prisma.shoppingOrder.findMany({
    where: { assignedAgentId: admin.id, ...statusClause },
    include: {
      customer: { select: { id: true, fullName: true, firstname: true, lastname: true, email: true, phone: true } },
      items: true,
      branch: { select: { id: true, name: true, address: true } },
      pickupSource: { select: { id: true, name: true, sourceType: true, contactName: true, phone: true, whatsappPhone: true, address: true, latitude: true, longitude: true } },
      approvals: { orderBy: { requestedAt: "desc" } },
      receipts: { orderBy: { uploadedAt: "asc" }, select: { id: true, purchaseAmount: true, receiptReference: true, uploadedAt: true } },
      floats: { orderBy: { allocatedAt: "desc" }, select: { id: true, amountAllocated: true, amountSpent: true, status: true, reference: true, allocatedAt: true, reconciledAt: true } },
      logistics: { select: { externalDeliveryId: true, externalStatus: true, assignedRiderId: true, dispatchStatus: true, dispatchCostKobo: true, riderEarningKobo: true, riderCommissionKobo: true, fleetCommissionKobo: true, costConfirmedAt: true } },
      assignments: { where: { agent: { adminId: admin.id } }, orderBy: { assignedAt: "desc" }, take: 1 },
    },
    orderBy: { updatedAt: "desc" },
    take: 100,
  });
  return rows;
}

export async function batchClaimBranchOrders(identity, orderIds = []) {
  const { admin, profile } = await agentProfileFor(identity);
  const dispatchConfig = getBranchDispatchConfig(profile.branch);
  if (dispatchConfig.dispatchMode === "manual") {
    throw Object.assign(
      new Error("This branch uses manual admin assignment. Contact Operations to assign orders."),
      { statusCode: 403 }
    );
  }
  const uniqueIds = [...new Set((Array.isArray(orderIds) ? orderIds : []).map((id) => String(id || "").trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw Object.assign(new Error("Select at least one order to claim."), { statusCode: 400 });
  }
  if (uniqueIds.length > dispatchConfig.maxBatchClaim) {
    throw Object.assign(
      new Error(`You can claim up to ${dispatchConfig.maxBatchClaim} orders in a single batch.`),
      { statusCode: 400 }
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    const currentActiveCount = await tx.shoppingOrder.count({
      where: { assignedAgentId: admin.id, status: { in: activeOrderStatuses } },
    });
    const remainingSlots = Math.max(0, dispatchConfig.maxActiveOrdersPerAgent - currentActiveCount);
    if (remainingSlots <= 0) {
      throw Object.assign(
        new Error(`You have reached your active order limit (${dispatchConfig.maxActiveOrdersPerAgent} active orders). Complete some orders first.`),
        { statusCode: 409 }
      );
    }

    const claimed = [];
    const skipped = [];
    for (const orderId of uniqueIds) {
      if (claimed.length >= remainingSlots) {
        skipped.push({ orderId, reason: "Active agent order limit reached" });
        continue;
      }
      await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${orderId}::uuid FOR UPDATE`;
      const order = await tx.shoppingOrder.findUnique({ where: { id: orderId } });
      if (!order) {
        skipped.push({ orderId, reason: "Order not found" });
        continue;
      }
      if (profile.branchId && order.branchId && order.branchId !== profile.branchId && identity.role !== "super-admin") {
        skipped.push({ orderId, orderReference: order.orderReference, reason: "Belongs to another branch" });
        continue;
      }
      if (order.paymentStatus !== "paid" || order.status !== "confirmed" || order.assignedAgentId) {
        skipped.push({ orderId, orderReference: order.orderReference, reason: "Already claimed or no longer available" });
        continue;
      }

      const now = new Date();
      const assignment = await tx.shoppingAssignment.create({
        data: {
          shoppingOrderId: order.id,
          agentId: profile.id,
          assignedBy: admin.id,
          assignmentStatus: "accepted",
          assignedAt: now,
          acceptedAt: now,
        },
      });
      const updated = await tx.shoppingOrder.update({
        where: { id: order.id },
        data: { assignedAgentId: admin.id, status: "shopping" },
      });
      await tx.goAuditEvent.create({
        data: {
          actorId: admin.id,
          actorRole: identity.role || "agent",
          action: "shopping.assignment.batch_claimed",
          entityType: "ShoppingOrder",
          entityId: order.id,
          details: { assignmentId: assignment.id, batchSize: uniqueIds.length },
        },
      });
      claimed.push(updated);
    }

    if (claimed.length === 0) {
      throw Object.assign(
        new Error(skipped[0]?.reason || "None of the selected orders were available to claim."),
        { statusCode: 409 }
      );
    }
    return { claimed, skipped, maxActiveOrdersPerAgent: dispatchConfig.maxActiveOrdersPerAgent };
  });

  for (const order of result.claimed || []) {
    if (order?.customerId) {
      notifyCustomerGoOrderStatus({
        customerId: order.customerId,
        orderId: order.id,
        orderReference: order.orderReference,
        service: "SHOP",
        status: "shopping",
      });
    }
  }
  return result;
}

export async function acceptAgentAssignment(identity, orderId) {
  const { admin, profile } = await agentProfileFor(identity);
  const updated = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${String(orderId)}::uuid FOR UPDATE`;
    const order = await tx.shoppingOrder.findUnique({ where: { id: String(orderId) }, include: { assignments: { where: { agentId: profile.id }, orderBy: { assignedAt: "desc" }, take: 1 } } });
    if (!order || order.assignedAgentId !== admin.id || order.paymentStatus !== "paid" || order.status !== "assigned") throw Object.assign(new Error("No paid assignment for this Agent was found."), { statusCode: 404 });
    const assignment = order.assignments[0];
    if (!assignment || !["assigned", "accepted"].includes(assignment.assignmentStatus)) throw Object.assign(new Error("This assignment is no longer active."), { statusCode: 409 });
    if (assignment.assignmentStatus === "assigned") await tx.shoppingAssignment.update({ where: { id: assignment.id }, data: { assignmentStatus: "accepted", acceptedAt: new Date() } });
    const updatedOrder = await tx.shoppingOrder.update({ where: { id: order.id }, data: { status: "shopping" } });
    await tx.goAuditEvent.create({ data: { actorId: admin.id, actorRole: identity.role || "agent", action: "shopping.assignment.accepted", entityType: "ShoppingOrder", entityId: order.id, details: { assignmentId: assignment.id } } });
    return updatedOrder;
  });
  if (updated?.customerId) {
    notifyCustomerGoOrderStatus({
      customerId: updated.customerId,
      orderId: updated.id,
      orderReference: updated.orderReference,
      service: "SHOP",
      status: "shopping",
    });
  }
  return updated;
}

export async function issueAgentPickupCode(identity, orderId) {
  await ensureGoFulfillmentSchema();
  const admin = await resolveAdminId(identity);
  const role = String(identity?.role || "");
  if (!["agent", "admin", "super-admin"].includes(role)) throw Object.assign(new Error("Only the assigned Agent or Operations staff can view the pickup code."), { statusCode: 403 });
  const order = await prisma.shoppingOrder.findUnique({ where: { id: String(orderId) }, include: { logistics: true, floats: { where: { status: "reconciled" } }, receipts: true, pickupSource: true } });
  if (!order || order.paymentStatus !== "paid") throw Object.assign(new Error("Paid shopping order was not found."), { statusCode: 404 });
  if (role === "agent" && order.assignedAgentId !== admin.id) throw Object.assign(new Error("This order is not assigned to this Agent."), { statusCode: 403 });
  const isSourceFulfilled = Boolean(order.pickupSourceId) || ["ops_marketer", "warehouse", "stationed_agent"].includes(order.fulfillmentMode);
  if (!isSourceFulfilled) {
    if (order.status !== "rider_assigned" || !order.logistics?.externalDeliveryId || Number(order.logistics.externalStatus) < 3) throw Object.assign(new Error("Pickup code is available after shopping is complete and a rider is assigned."), { statusCode: 409 });
    if (!order.logistics.assignedRiderId) throw Object.assign(new Error("Samka has not provided the assigned rider identity yet."), { statusCode: 409 });
    if (!order.receipts.length || !order.floats.length || order.floats.some((float) => float.status !== "reconciled")) throw Object.assign(new Error("Receipt and financial reconciliation must be complete before viewing the pickup code."), { statusCode: 409 });
    return issueGoVerificationCode({ sourceOrderId: order.id, service: "SHOP", codeType: "pickup", actorId: admin.id, actorRole: role, assignedRiderId: order.logistics.assignedRiderId });
  }
  return issueGoVerificationCode({
    sourceOrderId: order.id,
    service: "SHOP",
    codeType: "pickup",
    actorId: admin.id,
    actorRole: role,
    assignedRiderId: order.logistics?.assignedRiderId || null,
    expiresInMinutes: 240,
  });
}

export async function issueMarketerPickupCode(identity, orderId, { forceReissue = false } = {}) {
  await ensureGoFulfillmentSchema();
  const admin = await resolveAdminId(identity);
  const role = String(identity?.role || "");
  if (!["agent", "admin", "super-admin"].includes(role)) {
    throw Object.assign(new Error("Only Operations staff or Agents can issue a marketer pickup code."), { statusCode: 403 });
  }
  const order = await prisma.shoppingOrder.findUnique({ where: { id: String(orderId) }, include: { logistics: true } });
  if (!order || order.paymentStatus !== "paid") throw Object.assign(new Error("Paid shopping order was not found."), { statusCode: 404 });
  if (["cancelled", "refunded", "delivered"].includes(order.status)) {
    throw Object.assign(new Error("Cannot issue a pickup code for a closed order."), { statusCode: 409 });
  }
  const existingAddr = order.deliveryAddress && typeof order.deliveryAddress === "object" ? order.deliveryAddress : {};
  if (existingAddr.marketerDispatchedAt && !forceReissue) {
    const activeCode = await prisma.goVerificationCode.findFirst({
      where: { sourceOrderId: order.id, service: "SHOP", codeType: "pickup", verifiedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    if (activeCode) {
      throw Object.assign(
        new Error("This order already has an active pickup code sent to the marketer. Use 'Reissue Code' in Breakdown only if the code expired or was lost."),
        { statusCode: 409, code: "ALREADY_SENT_TO_MARKETER" }
      );
    }
  }
  const issued = await issueGoVerificationCode({
    sourceOrderId: order.id,
    service: "SHOP",
    codeType: "pickup",
    actorId: admin.id,
    actorRole: role,
    assignedRiderId: order.logistics?.assignedRiderId || null,
    expiresInMinutes: 240,
  });
  await prisma.shoppingOrder.update({
    where: { id: order.id },
    data: {
      deliveryAddress: {
        ...existingAddr,
        marketerDispatchedAt: new Date().toISOString(),
        marketerDispatchedBy: admin.id,
      },
    },
  });
  return { ...issued, marketerDispatchedAt: new Date().toISOString() };
}

export async function sendPickupCodeToAssignedRider(identity, orderId) {
  await ensureGoFulfillmentSchema();
  const admin = await resolveAdminId(identity);
  const role = String(identity?.role || "");
  if (!["agent", "admin", "super-admin"].includes(role)) {
    throw Object.assign(new Error("Only Operations staff or Agents can send pickup codes."), { statusCode: 403 });
  }
  const order = await prisma.shoppingOrder.findUnique({ where: { id: String(orderId) }, include: { logistics: true, pickupSource: true, branch: true } });
  if (!order || order.paymentStatus !== "paid") throw Object.assign(new Error("Paid shopping order was not found."), { statusCode: 404 });
  const assignedRiderId = order.logistics?.assignedRiderId || null;
  if (!assignedRiderId) {
    throw Object.assign(new Error("No rider has been assigned to this order yet."), { statusCode: 409 });
  }
  const issued = await issueGoVerificationCode({
    sourceOrderId: order.id,
    service: "SHOP",
    codeType: "pickup",
    actorId: admin.id,
    actorRole: role,
    assignedRiderId,
    expiresInMinutes: 60,
  });
  const pickupName = order.pickupPointMode !== "branch" && order.pickupSource?.name ? order.pickupSource.name : (order.branch?.name || "MelaChow Go");
  let samkaPushResult = null;
  if (order.logistics?.externalDeliveryId) {
    samkaPushResult = await pushGoSamkaPickupCode({
      externalDeliveryId: order.logistics.externalDeliveryId,
      pickupCode: issued.code,
      orderReference: order.orderReference,
      pickupName,
      expiresAt: issued.expiresAt,
    }).catch((err) => {
      console.warn("[GoOperations] Samka pickup code push failed:", err?.message);
      return null;
    });
  }
  await prisma.goAuditEvent.create({
    data: {
      actorId: admin.id,
      actorRole: role,
      action: "go.pickup_code.sent_to_rider",
      entityType: "ShoppingOrder",
      entityId: order.id,
      details: { assignedRiderId, pickupName, deliveredDevices: samkaPushResult?.delivered ?? 0, expiresAt: issued.expiresAt.toISOString() },
    },
  }).catch(() => null);
  return { ...issued, assignedRiderId, sent: true, deliveredDevices: samkaPushResult?.delivered ?? 0 };
}

export async function updateOrderPickupConfig(identity, orderId, body = {}) {
  await ensureGoFulfillmentSchema();
  const admin = await resolveAdminId(identity);
  const order = await prisma.shoppingOrder.findUnique({ where: { id: String(orderId) } });
  if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
  if (["picked_up", "in_transit", "delivered", "cancelled", "refunded"].includes(order.status)) {
    throw Object.assign(new Error("Pickup settings cannot be changed after pickup or cancellation."), { statusCode: 409 });
  }
  const data = {};
  if (body.pickupPointMode && ["source", "branch"].includes(String(body.pickupPointMode))) {
    data.pickupPointMode = String(body.pickupPointMode);
  }
  if (body.fulfillmentMode && ["ops_marketer", "stationed_agent", "mobile_agent", "warehouse"].includes(String(body.fulfillmentMode))) {
    data.fulfillmentMode = String(body.fulfillmentMode);
  }
  if (Object.prototype.hasOwnProperty.call(body, "pickupSourceId")) {
    if (!body.pickupSourceId) {
      data.pickupSourceId = null;
    } else {
      const src = await prisma.goFulfillmentSource.findUnique({ where: { id: String(body.pickupSourceId) } });
      if (!src) throw Object.assign(new Error("Selected marketer or warehouse was not found."), { statusCode: 404 });
      data.pickupSourceId = src.id;
    }
  }
  const updated = await prisma.shoppingOrder.update({
    where: { id: order.id },
    data,
    include: {
      pickupSource: { select: { id: true, name: true, sourceType: true, contactName: true, phone: true, whatsappPhone: true, address: true, latitude: true, longitude: true } },
      branch: { select: { id: true, name: true, address: true } },
    },
  });
  await prisma.goAuditEvent.create({
    data: { actorId: admin.id, actorRole: String(identity?.role || "admin"), action: "shopping.order.pickup_config_updated", entityType: "ShoppingOrder", entityId: order.id, details: data },
  }).catch(() => null);
  return updated;
}

export async function updateShoppingItem(identity, orderId, itemId, body) {
  const admin = await resolveAdminId(identity);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${String(orderId)}::uuid FOR UPDATE`;
    const order = await tx.shoppingOrder.findUnique({ where: { id: String(orderId) }, include: { items: true } });
    if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
    const item = order.items.find((row) => row.id === String(itemId));
    if (!item) throw Object.assign(new Error("Shopping item not found."), { statusCode: 404 });
    if (item.productSnapshot && typeof item.productSnapshot === "object" && item.productSnapshot.customerRejected === true) {
      throw Object.assign(new Error("This item was rejected by the customer and must not be purchased."), { statusCode: 409 });
    }
    await assertCanProcessOrder({ admin: { ...identity, role: identity.role } }, order);
    if (order.paymentStatus !== "paid" || !["shopping", "assigned", "awaiting_customer_approval"].includes(order.status)) throw Object.assign(new Error("This order is not available for shopping updates."), { statusCode: 409 });
    const availabilityStatus = body.availabilityStatus || item.availabilityStatus;
    if (!new Set(["available", "limited", "unavailable"]).has(availabilityStatus)) throw Object.assign(new Error("Availability status is invalid."), { statusCode: 400 });
    const actualUnitPrice = body.actualUnitPriceKobo == null ? item.actualUnitPrice ?? item.estimatedUnitPrice : BigInt(String(body.actualUnitPriceKobo));
    const purchasedQuantity = body.purchasedQuantity == null ? item.purchasedQuantity ?? item.requestedQuantity : Number(body.purchasedQuantity);
    if (actualUnitPrice == null || actualUnitPrice < 0n || !Number.isFinite(purchasedQuantity) || purchasedQuantity < 0 || purchasedQuantity > 1000) throw Object.assign(new Error("Actual unit price and purchased quantity are invalid."), { statusCode: 400 });
    const itemName = String(body.itemName || item.itemName).trim();
    if (!itemName || itemName.length > 160) throw Object.assign(new Error("Item name is invalid."), { statusCode: 400 });
    const actualTotal = availabilityStatus === "unavailable" || purchasedQuantity === 0 ? 0n : actualUnitPrice * BigInt(Math.floor(purchasedQuantity * 1000)) / 1000n;
    const currentPrice = item.actualUnitPrice ?? item.estimatedUnitPrice;
    const currentQuantity = Number(item.purchasedQuantity ?? item.requestedQuantity);
    const currentProposal = { itemName: item.itemName, availabilityStatus: item.availabilityStatus, actualUnitPriceKobo: currentPrice == null ? null : String(currentPrice), purchasedQuantity: currentQuantity, actualTotalKobo: item.actualTotal == null ? null : String(item.actualTotal) };
    const proposed = { itemName, availabilityStatus, actualUnitPriceKobo: String(actualUnitPrice), purchasedQuantity, actualTotalKobo: String(actualTotal) };
    const existingTotal = order.items.reduce((sum, row) => sum + (row.id === item.id ? actualTotal : row.actualTotal || 0n), 0n);
    const hasChange = currentPrice !== actualUnitPrice || currentQuantity !== purchasedQuantity || item.availabilityStatus !== availabilityStatus || item.itemName !== itemName;
    if (hasChange) {
      const needsApproval = availabilityStatus === "unavailable" || currentPrice !== actualUnitPrice || currentQuantity !== purchasedQuantity || item.itemName !== itemName;
      if (needsApproval) {
        const existing = await tx.shoppingApproval.findFirst({ where: { shoppingOrderId: order.id, shoppingOrderItemId: item.id, customerDecision: "pending" } });
        if (existing) throw Object.assign(new Error("This item already has an approval request awaiting the customer."), { statusCode: 409 });
        const customerId = order.customerId;
        const approval = await tx.shoppingApproval.create({ data: { shoppingOrderId: order.id, shoppingOrderItemId: item.id, approvalType: availabilityStatus === "unavailable" ? "unavailable_item" : itemName !== item.itemName ? "substitution" : Number(item.purchasedQuantity ?? item.requestedQuantity) !== purchasedQuantity ? "quantity_change" : "price_change", previousValue: currentProposal, proposedValue: proposed, customerId, expiryAt: new Date(Date.now() + 30 * 60_000) } });
        await tx.shoppingOrder.update({ where: { id: order.id }, data: { status: "awaiting_customer_approval" } });
        await tx.goAuditEvent.create({ data: { actorId: admin.id, actorRole: identity.role, action: "shopping.approval.requested", entityType: "ShoppingApproval", entityId: approval.id, details: { shoppingOrderId: order.id, itemId: item.id, proposedTotalKobo: String(existingTotal) } } });
        setImmediate(() => {
          const itemNotice = `Your personal shopper proposed an update for ${itemName} on order ${order.orderReference}. Tap to review and approve.`;
          sendNotification(
            customerId,
            "order_update",
            {
              title: `Action Needed: Item Update · ${order.orderReference}`,
              message: itemNotice,
              body: itemNotice,
              url: `/go/orders/${order.id}?type=shop`,
              orderId: order.id,
            },
            "user"
          ).catch(() => null);
        });
        return { approvalRequired: true, approval };
      }
    }
    const updatedItem = await tx.shoppingOrderItem.update({ where: { id: item.id }, data: { actualUnitPrice, purchasedQuantity, actualTotal, itemName, availabilityStatus } });
    await tx.goAuditEvent.create({ data: { actorId: admin.id, actorRole: identity.role, action: "shopping.item.updated", entityType: "ShoppingOrderItem", entityId: item.id, details: { shoppingOrderId: order.id, actualUnitPriceKobo: String(actualUnitPrice), purchasedQuantity } } });
    return { approvalRequired: false, item: updatedItem };
  });
}

export async function uploadShoppingReceipt(identity, orderId, receipt) {
  const admin = await resolveAdminId(identity);
  const order = await prisma.shoppingOrder.findUnique({ where: { id: String(orderId) }, include: { items: true } });
  if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
  await assertCanProcessOrder({ admin: { ...identity, role: identity.role } }, order);
  if (!new Set(["shopping", "awaiting_customer_approval"]).has(order.status)) throw Object.assign(new Error("Receipts can only be uploaded while shopping is in progress."), { statusCode: 409 });
  if (!receipt?.publicId || !Number.isSafeInteger(receipt.purchaseAmountKobo) || receipt.purchaseAmountKobo < 0) throw Object.assign(new Error("A secure receipt image and its amount are required."), { statusCode: 400 });
  return prisma.shoppingReceipt.create({ data: { shoppingOrderId: order.id, agentId: admin.id, receiptImage: receipt.publicId, receiptReference: String(receipt.reference || "").slice(0, 120) || null, purchaseAmount: BigInt(receipt.purchaseAmountKobo) } });
}

export async function assertReceiptUploadAllowed(identity, orderId) {
  const order = await prisma.shoppingOrder.findUnique({ where: { id: String(orderId) } });
  if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
  await assertCanProcessOrder({ admin: { ...identity, role: identity.role } }, order);
  if (!new Set(["shopping", "awaiting_customer_approval"]).has(order.status)) throw Object.assign(new Error("Receipts can only be uploaded while shopping is in progress."), { statusCode: 409 });
  return order;
}

export async function listShoppingReceipts(orderId) {
  return prisma.shoppingReceipt.findMany({ where: { shoppingOrderId: String(orderId) }, orderBy: { uploadedAt: "asc" }, include: { agent: { select: { id: true, name: true } } } });
}

export async function assignShoppingOrder(identity, orderId, { agentProfileId, branchId = null }) {
  const admin = await resolveAdminId(identity);
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${String(orderId)}::uuid FOR UPDATE`;
    const order = await tx.shoppingOrder.findUnique({ where: { id: String(orderId) } });
    if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
    if (order.paymentStatus !== "paid" || ["delivered", "cancelled", "refunded"].includes(order.status)) throw Object.assign(new Error("Only a paid, open order can be assigned."), { statusCode: 409 });
    const agent = await tx.agentProfile.findUnique({ where: { id: String(agentProfileId) }, include: { admin: true } });
    if (!agent || agent.accountStatus !== "active" || !agent.admin.isActive) throw Object.assign(new Error("Select an active Agent profile."), { statusCode: 400 });
    const assignedBranchId = String(branchId || order.branchId || agent.branchId || "");
    const branch = assignedBranchId ? await tx.shoppingBranch.findUnique({ where: { id: assignedBranchId } }) : null;
    if (!branch || branch.operationalStatus !== "active" || (agent.branchId && agent.branchId !== branch.id)) throw Object.assign(new Error("Agent and branch are not available for this order."), { statusCode: 409 });
    if (order.branchId && order.branchId !== branch.id) throw Object.assign(new Error("A branch override requires re-evaluating coverage and product prices."), { statusCode: 409 });
    const previous = await tx.shoppingAssignment.findFirst({ where: { shoppingOrderId: order.id, assignmentStatus: { in: ["assigned", "accepted"] } }, orderBy: { assignedAt: "desc" } });
    if (previous) await tx.shoppingAssignment.update({ where: { id: previous.id }, data: { assignmentStatus: "reassigned" } });
    const assignment = await tx.shoppingAssignment.create({ data: { shoppingOrderId: order.id, branchId: branch.id, agentId: agent.id, assignedBy: admin.id, assignmentStatus: "assigned" } });
    const updated = await tx.shoppingOrder.update({ where: { id: order.id }, data: { branchId: branch.id, assignedAgentId: agent.adminId, status: "assigned" } });
    await tx.goAuditEvent.create({ data: { actorId: admin.id, actorRole: identity.role, action: "shopping.order.assigned", entityType: "ShoppingOrder", entityId: order.id, details: { agentProfileId: agent.id, branchId: branch.id, assignmentId: assignment.id } } });
    return { order: updated, assignment };
  });
  if (result?.order?.customerId) {
    notifyCustomerGoOrderStatus({
      customerId: result.order.customerId,
      orderId: result.order.id,
      orderReference: result.order.orderReference,
      service: "SHOP",
      status: "assigned",
    });
  }
  return result;
}

export async function listOperationsOrders(filters = {}) {
  await ensureGoFulfillmentSchema();
  const status = filters.status && allShoppingOrderStatuses.has(filters.status) ? filters.status : undefined;
  const where = { ...(status ? { status } : {}), ...(filters.branchId ? { branchId: String(filters.branchId) } : {}) };
  return prisma.shoppingOrder.findMany({
    where,
    include: {
      customer: { select: { id: true, fullName: true, firstname: true, lastname: true, email: true, phone: true } },
      items: true,
      branch: { select: { id: true, name: true, address: true } },
      pickupSource: { select: { id: true, name: true, sourceType: true, contactName: true, phone: true, whatsappPhone: true, address: true, latitude: true, longitude: true } },
      assignedAgent: { select: { id: true, name: true, email: true } },
      approvals: { where: { customerDecision: "pending" } },
      receipts: { select: { id: true, purchaseAmount: true, receiptReference: true, uploadedAt: true } },
      floats: { orderBy: { allocatedAt: "desc" }, select: { id: true, amountAllocated: true, amountSpent: true, status: true, reference: true } },
      logistics: { select: { externalDeliveryId: true, externalStatus: true, assignedRiderId: true, dispatchStatus: true, dispatchCostKobo: true, riderEarningKobo: true, riderCommissionKobo: true, fleetCommissionKobo: true, costConfirmedAt: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
}

export async function listOperationsParcels(filters = {}) {
  await ensureGoFulfillmentSchema();
  const status = filters.status && allParcelOrderStatuses.has(filters.status) ? filters.status : undefined;
  const where = status ? { status } : {};
  return prisma.parcelOrder.findMany({
    where,
    include: {
      customer: { select: { id: true, fullName: true, firstname: true, lastname: true, email: true, phone: true } },
      logistics: { select: { externalDeliveryId: true, externalStatus: true, assignedRiderId: true, dispatchStatus: true, dispatchCostKobo: true, riderEarningKobo: true, riderCommissionKobo: true, fleetCommissionKobo: true, costConfirmedAt: true, resolutionStatus: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
}

export async function createShoppingBranch(identity, body) {
  const admin = await resolveAdminId(identity);
  const name = String(body.name || "").trim();
  const address = String(body.address || "").trim();
  const latitude = Number(body.latitude);
  const longitude = Number(body.longitude);
  const capacity = Number(body.capacity || 20);
  if (name.length < 2 || name.length > 160 || address.length < 5 || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180 || !Number.isInteger(capacity) || capacity < 1 || capacity > 10000) throw Object.assign(new Error("Branch details are invalid."), { statusCode: 400 });
  const radiusKm = Number(body.coverage?.radiusKm ?? 15);
  if (!Number.isFinite(radiusKm) || radiusKm < 0.1 || radiusKm > 100) throw Object.assign(new Error("Branch coverage radius must be between 0.1 and 100 km."), { statusCode: 400 });
  const branch = await prisma.shoppingBranch.create({ data: { name, address, latitude, longitude, coverage: { radiusKm }, capacity, operationalStatus: "active" } });
  const postgisSynced = await syncShoppingBranchPoint(branch).catch(() => false);
  await prisma.goAuditEvent.create({ data: { actorId: admin.id, actorRole: identity.role, action: "shopping.branch.created", entityType: "ShoppingBranch", entityId: branch.id, details: { name, postgisSynced } } });
  return branch;
}

export async function listShoppingBranches() {
  return prisma.shoppingBranch.findMany({ include: { _count: { select: { orders: true, agents: true, products: true } } }, orderBy: { name: "asc" } });
}

export async function upsertAgentProfile(identity, body) {
  const actor = await resolveAdminId(identity);
  const whereStaff = idOrLegacyWhere(body.adminId);
  const staff = whereStaff ? await prisma.admin.findFirst({ where: whereStaff }) : null;
  if (!staff || !staff.isActive) throw Object.assign(new Error("Select an active staff account."), { statusCode: 400 });
  const branchId = body.branchId ? String(body.branchId) : null;
  if (branchId && !(await prisma.shoppingBranch.findUnique({ where: { id: branchId } }))) throw Object.assign(new Error("Branch not found."), { statusCode: 404 });
  const existingProfile = await prisma.agentProfile.findUnique({ where: { adminId: staff.id }, select: { phone: true, profileImage: true } });
  const phone = body.phone !== undefined ? String(body.phone || "").slice(0, 40) : existingProfile?.phone || "";
  const profileImage = body.profileImage !== undefined ? String(body.profileImage || "").slice(0, 2000) || null : existingProfile?.profileImage || null;
  const profile = await prisma.agentProfile.upsert({ where: { adminId: staff.id }, create: { adminId: staff.id, branchId, phone, profileImage, accountStatus: body.accountStatus === "inactive" ? "inactive" : "active" }, update: { branchId, phone, profileImage, accountStatus: body.accountStatus === "inactive" ? "inactive" : "active" } });
  if (staff.role === "admin" && body.makeDedicatedAgent === true) await prisma.admin.update({ where: { id: staff.id }, data: { role: "agent" } });
  await prisma.goAuditEvent.create({ data: { actorId: actor.id, actorRole: identity.role, action: "shopping.agent.profile_saved", entityType: "AgentProfile", entityId: profile.id, details: { adminId: staff.id, branchId } } });
  return profile;
}

export async function listAgentProfiles() {
  return prisma.agentProfile.findMany({ include: { admin: { select: { id: true, name: true, email: true, role: true, isActive: true } }, branch: { select: { id: true, name: true } } }, orderBy: { createdAt: "desc" } });
}

export async function allocateShoppingFloat(identity, orderId, body) {
  const admin = await resolveAdminId(identity);
  const amount = Number(body.amountKobo);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw Object.assign(new Error("Float allocation must be a positive kobo amount."), { statusCode: 400 });
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${String(orderId)}::uuid FOR UPDATE`;
    const order = await tx.shoppingOrder.findUnique({ where: { id: String(orderId) } });
    if (!order || order.paymentStatus !== "paid") throw Object.assign(new Error("Only a paid shopping order can receive a float allocation."), { statusCode: 404 });
    const agentId = String(body.agentProfileId || "");
    const agent = await tx.agentProfile.findUnique({ where: { id: agentId }, include: { admin: true } });
    if (!agent || agent.accountStatus !== "active" || agent.branchId !== order.branchId || !agent.admin.isActive) throw Object.assign(new Error("Select an active Agent assigned to this branch."), { statusCode: 409 });
    if (order.assignedAgentId && order.assignedAgentId !== agent.adminId) throw Object.assign(new Error("Float can only be allocated to the Agent assigned to this order."), { statusCode: 409 });
    if (BigInt(amount) !== order.authorisedShoppingBudget) throw Object.assign(new Error("Float allocation must match the customer's authorised shopping budget."), { statusCode: 409 });
    const existing = await tx.shoppingFloat.findFirst({ where: { shoppingOrderId: order.id, status: "allocated" } });
    if (existing) throw Object.assign(new Error("This order already has an active float allocation."), { statusCode: 409 });
    const reference = `GOFLOAT_${order.id.replaceAll("-", "")}_${crypto.randomBytes(5).toString("hex")}`;
    const allocation = await tx.shoppingFloat.create({ data: { shoppingOrderId: order.id, agentProfileId: agent.id, amountAllocated: BigInt(amount), reference, allocatedBy: admin.id, notes: String(body.notes || "").slice(0, 500) } });
    await tx.shoppingTransaction.create({ data: { shoppingOrderId: order.id, agentId: agent.adminId, transactionType: "float_allocation", amount: BigInt(amount), direction: "debit", reference: `${reference}:ledger`, paymentMethod: "shopping_float", description: "Authorised shopping float allocated to assigned Agent.", createdBy: admin.id } });
    await tx.goAuditEvent.create({ data: { actorId: admin.id, actorRole: identity.role, action: "shopping.float.allocated", entityType: "ShoppingFloat", entityId: allocation.id, details: { orderId: order.id, agentProfileId: agent.id, amountKobo: amount, reference } } });
    return allocation;
  });
}

export const operationsJson = toGoJson;

export async function completeShoppingOrder(identity, orderId) {
  await ensureGoFulfillmentSchema();
  const admin = await resolveAdminId(identity);
  const role = String(identity?.role || "");
  const isOps = ["admin", "super-admin"].includes(role);
  let walletRefundNotification = null;
  let transitionedToReady = false;
  const completedOrder = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${String(orderId)}::uuid FOR UPDATE`;
    const order = await tx.shoppingOrder.findUnique({ where: { id: String(orderId) }, include: { items: true, receipts: true, floats: { where: { status: "allocated" } }, pickupSource: true } });
    if (!order) throw Object.assign(new Error("Shopping order not found."), { statusCode: 404 });
    if (["shopping_complete", "rider_assigned", "picked_up", "in_transit", "delivered"].includes(order.status)) return order;
    transitionedToReady = true;
    const allowedStartStatuses = isOps ? ["confirmed", "assigned", "shopping"] : ["shopping"];
    if (!allowedStartStatuses.includes(order.status)) throw Object.assign(new Error("Only an active paid shopping order can be marked ready for pickup."), { statusCode: 409 });
    await assertCanProcessOrder({ admin: { ...identity, role: identity.role } }, order);
    if (order.paymentStatus !== "paid" || order.status === "awaiting_customer_approval") throw Object.assign(new Error("Payment and all customer approvals must be complete first."), { statusCode: 409 });
    await tx.shoppingApproval.updateMany({ where: { shoppingOrderId: order.id, customerDecision: "pending", expiryAt: { lte: new Date() } }, data: { customerDecision: "expired", respondedAt: new Date() } });
    const pendingApprovals = await tx.shoppingApproval.count({ where: { shoppingOrderId: order.id, customerDecision: "pending" } });
    if (pendingApprovals) throw Object.assign(new Error("Customer approval is still required."), { statusCode: 409 });
    if (!order.items.length) throw Object.assign(new Error("Order has no items."), { statusCode: 409 });

    const rejectedApprovals = await tx.shoppingApproval.findMany({
      where: { shoppingOrderId: order.id, customerDecision: "rejected", shoppingOrderItemId: { not: null } },
      select: { shoppingOrderItemId: true },
    });
    const rejectedItemIds = new Set(rejectedApprovals.map((a) => a.shoppingOrderItemId));

    const isSourceFulfilled = Boolean(order.pickupSourceId) || ["ops_marketer", "warehouse", "stationed_agent"].includes(order.fulfillmentMode);

    // Auto-confirm unedited items at their estimated unit price when Ops/Source marks ready directly
    const resolvedItems = [];
    for (const item of order.items) {
      const snap = item.productSnapshot && typeof item.productSnapshot === "object" ? item.productSnapshot : {};
      if (snap.customerRejected === true || rejectedItemIds.has(item.id)) {
        const zeroed = await tx.shoppingOrderItem.update({
          where: { id: item.id },
          data: { availabilityStatus: "unavailable", purchasedQuantity: 0, actualTotal: 0n },
        });
        resolvedItems.push(zeroed);
        continue;
      }
      if (item.actualTotal !== null && item.actualUnitPrice !== null && item.purchasedQuantity !== null) {
        resolvedItems.push(item);
        continue;
      }
      if (isSourceFulfilled || isOps) {
        const unitPrice = item.actualUnitPrice ?? item.estimatedUnitPrice ?? 0n;
        const qty = Number(item.purchasedQuantity ?? item.requestedQuantity ?? 0);
        const total = unitPrice * BigInt(Math.max(0, Math.round(qty * 1000))) / 1000n;
        const updatedItem = await tx.shoppingOrderItem.update({
          where: { id: item.id },
          data: { actualUnitPrice: unitPrice, purchasedQuantity: qty, actualTotal: total },
        });
        resolvedItems.push(updatedItem);
      } else {
        throw Object.assign(new Error("Record actual purchase details for each item before completing shopping."), { statusCode: 409 });
      }
    }

    const actualPurchaseAmount = resolvedItems.reduce((sum, item) => sum + (item.actualTotal || 0n), 0n);
    if (actualPurchaseAmount > order.authorisedShoppingBudget) throw Object.assign(new Error("Actual shopping spend exceeds the customer's authorised budget."), { statusCode: 409 });
    const receiptAmount = order.receipts.reduce((sum, receipt) => sum + receipt.purchaseAmount, 0n);
    const allocation = order.floats[0] || null;

    // Only enforce strict printed-receipt + cash-float check on legacy mobile_agent cash orders without a fulfillment source
    if (!isSourceFulfilled) {
      if (!order.receipts.length || receiptAmount !== actualPurchaseAmount) throw Object.assign(new Error("Receipt totals must match the recorded purchase amount before completion."), { statusCode: 409 });
      if (!allocation || allocation.amountAllocated < actualPurchaseAmount) throw Object.assign(new Error("An authorised shopping float is required before completing this order."), { statusCode: 409 });
    }

    const unused = order.authorisedShoppingBudget - actualPurchaseAmount;
    if (unused > 2_147_483_647n) throw Object.assign(new Error("Unused balance exceeds the current wallet ledger limit and requires Finance reconciliation."), { statusCode: 409 });

    const updated = await tx.shoppingOrder.update({ where: { id: order.id }, data: { actualPurchaseAmount, amountRefunded: unused, paymentStatus: unused > 0n ? "partially_refunded" : "paid", status: "shopping_complete" } });
    await tx.shoppingAssignment.updateMany({ where: { shoppingOrderId: order.id, assignmentStatus: { in: ["assigned", "accepted"] } }, data: { assignmentStatus: "completed", completedAt: new Date() } });
    if (allocation) {
      await tx.shoppingFloat.update({ where: { id: allocation.id }, data: { amountSpent: actualPurchaseAmount, status: "reconciled", reconciledAt: new Date() } });
    }
    // Reconcile pending marketer wallet credits against final verified item totals
    await syncPendingSourceCreditsForOrder(tx, order.id);

    const purchaseReference = `GO_PURCHASE_${order.id}`;
    await tx.shoppingTransaction.upsert({
      where: { reference: purchaseReference },
      create: {
        shoppingOrderId: order.id,
        agentId: admin.id,
        transactionType: isSourceFulfilled ? "source_fulfillment" : "agent_purchase",
        amount: actualPurchaseAmount,
        direction: "debit",
        reference: purchaseReference,
        paymentMethod: isSourceFulfilled ? "source_wallet" : "shopping_float",
        description: isSourceFulfilled ? "Verified marketer/warehouse fulfillment cost (releases on rider pickup)." : "Reconciled agent shopping expenditure.",
        createdBy: admin.id,
      },
      update: {},
    });
    if (unused > 0n && allocation) await tx.shoppingTransaction.upsert({ where: { reference: `${purchaseReference}:float_return` }, create: { shoppingOrderId: order.id, agentId: admin.id, transactionType: "float_return", amount: unused, direction: "credit", reference: `${purchaseReference}:float_return`, paymentMethod: "shopping_float", description: "Unused company float returned after receipt reconciliation.", createdBy: admin.id }, update: {} });

    if (unused > 0n) {
      const refundKey = `shopping_unused_budget_refund:${order.id}`;
      const existingRefund = await tx.walletTransaction.findUnique({ where: { idempotencyKey: refundKey }, select: { id: true } });
      if (!existingRefund) {
        const wallet = await tx.wallet.upsert({ where: { ownerId_ownerModel: { ownerId: order.customerId, ownerModel: "User" } }, create: { ownerId: order.customerId, ownerModel: "User", balance: Number(unused), totalEarned: 0, totalWithdrawn: 0 }, update: { balance: { increment: Number(unused) } } });
        await tx.user.update({ where: { id: order.customerId }, data: { walletBalance: wallet.balance } }).catch(() => null);
        await tx.walletTransaction.create({ data: { walletId: wallet.id, type: "credit", amount: Number(unused), transactionType: "refund", reference: `GO_SHOP_REFUND_${order.id}`, idempotencyKey: refundKey, description: `Unused shopping budget refunded for ${order.orderReference}.`, metadata: { source: "melachow_go_shopping", shoppingOrderId: order.id, amountKobo: String(unused) } } });
        await tx.refund.create({ data: { userId: order.customerId, amount: unused, reason: "Unused authorised shopping budget", status: "completed", idempotencyKey: refundKey, paymentReference: `GO_SHOP_${order.id}`, refundChannel: "wallet", walletAmountKobo: unused, externalAmountKobo: 0n, reconciliationStatus: "reconciled", reconciledAt: new Date(), completedAt: new Date(), metadata: { shoppingOrderId: order.id, orderReference: order.orderReference } } });
        await tx.shoppingTransaction.upsert({ where: { reference: `${purchaseReference}:refund` }, create: { shoppingOrderId: order.id, agentId: admin.id, transactionType: "unused_budget_refund", amount: unused, direction: "debit", reference: `${purchaseReference}:refund`, paymentMethod: "wallet", description: "Unused customer-authorised shopping funds returned to the customer wallet.", createdBy: admin.id }, update: {} });
        await tx.transaction.upsert({ where: { reference: `GO_SHOP_REFUND_${order.id}` }, create: { userId: order.customerId, shoppingOrderId: order.id, reference: `GO_SHOP_REFUND_${order.id}`, amount: unused, type: "melachow_go_unused_budget_refund", status: "success", provider: "wallet", metadata: { orderReference: order.orderReference } }, update: {} });
        walletRefundNotification = {
          customerId: order.customerId,
          orderId: order.id,
          orderReference: order.orderReference,
          amountKobo: unused,
        };
      }
    }
    await tx.goAuditEvent.create({ data: { actorId: admin.id, actorRole: identity.role, action: "shopping.order.completed", entityType: "ShoppingOrder", entityId: order.id, details: { actualPurchaseAmountKobo: String(actualPurchaseAmount), unusedBudgetRefundKobo: String(unused), receiptAmountKobo: String(receiptAmount), isSourceFulfilled } } });
    return updated;
  }, { isolationLevel: "Serializable", maxWait: 10000, timeout: 25000 });

  if (transitionedToReady && completedOrder?.customerId) {
    notifyCustomerGoOrderStatus({
      customerId: completedOrder.customerId,
      orderId: completedOrder.id,
      orderReference: completedOrder.orderReference,
      service: "SHOP",
      status: "shopping_complete",
    });
  }

  if (walletRefundNotification) {
    setImmediate(() => {
      const nairaText = `₦${Math.round(Number(walletRefundNotification.amountKobo || 0n) / 100).toLocaleString("en-NG")}`;
      const refundMsg = `${nairaText} from unused shopping budget or unavailable items on ${walletRefundNotification.orderReference} has been credited back to your MelaChow Wallet.`;
      sendNotification(
        walletRefundNotification.customerId,
        "general",
        {
          title: `Wallet Refund Credited · ${walletRefundNotification.orderReference}`,
          message: refundMsg,
          body: refundMsg,
          url: "/profile/wallet",
          orderId: walletRefundNotification.orderId,
        },
        "user"
      ).catch(() => null);
    });
  }

  return completedOrder;
}

export async function bulkCompleteShoppingOrders(identity, orderIds = []) {
  const uniqueIds = [...new Set((orderIds || []).map((id) => String(id || "").trim()).filter(Boolean))].slice(0, 50);
  if (!uniqueIds.length) throw Object.assign(new Error("Select at least one order to mark ready."), { statusCode: 400 });
  const completed = [];
  const failed = [];
  for (const id of uniqueIds) {
    try {
      const order = await completeShoppingOrder(identity, id);
      completed.push(order);
    } catch (err) {
      failed.push({ orderId: id, message: err?.message || "Failed to mark ready." });
    }
  }
  return { completed, failed, completedCount: completed.length, failedCount: failed.length };
}
