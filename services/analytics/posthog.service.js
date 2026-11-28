import { PostHog } from "posthog-node";
import logger from "../../config/logger.js";
import {
  ANALYTICS_EVENTS,
  extractCoarseDeliveryArea,
  resolveCanonicalUserId,
  resolveOrderRestaurantIds,
  resolvePaymentMethod,
  sanitizeProperties,
  toNaira,
} from "./events.js";

let clientInstance = null;
let initialized = false;

// In-process LRU set to prevent duplicate captures within the same worker lifecycle
// (in addition to PostHog's server-side $insert_id deduplication).
const emittedInsertIds = new Set();
const MAX_INSERT_ID_CACHE = 5000;

function getEnvironment() {
  return (
    process.env.POSTHOG_ENVIRONMENT ||
    process.env.APP_ENV ||
    process.env.NODE_ENV ||
    "development"
  ).trim();
}

export function isPostHogEnabled() {
  const key = (process.env.POSTHOG_API_KEY || "").trim();
  if (!key) return false;
  const enabledFlag = (process.env.POSTHOG_ENABLED || "true").trim().toLowerCase();
  if (enabledFlag === "false" || enabledFlag === "0") return false;
  if (process.env.NODE_ENV === "test" && process.env.POSTHOG_ALLOW_IN_TEST !== "true") {
    return false;
  }
  return true;
}

export function getPostHogClient() {
  if (initialized) return clientInstance;
  initialized = true;

  if (!isPostHogEnabled()) {
    return null;
  }

  try {
    const apiKey = process.env.POSTHOG_API_KEY.trim();
    const host = (process.env.POSTHOG_HOST || "https://us.i.posthog.com").trim();
    const flushAt = Math.max(1, Number(process.env.POSTHOG_FLUSH_AT || 20));
    const flushInterval = Math.max(1000, Number(process.env.POSTHOG_FLUSH_INTERVAL_MS || 10000));

    clientInstance = new PostHog(apiKey, {
      host,
      flushAt,
      flushInterval,
      requestTimeout: 5000,
    });

    if (typeof clientInstance.on === "function") {
      clientInstance.on("error", (err) => {
        logger.warn({ err: err?.message || String(err) }, "PostHog background flush error (non-fatal)");
      });
    }

    return clientInstance;
  } catch (err) {
    logger.warn({ err: err?.message || String(err) }, "PostHog client init failed (analytics disabled)");
    clientInstance = null;
    return null;
  }
}

/**
 * Allows injecting a mock client in unit tests without network I/O.
 */
export function __setPostHogClientForTests(mockClient) {
  clientInstance = mockClient;
  initialized = true;
  emittedInsertIds.clear();
}

export function __resetPostHogForTests() {
  clientInstance = null;
  initialized = false;
  emittedInsertIds.clear();
}

function recordInsertId(insertId) {
  if (!insertId) return true;
  if (emittedInsertIds.has(insertId)) return false;
  if (emittedInsertIds.size >= MAX_INSERT_ID_CACHE) {
    const first = emittedInsertIds.values().next().value;
    if (first) emittedInsertIds.delete(first);
  }
  emittedInsertIds.add(insertId);
  return true;
}

export function captureEvent({
  distinctId,
  event,
  properties = {},
  insertId = null,
  timestamp = undefined,
}) {
  try {
    if (!distinctId || !event) return false;
    const client = getPostHogClient();
    if (!client) return false;

    if (insertId && !recordInsertId(insertId)) {
      return false;
    }

    const baseProps = {
      source: "backend_api",
      environment: getEnvironment(),
      app: properties.app || "melachow_customer",
    };

    const sanitized = sanitizeProperties({
      ...baseProps,
      ...properties,
    });

    if (insertId) {
      sanitized.$insert_id = String(insertId);
    }

    // Preserve PostHog special person-property directives ($set / $set_once) after sanitizing their values
    if (properties.$set && typeof properties.$set === "object") {
      const cleanSet = sanitizeProperties(properties.$set);
      if (Object.keys(cleanSet).length > 0) sanitized.$set = cleanSet;
    }
    if (properties.$set_once && typeof properties.$set_once === "object") {
      const cleanSetOnce = sanitizeProperties(properties.$set_once);
      if (Object.keys(cleanSetOnce).length > 0) sanitized.$set_once = cleanSetOnce;
    }

    client.capture({
      distinctId: String(distinctId),
      event,
      properties: sanitized,
      ...(timestamp ? { timestamp } : {}),
    });
    return true;
  } catch (err) {
    logger.warn({ event, err: err?.message }, "PostHog capture failed safely");
    return false;
  }
}

