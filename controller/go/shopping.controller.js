import prisma from "../../config/prisma.js";
import { idOrLegacyWhere } from "../../services/go/identity.util.js";
import { getCustomerGoVerificationCode } from "../../services/go/verification.service.js";
import { cancelCustomerGoOrder } from "../../services/go/cancellation.service.js";
import { verifyParcelPayment } from "../../services/go/parcel.service.js";
import {
  adminReconcileShoppingPayment,
  createShoppingOrder,
  getCustomerShoppingOrder,
  getCustomerShoppingOrders,
  initializeShoppingPayment,
  initializeShoppingApprovalTopUp,
  listShoppingCategories,
  listShoppingProducts,
  quoteShoppingOrder,
  resolveGoCallbackUrl,
  toGoJson,
  verifyShoppingPayment,
} from "../../services/go/shopping.service.js";

const respondError = (res, error) => res.status(error.statusCode || 500).json({ success: false, message: error.message || "MelaChow Go request failed." });

export const getCategories = async (_req, res) => {
  try { return res.json({ success: true, categories: await listShoppingCategories() }); }
  catch (error) { return respondError(res, error); }
};

export const getProducts = async (req, res) => {
  try {
    const products = await listShoppingProducts({ q: req.query.q || "", categoryId: req.query.categoryId || null, branchId: req.query.branchId || null, limit: req.query.limit, cursor: req.query.cursor || null });
    return res.json({ success: true, products: toGoJson(products) });
  } catch (error) { return respondError(res, error); }
};

export const quoteOrder = async (req, res) => {
  try {
    const result = await quoteShoppingOrder({ tokenUserId: req.userId, body: req.body || {} });
    return res.json({ success: true, order: toGoJson(result.order), totalKobo: String(result.totalKobo), quote: toGoJson(result.quote) });
  } catch (error) { return respondError(res, error); }
};

export const createOrder = async (req, res) => {
  try {
    const result = await createShoppingOrder({ tokenUserId: req.userId, body: req.body || {} });
    return res.status(201).json({ success: true, order: toGoJson(result.order), totalKobo: String(result.totalKobo), quote: result.quote ? toGoJson(result.quote) : undefined });
  } catch (error) { return respondError(res, error); }
};

export const initializePayment = async (req, res) => {
  try { return res.json({ success: true, payment: await initializeShoppingPayment({ tokenUserId: req.userId, orderId: req.params.orderId, paymentMethod: req.body?.paymentMethod || "paystack", callbackUrl: resolveGoCallbackUrl(req) }) }); }
  catch (error) { return respondError(res, error); }
};

export const verifyPayment = async (req, res) => {
  try {
    const order = await verifyShoppingPayment({ tokenUserId: req.userId, reference: req.params.reference });
    if (!order) return res.status(404).json({ success: false, message: "Go payment reference was not found." });
    return res.json({ success: true, order: toGoJson(order) });
  } catch (error) { return respondError(res, error); }
};

export const verifyOrderPayment = async (req, res) => {
  try {
    await getCustomerShoppingOrder(req.userId, req.params.orderId);
    const result = await adminReconcileShoppingPayment(req.params.orderId);
    return res.json({ success: true, ...toGoJson(result) });
  } catch (error) { return respondError(res, error); }
};

export const verifyUnifiedPayment = async (req, res) => {
  const reference = String(req.params.reference || "");
  try {
    const attempt = await prisma.paymentAttempt.findUnique({ where: { reference }, select: { shoppingOrderId: true, parcelOrderId: true } });
    if (!attempt?.shoppingOrderId && !attempt?.parcelOrderId) return res.json({ success: true, isGo: false });
    if (attempt.shoppingOrderId) {
      const order = await verifyShoppingPayment({ tokenUserId: req.userId, reference });
      return res.json({ success: true, isGo: true, service: "SHOP", order: toGoJson(order) });
    }
    const order = await verifyParcelPayment({ tokenUserId: req.userId, reference });
    return res.json({ success: true, isGo: true, service: "SEND", order: toGoJson(order) });
  } catch (error) { return respondError(res, error); }
};

export const listOrders = async (req, res) => {
  try { return res.json({ success: true, orders: toGoJson(await getCustomerShoppingOrders(req.userId)) }); }
  catch (error) { return respondError(res, error); }
};

export const getOrder = async (req, res) => {
  try { return res.json({ success: true, order: toGoJson(await getCustomerShoppingOrder(req.userId, req.params.orderId)) }); }
  catch (error) { return respondError(res, error); }
};

