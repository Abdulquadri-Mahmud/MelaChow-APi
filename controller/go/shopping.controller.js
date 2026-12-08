import prisma from "../../config/prisma.js";
import { idOrLegacyWhere } from "../../services/go/identity.util.js";
import { getCustomerGoVerificationCode } from "../../services/go/verification.service.js";
import { cancelCustomerGoOrder } from "../../services/go/cancellation.service.js";
import { verifyParcelPayment } from "../../services/go/parcel.service.js";
import { sendNotification } from "../../services/notification.service.js";
import { listPublicGoMarkets, reversePendingSourceCreditsForOrder } from "../../services/go/fulfillmentSource.service.js";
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

export const getCategories = async (req, res) => {
  try {
    return res.json({
      success: true,
      categories: await listShoppingCategories({
        sourceId: req.query.sourceId || null,
        storeCategory: req.query.storeCategory || null,
      }),
    });
  } catch (error) {
    return respondError(res, error);
  }
};

export const getMarkets = async (req, res) => {
  try {
    const markets = await listPublicGoMarkets({
      storeCategory: req.query.storeCategory || null,
      q: req.query.q || "",
    });
    return res.json({ success: true, markets: toGoJson(markets) });
  } catch (error) { return respondError(res, error); }
};

export const getProducts = async (req, res) => {
  try {
    const products = await listShoppingProducts({ q: req.query.q || "", categoryId: req.query.categoryId || null, branchId: req.query.branchId || null, sourceId: req.query.sourceId || null, limit: req.query.limit, cursor: req.query.cursor || null });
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
    const result = await prisma.$transaction(async (tx) => {
      const approvalId = String(req.params.approvalId);
      const lockTarget = await tx.shoppingApproval.findFirst({ where: { id: approvalId }, select: { shoppingOrderId: true } });
      if (!lockTarget) throw Object.assign(new Error("Approval request not found."), { statusCode: 404 });
      await tx.$queryRaw`SELECT id FROM "shopping_orders" WHERE id = ${lockTarget.shoppingOrderId}::uuid FOR UPDATE`;
      await tx.shoppingApproval.updateMany({ where: { shoppingOrderId: lockTarget.shoppingOrderId, customerDecision: "pending", expiryAt: { lte: new Date() } }, data: { customerDecision: "expired", respondedAt: new Date() } });
      const current = await tx.shoppingApproval.findFirst({
        where: { id: req.params.approvalId, customerId: customer.id, customerDecision: "pending", expiryAt: { gt: new Date() } },
        include: { shoppingOrder: { include: { receipts: true, floats: true } }, item: true },
      });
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
      } else if (decision === "rejected" && current.item) {
        const prevSnap = current.item.productSnapshot && typeof current.item.productSnapshot === "object" ? current.item.productSnapshot : {};
        await tx.shoppingOrderItem.update({
          where: { id: current.item.id },
          data: {
            availabilityStatus: "unavailable",
            purchasedQuantity: 0,
            actualTotal: 0n,
            productSnapshot: {
              ...prevSnap,
              customerRejected: true,
              rejectedAt: new Date().toISOString(),
              rejectedApprovalId: current.id,
              rejectedProposal: current.proposedValue || null,
            },
          },
        });
      }

      const next = await tx.shoppingApproval.update({ where: { id: current.id }, data: { customerDecision: decision, respondedAt: new Date() } });
      const pending = await tx.shoppingApproval.count({ where: { shoppingOrderId: current.shoppingOrderId, customerDecision: "pending", id: { not: current.id } } });

      let orderCancelled = false;
      let refundedKobo = 0n;
      let cancellationReason = null;

      if (decision === "rejected" && pending === 0) {
        const allItems = await tx.shoppingOrderItem.findMany({ where: { shoppingOrderId: current.shoppingOrderId } });
        const buyableRemaining = allItems.filter((it) => {
          const snap = it.productSnapshot && typeof it.productSnapshot === "object" ? it.productSnapshot : {};
          if (snap.customerRejected === true) return false;
          if (it.availabilityStatus === "unavailable" && Number(it.purchasedQuantity ?? 0) === 0) return false;
          return true;
        });
        const spent = (current.shoppingOrder.receipts || []).reduce((sum, r) => sum + (r.purchaseAmount || 0n), 0n);

        if (buyableRemaining.length === 0 && spent === 0n) {
          // Every item on the order was rejected by the customer -> auto-cancel as "Action of Customer" & full wallet refund
          orderCancelled = true;
          cancellationReason = "action_of_customer";
          const paid = current.shoppingOrder.totalPaid || 0n;
          const prevRefunded = current.shoppingOrder.amountRefunded || 0n;
          refundedKobo = paid > prevRefunded ? paid - prevRefunded : 0n;

          if (refundedKobo > 0n && refundedKobo <= 2_147_483_647n) {
            const key = `melachow_go_reject_all:SHOP:${current.shoppingOrderId}`;
            const existingTx = await tx.walletTransaction.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
            if (!existingTx) {
              const wallet = await tx.wallet.upsert({
                where: { ownerId_ownerModel: { ownerId: customer.id, ownerModel: "User" } },
                create: { ownerId: customer.id, ownerModel: "User", balance: Number(refundedKobo), totalEarned: 0, totalWithdrawn: 0 },
                update: { balance: { increment: Number(refundedKobo) } },
              });
              await tx.user.update({ where: { id: customer.id }, data: { walletBalance: wallet.balance } }).catch(() => null);
              const reference = `GO_REJECT_REFUND_${current.shoppingOrderId.replaceAll("-", "")}`;
              await tx.walletTransaction.create({
                data: {
                  walletId: wallet.id,
                  type: "credit",
                  amount: Number(refundedKobo),
                  transactionType: "refund",
                  reference,
                  idempotencyKey: key,
                  description: `Full refund for MelaChow Go order ${current.shoppingOrder.orderReference} (Action of Customer: all updated items rejected).`,
                  metadata: { source: "melachow_go_action_of_customer", orderId: current.shoppingOrderId, orderReference: current.shoppingOrder.orderReference, amountKobo: String(refundedKobo) },
                },
              });
              await tx.refund.create({
                data: {
                  userId: customer.id,
                  amount: refundedKobo,
                  reason: "MelaChow Go order closed (Action of Customer: all updated items rejected)",
                  status: "completed",
                  idempotencyKey: key,
                  paymentReference: reference,
                  refundChannel: "wallet",
                  walletAmountKobo: refundedKobo,
                  externalAmountKobo: 0n,
                  reconciliationStatus: "reconciled",
                  reconciledAt: new Date(),
                  completedAt: new Date(),
                  metadata: { service: "SHOP", orderId: current.shoppingOrderId, orderReference: current.shoppingOrder.orderReference, cancellationReason: "action_of_customer" },
                },
              });
              await tx.transaction.upsert({
                where: { reference },
                create: {
                  userId: customer.id,
                  shoppingOrderId: current.shoppingOrderId,
                  reference,
                  amount: refundedKobo,
                  type: "melachow_go_shop_cancellation_refund",
                  status: "success",
                  provider: "wallet",
                  metadata: { orderReference: current.shoppingOrder.orderReference, cancellationReason: "action_of_customer" },
                },
                update: {},
              });
              await tx.shoppingTransaction.upsert({
                where: { reference: `GO_REJECT_SHOP_${current.shoppingOrderId}` },
                create: {
                  shoppingOrderId: current.shoppingOrderId,
                  transactionType: "cancellation_refund",
                  amount: refundedKobo,
                  direction: "debit",
                  reference: `GO_REJECT_SHOP_${current.shoppingOrderId}`,
                  paymentMethod: "wallet",
                  description: "Full refund after customer rejected all updated items (Action of Customer).",
                },
                update: {},
              });
            }
          }

          const existingAddr = current.shoppingOrder.deliveryAddress && typeof current.shoppingOrder.deliveryAddress === "object"
            ? current.shoppingOrder.deliveryAddress
            : {};
          await tx.shoppingOrder.update({
            where: { id: current.shoppingOrderId },
            data: {
              status: "cancelled",
              paymentStatus: refundedKobo > 0n ? "refunded" : current.shoppingOrder.paymentStatus,
              amountRefunded: refundedKobo > 0n ? { increment: refundedKobo } : undefined,
              deliveryAddress: {
                ...existingAddr,
                cancellationReason: "action_of_customer",
                cancellationLabel: "Action of Customer",
                cancelledAt: new Date().toISOString(),
              },
            },
          });

          await reversePendingSourceCreditsForOrder(tx, current.shoppingOrderId, "Action of Customer: all updated items rejected");

          for (const float of (current.shoppingOrder.floats || []).filter((f) => f.status === "allocated")) {
            await tx.shoppingFloat.update({
              where: { id: float.id },
              data: {
                amountSpent: 0n,
                status: "cancelled",
                reconciledAt: new Date(),
                notes: `${float.notes || ""}\nClosed (Action of Customer): all updated items rejected.`.trim().slice(0, 1000),
              },
            });
            await tx.shoppingTransaction.upsert({
              where: { reference: `GO_REJECT_FLOAT_${float.id}` },
              create: {
                shoppingOrderId: current.shoppingOrderId,
                agentId: current.shoppingOrder.assignedAgentId,
                transactionType: "float_return",
                amount: float.amountAllocated,
                direction: "credit",
                reference: `GO_REJECT_FLOAT_${float.id}`,
                paymentMethod: "shopping_float",
                description: "Company float returned after customer rejected all updated items (Action of Customer).",
              },
              update: {},
            });
          }

          await tx.goAuditEvent.create({
            data: {
              actorId: customer.id,
              actorRole: "customer",
              action: "go.shop_order.cancelled_action_of_customer",
              entityType: "ShoppingOrder",
              entityId: current.shoppingOrderId,
              details: {
                orderReference: current.shoppingOrder.orderReference,
                cancellationReason: "action_of_customer",
                refundKobo: String(refundedKobo),
              },
            },
          });
        }
      }

      if (!orderCancelled && !pending) {
        await tx.shoppingOrder.update({ where: { id: current.shoppingOrderId }, data: { status: "shopping" } });
      }
      await tx.goAuditEvent.create({ data: { actorId: customer.id, actorRole: "customer", action: `shopping.approval.${decision}`, entityType: "ShoppingApproval", entityId: current.id, details: { shoppingOrderId: current.shoppingOrderId, itemId: current.shoppingOrderItemId, orderCancelled, cancellationReason } } });

      return {
        approval: next,
        order: current.shoppingOrder,
        item: current.item,
        orderCancelled,
        cancellationReason,
        refundedKobo,
      };
    });

    // Notify assigned Agent (and Customer on full auto-refund) asynchronously
    setImmediate(() => {
      const orderRef = result.order?.orderReference || "Go Order";
      const itemName = result.item?.itemName || "an item";
      if (result.orderCancelled) {
        const refundedNaira = `₦${Math.round(Number(result.refundedKobo || 0n) / 100).toLocaleString("en-NG")}`;
        sendNotification(
          customer.id,
          "general",
          {
            title: `Order Closed & Refunded · ${orderRef}`,
            body: `You rejected all updated items on ${orderRef}. Your full payment (${refundedNaira}) has been refunded to your MelaChow Wallet.`,
            url: `/go/orders/${result.order.id}?type=shop`,
            orderId: result.order.id,
          },
          "user"
        ).catch(() => null);
        if (result.order?.assignedAgentId) {
          sendNotification(
            result.order.assignedAgentId,
            "general",
            {
              title: `Order Closed (Action of Customer) · ${orderRef}`,
              body: `Customer rejected all updated items on ${orderRef}. Order is cancelled and refunded. Do NOT shop this order.`,
              url: "/admin/go/agent",
              orderId: result.order.id,
            },
            "admin"
          ).catch(() => null);
        }
      } else if (result.order?.assignedAgentId) {
        sendNotification(
          result.order.assignedAgentId,
          "general",
          {
            title: decision === "rejected" ? `Item Rejected · DO NOT BUY (${orderRef})` : `Customer Approved Update · ${orderRef}`,
            body:
              decision === "rejected"
                ? `Customer rejected the update for "${itemName}" on ${orderRef}. Do NOT buy this item — continue with the remaining items.`
                : `Customer approved your update for "${itemName}" on ${orderRef}. You can continue shopping.`,
            url: "/admin/go/agent?tab=shopping",
            orderId: result.order.id,
          },
          "admin"
        ).catch(() => null);
      }
    });

    return res.json({
      success: true,
      approval: toGoJson(result.approval),
      orderCancelled: result.orderCancelled,
      cancellationReason: result.cancellationReason,
      refundedKobo: String(result.refundedKobo || 0n),
    });
  } catch (error) { return respondError(res, error); }
};