export function identifyUser({ distinctId, properties = {}, setOnce = {} }) {
  try {
    if (!distinctId) return false;
    const client = getPostHogClient();
    if (!client) return false;

    const cleanSet = sanitizeProperties({
      environment: getEnvironment(),
      ...properties,
    });
    const cleanSetOnce = sanitizeProperties(setOnce);

    client.identify({
      distinctId: String(distinctId),
      properties: {
        ...cleanSet,
        ...(Object.keys(cleanSetOnce).length > 0 ? { $set_once: cleanSetOnce } : {}),
      },
    });
    return true;
  } catch (err) {
    logger.warn({ err: err?.message }, "PostHog identify failed safely");
    return false;
  }
}

export async function shutdownPostHog() {
  if (!clientInstance) return;
  try {
    await clientInstance.shutdown();
  } catch (err) {
    logger.warn({ err: err?.message }, "PostHog graceful shutdown error");
  } finally {
    clientInstance = null;
    initialized = false;
  }
}

// ============================================================================
// DOMAIN ANALYTICS HELPERS (Authoritative Backend Emitters)
// ============================================================================

function buildOrderProperties(order = {}, extra = {}) {
  const inKobo = extra.inKobo ?? (order.moneyUnit === "kobo");
  const restaurantIds = extra.restaurantIds || resolveOrderRestaurantIds(order);
  const orderCode = extra.orderCode || order.orderId || order.orderCode || String(order._id || order.id || "");

  const subtotal = toNaira(extra.subtotal ?? order.subtotal, { inKobo });
  const deliveryFee = toNaira(extra.deliveryFee ?? order.deliveryFee, { inKobo });
  const serviceFee = toNaira(extra.serviceFee ?? order.serviceFee, { inKobo });
  const totalAmount = toNaira(extra.totalAmount ?? order.total, { inKobo });

  const discountAmount = toNaira(
    extra.discountAmount ?? order.appliedDiscount?.amount ?? 0,
    { inKobo: false }
  );
  const rewardCreditAmount = toNaira(
    extra.rewardCreditAmount ?? (order.rewardCreditKobo != null ? order.rewardCreditKobo : 0),
    { inKobo: extra.rewardCreditAmount == null && order.rewardCreditKobo != null }
  );

  const walletAmount = toNaira(
    extra.walletAmount ?? (order.walletAmount != null ? order.walletAmount : order.walletAmountKobo),
    { inKobo: extra.walletAmount == null && order.walletAmount == null && order.walletAmountKobo != null }
  );
  const paystackAmount = toNaira(
    extra.paystackAmount ??
      (order.paystackAmount != null
        ? order.paystackAmount
        : totalAmount != null && walletAmount != null
          ? Math.max(0, totalAmount - walletAmount)
          : undefined),
    { inKobo: false }
  );

  const paymentMethod = resolvePaymentMethod({
    paymentMethod: extra.paymentMethod,
    paymentReference: extra.paymentReference || order.paymentReference,
    useWallet: extra.useWallet,
    walletAmount,
    paystackAmount,
    total: totalAmount,
  });

  const usedWallet = Number(walletAmount || 0) > 0 || paymentMethod === "wallet" || paymentMethod === "wallet_paystack_split";
  const isPartialWallet = Number(walletAmount || 0) > 0 && Number(paystackAmount || 0) > 0;
  const hasPromotion = Boolean(
    (discountAmount && discountAmount > 0) ||
      (rewardCreditAmount && rewardCreditAmount > 0) ||
      order.freeDeliveryPromo?.eligible ||
      order.freeDeliveryPromo?.claimed ||
      order.vendorDeliveryPromo?.applied ||
      extra.hasPromotion
  );

  const itemsCount =
    extra.itemsCount ??
    (Array.isArray(order.items)
      ? order.items.reduce((sum, item) => sum + Math.max(1, Number(item?.quantity || 1)), 0)
      : undefined);

  return sanitizeProperties({
    order_id: orderCode,
    restaurant_id: restaurantIds[0],
    restaurant_ids: restaurantIds.length > 1 ? restaurantIds : undefined,
    restaurant_count: restaurantIds.length || undefined,
    order_subtotal: subtotal,
    delivery_fee: deliveryFee,
    service_fee: serviceFee,
    discount_amount: discountAmount,
    reward_credit_amount: rewardCreditAmount,
    total_amount: totalAmount,
    currency: "NGN",
    items_count: itemsCount,
    payment_method: paymentMethod,
    order_status: extra.orderStatus || order.orderStatus,
    payment_status: extra.paymentStatus || order.paymentStatus,
    wallet_amount: walletAmount,
    paystack_amount: paystackAmount,
    used_wallet: usedWallet,
    is_partial_wallet: isPartialWallet,
    has_promotion: hasPromotion,
    order_created_at: order.createdAt ? new Date(order.createdAt).toISOString() : undefined,
    ...extractCoarseDeliveryArea(extra.deliveryAddress || order.deliveryAddress),
    ...extra.additionalProperties,
  });
}