export const issueDeliveryCode = async (req, res) => {
  try { return res.json({ success: true, ...(await getCustomerGoVerificationCode(req.userId, req.params.orderId, "SHOP")) }); }
  catch (error) { return respondError(res, error); }
};

export const cancelOrder = async (req, res) => {
  try { return res.json({ success: true, ...(await cancelCustomerGoOrder(req.userId, "SHOP", req.params.orderId)) }); }
  catch (error) { return respondError(res, error); }
};

export const respondToApproval = async (req, res) => {
  const decision = String(req.body?.decision || "").toLowerCase();
  if (!new Set(["approved", "rejected"]).has(decision)) return res.status(400).json({ success: false, message: "Choose approve or reject." });
  try {
    const whereCustomer = idOrLegacyWhere(req.userId);
    const customer = whereCustomer ? await prisma.user.findFirst({ where: whereCustomer, select: { id: true } }) : null;
    if (!customer) return res.status(401).json({ success: false, message: "Customer account not found." });
    if (decision === "approved") {
      const payment = await initializeShoppingApprovalTopUp({ tokenUserId: req.userId, approvalId: req.params.approvalId });
      if (payment) return res.json({ success: true, paymentRequired: true, payment });
    }
    const approval = await prisma.$transaction(async (tx) => {
      const approvalId = String(req.params.approvalId);
      const lockTarget = await tx.shoppingApproval.findFirst({ where: { id: approvalId }, select: { shoppingOrderId: true } });
      if (!lockTarget) throw Object.assign(new Error("Approval request not found."), { statusCode: 404 });
      await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${lockTarget.shoppingOrderId}::uuid FOR UPDATE`;
      await tx.shoppingApproval.updateMany({ where: { shoppingOrderId: lockTarget.shoppingOrderId, customerDecision: "pending", expiryAt: { lte: new Date() } }, data: { customerDecision: "expired", respondedAt: new Date() } });
      const current = await tx.shoppingApproval.findFirst({ where: { id: req.params.approvalId, customerId: customer.id, customerDecision: "pending", expiryAt: { gt: new Date() } }, include: { shoppingOrder: true, item: true } });
      if (!current) throw Object.assign(new Error("This approval request is no longer available."), { statusCode: 404 });
      if (current.shoppingOrder.customerId !== customer.id) throw Object.assign(new Error("Approval request does not belong to this account."), { statusCode: 403 });
      if (decision === "approved" && current.item) {
        const proposed = current.proposedValue && typeof current.proposedValue === "object" ? current.proposedValue : {};
        const actualUnitPrice = BigInt(String(proposed.actualUnitPriceKobo || "0"));
        const purchasedQuantity = Number(proposed.purchasedQuantity || 0);
        const actualTotal = BigInt(String(proposed.actualTotalKobo || "0"));
        if (actualUnitPrice < 0n || actualTotal < 0n || purchasedQuantity < 0 || actualTotal > current.shoppingOrder.authorisedShoppingBudget) throw Object.assign(new Error("The proposed change exceeds the authorised shopping budget."), { statusCode: 409 });
        const items = await tx.shoppingOrderItem.findMany({ where: { shoppingOrderId: current.shoppingOrderId } });
        const revisedTotal = items.reduce((sum, item) => sum + (item.id === current.item.id ? actualTotal : item.actualTotal || 0n), 0n);
        if (revisedTotal > current.shoppingOrder.authorisedShoppingBudget) throw Object.assign(new Error("The proposed change exceeds the authorised shopping budget."), { statusCode: 409 });
        await tx.shoppingOrderItem.update({ where: { id: current.item.id }, data: { itemName: String(proposed.itemName || current.item.itemName), availabilityStatus: proposed.availabilityStatus || current.item.availabilityStatus, actualUnitPrice, purchasedQuantity, actualTotal } });
      }
      const next = await tx.shoppingApproval.update({ where: { id: current.id }, data: { customerDecision: decision, respondedAt: new Date() } });
      const pending = await tx.shoppingApproval.count({ where: { shoppingOrderId: current.shoppingOrderId, customerDecision: "pending", id: { not: current.id } } });
      if (!pending) {
        await tx.shoppingOrder.update({ where: { id: current.shoppingOrderId }, data: { status: "shopping" } });
      }
      await tx.goAuditEvent.create({ data: { actorId: customer.id, actorRole: "customer", action: `shopping.approval.${decision}`, entityType: "ShoppingApproval", entityId: current.id, details: { shoppingOrderId: current.shoppingOrderId, itemId: current.shoppingOrderItemId } } });
      return next;
    });
    return res.json({ success: true, approval: toGoJson(approval) });
  } catch (error) { return respondError(res, error); }
};