export function trackUserSignupCompleted({ userId, referralAttributed = false } = {}) {
  const distinctId = resolveCanonicalUserId(userId);
  if (!distinctId) return false;
  return captureEvent({
    distinctId,
    event: ANALYTICS_EVENTS.SIGNUP_COMPLETED,
    insertId: `signup_completed:${distinctId}`,
    properties: {
      referral_attributed: Boolean(referralAttributed),
      $set_once: {
        signup_completed_at: new Date().toISOString(),
        acquired_via_referral: Boolean(referralAttributed),
      },
      $set: {
        user_role: "customer",
      },
    },
  });
}

export function trackOrderCreated(order, context = {}) {
  const distinctId = resolveCanonicalUserId(context.userId || order);
  if (!distinctId) return false;
  const props = buildOrderProperties(order, context);
  const orderId = props.order_id;
  if (!orderId) return false;

  return captureEvent({
    distinctId,
    event: ANALYTICS_EVENTS.ORDER_CREATED,
    insertId: `order_created:${orderId}`,
    properties: {
      ...props,
      order_created_at: props.order_created_at || new Date().toISOString(),
    },
  });
}

export function trackPaymentInitiated({
  userId,
  order,
  paymentReference,
  paymentMethod,
  transactionAmount,
  walletAmount = 0,
  paystackAmount = 0,
  inKobo = false,
} = {}) {
  const distinctId = resolveCanonicalUserId(userId || order);
  if (!distinctId) return false;

  const orderId = order?.orderId || order?.orderCode || String(order?._id || order?.id || "");
  const walletNaira = toNaira(walletAmount, { inKobo }) || 0;
  const paystackNaira = toNaira(paystackAmount, { inKobo }) || 0;
  const amountNaira = toNaira(transactionAmount, { inKobo }) ?? Number((walletNaira + paystackNaira).toFixed(2));
  const resolvedMethod = resolvePaymentMethod({
    paymentMethod,
    paymentReference,
    walletAmount: walletNaira,
    paystackAmount: paystackNaira,
    total: amountNaira,
  });
  const isPartialWallet = walletNaira > 0 && paystackNaira > 0;

  return captureEvent({
    distinctId,
    event: ANALYTICS_EVENTS.PAYMENT_INITIATED,
    insertId: paymentReference ? `payment_initiated:${paymentReference}` : null,
    properties: {
      order_id: orderId || undefined,
      payment_attempt_id: paymentReference || undefined,
      payment_method: resolvedMethod,
      transaction_amount: amountNaira,
      wallet_amount: walletNaira,
      paystack_amount: paystackNaira,
      currency: "NGN",
      payment_status: "initiated",
      transaction_type: "order_payment",
      used_wallet: walletNaira > 0 || resolvedMethod === "wallet",
      is_partial_wallet: isPartialWallet,
      restaurant_id: resolveOrderRestaurantIds(order)[0],
    },
  });
}

export function trackPaymentVerified({
  userId,
  order,
  paymentReference,
  paymentMethod,
  transactionAmount,
  walletAmount = 0,
  paystackAmount = 0,
  verificationSource = "backend_verify",
  inKobo = false,
} = {}) {
  const distinctId = resolveCanonicalUserId(userId || order);
  if (!distinctId) return false;

  const orderId = order?.orderId || order?.orderCode || String(order?._id || order?.id || "");
  const walletNaira = toNaira(walletAmount, { inKobo }) || 0;
  const paystackNaira = toNaira(paystackAmount, { inKobo }) || 0;
  const amountNaira = toNaira(transactionAmount, { inKobo }) ?? Number((walletNaira + paystackNaira).toFixed(2));
  const resolvedMethod = resolvePaymentMethod({
    paymentMethod,
    paymentReference,
    walletAmount: walletNaira,
    paystackAmount: paystackNaira,
    total: amountNaira,
  });
  const isPartialWallet = walletNaira > 0 && paystackNaira > 0;
  const dedupeToken = paymentReference || orderId;

  return captureEvent({
    distinctId,
    event: ANALYTICS_EVENTS.PAYMENT_VERIFIED,
    insertId: dedupeToken ? `payment_verified:${dedupeToken}` : null,
    properties: {
      order_id: orderId || undefined,
      payment_attempt_id: paymentReference || undefined,
      payment_method: resolvedMethod,
      transaction_amount: amountNaira,
      wallet_amount: walletNaira,
      paystack_amount: paystackNaira,
      currency: "NGN",
      payment_status: "verified",
      transaction_type: "order_payment",
      verification_source: verificationSource,
      used_wallet: walletNaira > 0 || resolvedMethod === "wallet",
      is_partial_wallet: isPartialWallet,
      confirmed_payment_at: new Date().toISOString(),
      restaurant_id: resolveOrderRestaurantIds(order)[0],
    },
  });
}

export function trackPaymentFailed({
  userId,
  order,
  paymentReference,
  paymentMethod,
  transactionAmount,
  walletAmount = 0,
  paystackAmount = 0,
  failureStage = "verification",
  failureReasonCategory = "payment_failed",
  inKobo = false,
} = {}) {
  const distinctId = resolveCanonicalUserId(userId || order);
  if (!distinctId) return false;

  const orderId = order?.orderId || order?.orderCode || String(order?._id || order?.id || "");
  const walletNaira = toNaira(walletAmount, { inKobo }) || 0;
  const paystackNaira = toNaira(paystackAmount, { inKobo }) || 0;
  const amountNaira = toNaira(transactionAmount, { inKobo });
  const resolvedMethod = resolvePaymentMethod({
    paymentMethod,
    paymentReference,
    walletAmount: walletNaira,
    paystackAmount: paystackNaira,
    total: amountNaira,
  });

  return captureEvent({
    distinctId,
    event: ANALYTICS_EVENTS.PAYMENT_FAILED,
    properties: {
      order_id: orderId || undefined,
      payment_attempt_id: paymentReference || undefined,
      payment_method: resolvedMethod,
      transaction_amount: amountNaira,
      wallet_amount: walletNaira > 0 ? walletNaira : undefined,
      paystack_amount: paystackNaira > 0 ? paystackNaira : undefined,
      currency: "NGN",
      payment_status: "failed",
      transaction_type: "order_payment",
      failure_stage: failureStage,
      failure_reason_category: failureReasonCategory,
      used_wallet: walletNaira > 0 || resolvedMethod === "wallet",
      is_partial_wallet: walletNaira > 0 && paystackNaira > 0,
      restaurant_id: resolveOrderRestaurantIds(order)[0],
    },
  });
}

export function trackWalletPaymentUsed({
  userId,
  order,
  paymentReference,
  walletAmount,
  paystackAmount = 0,
  totalAmount,
  inKobo = false,
} = {}) {
  const distinctId = resolveCanonicalUserId(userId || order);
  if (!distinctId) return false;

  const walletNaira = toNaira(walletAmount, { inKobo }) || 0;
  if (walletNaira <= 0) return false;

  const paystackNaira = toNaira(paystackAmount, { inKobo }) || 0;
  const totalNaira = toNaira(totalAmount, { inKobo }) ?? Number((walletNaira + paystackNaira).toFixed(2));
  const isPartial = paystackNaira > 0;
  const orderId = order?.orderId || order?.orderCode || String(order?._id || order?.id || "");
  const dedupeToken = paymentReference || orderId;

  const baseProps = {
    order_id: orderId || undefined,
    payment_attempt_id: paymentReference || undefined,
    payment_method: isPartial ? "wallet_paystack_split" : "wallet",
    wallet_payment_type: isPartial ? "partial_wallet" : "full_wallet",
    wallet_debit_status: "completed",
    transaction_amount: walletNaira,
    wallet_amount: walletNaira,
    paystack_amount: paystackNaira,
    total_amount: totalNaira,
    currency: "NGN",
    payment_status: "paid",
    transaction_type: "order_payment",
    used_wallet: true,
    is_partial_wallet: isPartial,
    restaurant_id: resolveOrderRestaurantIds(order)[0],
  };

  captureEvent({
    distinctId,
    event: ANALYTICS_EVENTS.WALLET_PAYMENT_USED,
    insertId: dedupeToken ? `wallet_payment_used:${dedupeToken}` : null,
    properties: baseProps,
  });

  if (isPartial) {
    captureEvent({
      distinctId,
      event: ANALYTICS_EVENTS.PARTIAL_WALLET_PAYMENT_USED,
      insertId: dedupeToken ? `partial_wallet_payment_used:${dedupeToken}` : null,
      properties: baseProps,
    });
  }

  return true;
}

export function trackOrderPaymentConfirmed(order, context = {}) {
  const distinctId = resolveCanonicalUserId(context.userId || order);
  if (!distinctId) return false;

  const props = buildOrderProperties(order, {
    ...context,
    paymentStatus: "paid",
  });
  const orderId = props.order_id;
  if (!orderId) return false;

  const nowIso = new Date().toISOString();

  // Also emit payment_verified & wallet_payment_used cleanly if caller delegates full confirmation here
  if (context.emitPaymentEvents !== false) {
    trackPaymentVerified({
      userId: distinctId,
      order,
      paymentReference: context.paymentReference || order?.paymentReference,
      paymentMethod: props.payment_method,
      transactionAmount: props.total_amount,
      walletAmount: props.wallet_amount || 0,
      paystackAmount: props.paystack_amount || 0,
      verificationSource: context.verificationSource || "backend_fulfillment",
      inKobo: false,
    });

    if (Number(props.wallet_amount || 0) > 0) {
      trackWalletPaymentUsed({
        userId: distinctId,
        order,
        paymentReference: context.paymentReference || order?.paymentReference,
        walletAmount: props.wallet_amount,
        paystackAmount: props.paystack_amount || 0,
        totalAmount: props.total_amount,
        inKobo: false,
      });
    }
  }

  return captureEvent({
    distinctId,
    event: ANALYTICS_EVENTS.ORDER_PAYMENT_CONFIRMED,
    insertId: `order_payment_confirmed:${orderId}`,
    properties: {
      ...props,
      confirmed_payment_at: nowIso,
      verification_source: context.verificationSource || "backend_fulfillment",
      $set_once: {
        first_paid_order_at: nowIso,
        first_paid_order_id: orderId,
        first_paid_restaurant_id: props.restaurant_id,
      },
      $set: {
        last_paid_order_at: nowIso,
        last_paid_restaurant_id: props.restaurant_id,
        delivery_city: props.delivery_city,
        delivery_state: props.delivery_state,
      },
    },
  });
}

const ORDER_STATUS_TO_EVENT = Object.freeze({
  accepted: ANALYTICS_EVENTS.ORDER_ACCEPTED,
  preparing: ANALYTICS_EVENTS.ORDER_PREPARATION_STARTED,
  ready_for_pickup: ANALYTICS_EVENTS.ORDER_READY_FOR_PICKUP,
  ready: ANALYTICS_EVENTS.ORDER_READY_FOR_PICKUP,
  out_for_delivery: ANALYTICS_EVENTS.ORDER_PICKED_UP,
  picked_up: ANALYTICS_EVENTS.ORDER_PICKED_UP,
  delivered: ANALYTICS_EVENTS.ORDER_DELIVERED,
  completed: ANALYTICS_EVENTS.ORDER_DELIVERED,
  cancelled: ANALYTICS_EVENTS.ORDER_CANCELLED,
});

const VENDOR_STATUS_TO_EVENT = Object.freeze({
  accepted: ANALYTICS_EVENTS.VENDOR_ORDER_ACCEPTED,
  preparing: ANALYTICS_EVENTS.VENDOR_ORDER_MARKED_PREPARING,
  ready_for_pickup: ANALYTICS_EVENTS.VENDOR_ORDER_MARKED_READY,
  ready: ANALYTICS_EVENTS.VENDOR_ORDER_MARKED_READY,
  cancelled: ANALYTICS_EVENTS.VENDOR_ORDER_CANCELLED,
});

export function trackOrderStatusTransition({
  userId,
  order = {},
  newStatus,
  previousStatus,
  actor = "system",
  cancellationReasonCategory,
  restaurantId,
  vendorOrderId,
  inKobo = false,
} = {}) {
  const normalizedStatus = String(newStatus || "").trim().toLowerCase();
  const normalizedPrev = String(previousStatus || "").trim().toLowerCase();
  if (!normalizedStatus || normalizedStatus === normalizedPrev) return false;

  const eventName = ORDER_STATUS_TO_EVENT[normalizedStatus];
  if (!eventName) return false;

  const distinctId = resolveCanonicalUserId(userId || order);
  const props = buildOrderProperties(order, {
    inKobo,
    orderStatus: normalizedStatus,
    restaurantIds: restaurantId ? [String(restaurantId)] : undefined,
  });
  const orderId = props.order_id;
  if (!orderId) return false;

  const nowIso = new Date().toISOString();
  const extraProps = {
    previous_status: normalizedPrev || undefined,
    actor,
    vendor_order_id: vendorOrderId ? String(vendorOrderId) : undefined,
  };

  if (eventName === ANALYTICS_EVENTS.ORDER_DELIVERED) {
    extraProps.delivered_at = nowIso;
    extraProps.$set_once = {
      first_order_date: nowIso,
      first_delivered_order_id: orderId,
      first_delivered_restaurant_id: props.restaurant_id,
    };
    extraProps.$set = {
      last_order_date: nowIso,
      last_delivered_order_id: orderId,
      last_delivered_restaurant_id: props.restaurant_id,
      delivery_city: props.delivery_city,
      delivery_state: props.delivery_state,
    };
  }

  if (eventName === ANALYTICS_EVENTS.ORDER_CANCELLED) {
    extraProps.cancelled_at = nowIso;
    extraProps.cancellation_reason_category = cancellationReasonCategory || `${actor}_cancel`;
    extraProps.cancelled_from_status = normalizedPrev || undefined;
    extraProps.was_paid = props.payment_status === "paid" || props.payment_status === "refunded";
  }

  let captured = false;
  if (distinctId) {
    captured = captureEvent({
      distinctId,
      event: eventName,
      insertId: `${eventName}:${orderId}`,
      properties: {
        ...props,
        ...extraProps,
      },
    });
  }

  // Scoped vendor operational event when vendor performs kitchen lifecycle transitions
  const vendorEventName = actor === "vendor" ? VENDOR_STATUS_TO_EVENT[normalizedStatus] : null;
  const resolvedVendorId = restaurantId || props.restaurant_id;
  if (vendorEventName && resolvedVendorId) {
    captureEvent({
      distinctId: `vendor:${resolvedVendorId}`,
      event: vendorEventName,
      insertId: `${vendorEventName}:${vendorOrderId || orderId}`,
      properties: {
        app: "melachow_vendor",
        restaurant_id: String(resolvedVendorId),
        order_id: orderId,
        vendor_order_id: vendorOrderId ? String(vendorOrderId) : undefined,
        previous_status: normalizedPrev || undefined,
        new_status: normalizedStatus,
        total_amount: props.total_amount,
      },
    });
  }

  return captured;
}

export function trackOrderRefunded({
  userId,
  order = {},
  refundAmount,
  reason = "refund",
  refundStatus = "completed",
  inKobo = false,
} = {}) {
  const distinctId = resolveCanonicalUserId(userId || order);
  if (!distinctId) return false;

  const props = buildOrderProperties(order, {
    inKobo,
    paymentStatus: "refunded",
  });
  const orderId = props.order_id;
  if (!orderId) return false;

  const amountNaira = toNaira(refundAmount, { inKobo }) ?? props.total_amount;
  const nowIso = new Date().toISOString();

  captureEvent({
    distinctId,
    event: ANALYTICS_EVENTS.PAYMENT_REFUNDED,
    insertId: `payment_refunded:${orderId}`,
    properties: {
      order_id: orderId,
      restaurant_id: props.restaurant_id,
      payment_method: props.payment_method,
      transaction_amount: amountNaira,
      currency: "NGN",
      payment_status: "refunded",
      refund_status: refundStatus,
      refund_reason_category: reason,
      transaction_type: "refund",
      refunded_at: nowIso,
    },
  });

  return captureEvent({
    distinctId,
    event: ANALYTICS_EVENTS.ORDER_REFUNDED,
    insertId: `order_refunded:${orderId}`,
    properties: {
      ...props,
      refund_amount: amountNaira,
      refund_status: refundStatus,
      refund_reason_category: reason,
      refunded_at: nowIso,
    },
  });
}

export { ANALYTICS_EVENTS };
