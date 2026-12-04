import prisma from "../../config/prisma.js";
import { koboToNaira } from "../../utils/moneyContract.js";
import { getPlatformConfig } from "../platformConfig.service.js";
import { trackOrderRefunded, trackPaymentFailed } from "../analytics/posthog.service.js";
import { ensurePaymentIntegritySchemaReady } from "./paymentIntegritySchema.js";

const toBigIntKobo = (amount) => BigInt(Math.round(Number(amount || 0)));

const nextInvoiceNumber = (type) => {
  const prefix = type === "wallet_funding" ? "MWF" : "MCO";
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
};

const orderSnapshot = (order) => {
  const totalKobo = Number(order?.total || 0);
  const walletAmountKobo = Math.max(0, Math.min(totalKobo, Number(order?.walletAmountKobo || 0)));
  return {
    orderId: order?.orderCode || order?.orderId || "",
    total: totalKobo,
    walletAmountKobo,
    paystackAmountKobo: Math.max(0, totalKobo - walletAmountKobo),
    subtotal: Number(order?.subtotal || 0),
    deliveryFee: Number(order?.deliveryFee || 0),
    serviceFee: Number(order?.serviceFee || 0),
    paymentStatus: order?.paymentStatus || "",
    orderStatus: order?.orderStatus || "",
    moneyUnit: "kobo",
  };
};

const providerSnapshot = (payData) => ({
  id: payData?.id ? String(payData.id) : null,
  reference: payData?.reference || "",
  status: payData?.status || "",
  amount: payData?.amount || 0,
  fees: payData?.fees ?? null,
  currency: payData?.currency || "",
  channel: payData?.channel || null,
  gateway_response: payData?.gateway_response || "",
  paid_at: payData?.paid_at || null,
});

const sanitizeWebhookPayload = (event = {}) => {
  const data = event?.data && typeof event.data === "object" ? event.data : {};
  return {
    event: event?.event || "",
    providerEventId: data?.id ? String(data.id) : event?.id ? String(event.id) : null,
    reference: data?.reference || data?.transaction_reference || null,
    status: data?.status || null,
    amount: data?.amount ?? null,
    fees: data?.fees ?? null,
    currency: data?.currency || null,
    channel: data?.channel || null,
    gateway_response: data?.gateway_response || null,
    paid_at: data?.paid_at || null,
    metadataType: data?.metadata?.type || null,
    orderId: data?.metadata?.orderId || null,
    paymentMode: data?.metadata?.paymentMode || null,
  };
};

const appendEvent = (events, { type, message, metadata }) => [
  ...(Array.isArray(events) ? events : []),
  {
    type: type || "payment_event",
    message: message || "",
    metadata: metadata || {},
    at: new Date().toISOString(),
  },
];

const paymentAttemptInclude = {
  order: {
    select: {
      id: true,
      legacyMongoId: true,
      orderCode: true,
      total: true,
      walletAmountKobo: true,
      subtotal: true,
      deliveryFee: true,
      serviceFee: true,
      paymentStatus: true,
      orderStatus: true,
    },
  },
  user: { select: { legacyMongoId: true } },
};

const paidFulfillmentInclude = {
  user: {
    select: {
      legacyMongoId: true,
      firstname: true,
      lastname: true,
      fullName: true,
      email: true,
      phone: true,
    },
  },
  items: true,
  vendorOrders: {
    include: {
      restaurant: { select: { legacyMongoId: true, storeName: true } },
    },
  },
  vendorDeliveryFees: {
    include: {
      restaurant: { select: { legacyMongoId: true, storeName: true } },
    },
  },
};

const customerFromPostgres = (user, fallback = {}) => ({
  name: user?.fullName || `${user?.firstname || ""} ${user?.lastname || ""}`.trim() || fallback.name || "Customer",
  email: user?.email || fallback.email || "",
  phone: user?.phone || fallback.phone || "",
});

const orderInvoiceLines = (order) => {
  const lines = (order.items || []).map((item) => {
    const quantity = Number(item.quantity || 1);
    const unitAmount = Number(item.price || 0);
    return {
      label: item.name || item.portionLabel || "Order item",
      quantity,
      unitAmount,
      amount: unitAmount * quantity,
    };
  });

  if (Number(order.deliveryFee || 0) > 0) {
    lines.push({ label: "Delivery fee", quantity: 1, unitAmount: order.deliveryFee, amount: order.deliveryFee });
  }
  if (Number(order.serviceFee || 0) > 0) {
    lines.push({ label: "Service fee", quantity: 1, unitAmount: order.serviceFee, amount: order.serviceFee });
  }

  return lines;
};

const paymentAttemptShape = (attempt) => {
  if (!attempt) return null;

  return {
    _id: attempt.legacyMongoId || attempt.id,
    id: attempt.id,
    reference: attempt.reference,
    provider: attempt.provider,
    orderId: attempt.order?.legacyMongoId || attempt.orderId,
    orderCode: attempt.orderCode,
    userId: attempt.user?.legacyMongoId || attempt.userId,
    status: attempt.status,
    expectedAmount: Number(attempt.expectedAmount || 0),
    expectedAmountKobo: Number(attempt.expectedAmountKobo || 0),
    paidAmount: Number(attempt.paidAmount || 0),
    paidAmountKobo: Number(attempt.paidAmountKobo || 0),
    currency: attempt.currency,
    providerStatus: attempt.providerStatus,
    gatewayResponse: attempt.gatewayResponse,
    authorizationUrl: attempt.authorizationUrl,
    accessCode: attempt.accessCode,
    failureReason: attempt.failureReason,
    recoveryState: attempt.recoveryState,
    orderSnapshot: attempt.orderSnapshot || {},
    cartSnapshot: attempt.cartSnapshot || {},
    providerPayload: attempt.providerPayload || {},
    events: attempt.events || [],
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt,
  };
};

const postgresOrderShape = (order) => {
  const totalKobo = Number(order?.total || 0);
  const walletAmountKobo = Math.max(0, Math.min(totalKobo, Number(order?.walletAmountKobo || 0)));
  return {
    _id: order?.legacyMongoId || order?.id,
    id: order?.id,
    orderId: order?.orderCode,
    orderCode: order?.orderCode,
    userId: order?.user?.legacyMongoId || order?.userId,
    paymentReference: order?.paymentReference,
    paymentStatus: order?.paymentStatus,
    orderStatus: order?.orderStatus,
    total: koboToNaira(totalKobo),
    walletAmount: koboToNaira(walletAmountKobo),
    paystackAmount: koboToNaira(Math.max(0, totalKobo - walletAmountKobo)),
    subtotal: koboToNaira(order?.subtotal),
    deliveryFee: koboToNaira(order?.deliveryFee),
    serviceFee: koboToNaira(order?.serviceFee),
    moneyUnit: "naira",
    deliveryAddress: order?.deliveryAddress,
    phone: order?.phone,
    createdAt: order?.createdAt,
    updatedAt: order?.updatedAt,
  };
};

const paidNotificationContext = (order) => ({
  userId: order?.user?.legacyMongoId || order?.userId,
  customerName: order?.user?.fullName || `${order?.user?.firstname || ""} ${order?.user?.lastname || ""}`.trim() || "a customer",
  phone: order?.phone || order?.user?.phone || "",
  deliveryAddress: order?.deliveryAddress || null,
  location: order?.deliveryAddress?.addressLine || order?.deliveryAddress?.address || "specified location",
  vendors: (order?.vendorOrders || []).map((vendorOrder) => ({
    vendorId: vendorOrder.restaurant?.legacyMongoId || vendorOrder.restaurantId,
    vendorUuid: vendorOrder.restaurantId,
    vendorOrderId: vendorOrder.legacyMongoId || vendorOrder.id,
    restaurantName: vendorOrder.restaurant?.storeName || "Restaurant",
    items: (order?.items || []).filter((item) => item.restaurantId === vendorOrder.restaurantId),
  })),
  totalKobo: Number(order?.total || 0),
});

export async function dispatchFulfilledOrderNotifications(fulfillment) {
  if (!fulfillment || fulfillment.idempotent || !fulfillment.notificationContext || !fulfillment.order) {
    return;
  }

  const context = fulfillment.notificationContext;
  const [{ sendOrderNotification, sendVendorNotification, notifyAdmins, sendSuperAdminOrderEmail }, { emitNewOrderToRestaurant }] = await Promise.all([
    import("../notification.service.js"),
    import("../../socket/events/orderEvents.js"),
  ]);

  const notificationTasks = [
    sendOrderNotification(context.userId, fulfillment.order.orderId, "pending", {
      orderDatabaseId: fulfillment.order._id,
      orderId: fulfillment.order.orderId,
    }),
  ];

  for (const vendor of context.vendors || []) {
    notificationTasks.push(
      sendVendorNotification(vendor.vendorId, fulfillment.order.orderId, "vendor_new_order", {
        orderId: fulfillment.order.orderId,
        orderDatabaseId: vendor.vendorOrderId,
        customerName: context.customerName,
        location: context.location,
        restaurantName: vendor.restaurantName,
        items: vendor.items,
        totalAmount: context.totalKobo / 100,
      })
    );

    const targetRoomIds = [...new Set([vendor.vendorId, vendor.vendorUuid].filter(Boolean).map(String))];
    for (const targetRestaurantId of targetRoomIds) {
      try {
        emitNewOrderToRestaurant({
          _id: fulfillment.order._id,
          orderId: fulfillment.order.orderId,
          orderNumber: fulfillment.order.orderId,
          vendorOrderId: vendor.vendorOrderId,
          restaurantId: targetRestaurantId,
          customerName: context.customerName,
          phone: context.phone,
          deliveryAddress: context.deliveryAddress || {
            name: context.customerName,
            address: context.location,
          },
          items: vendor.items || [],
          totalAmount: context.totalKobo / 100,
          total: context.totalKobo / 100,
        });
      } catch (socketError) {
        console.error("Vendor real-time new_order emission failed:", socketError.message);
      }
    }
  }

  const restaurantNames = (context.vendors || [])
    .map((v) => v.restaurantName)
    .filter(Boolean)
    .join(", ");

  const emailOrderItems = (context.vendors || []).flatMap((v) =>
    (v.items || []).map((item) => ({
      name: item.name || item.variant?.name || "Food Item",
      quantity: item.quantity || 1,
      price: koboToNaira(item.price),
      restaurantId: item.restaurantId || v.vendorUuid,
    }))
  );

  notificationTasks.push(
    notifyAdmins("system", {
      orderId: fulfillment.order.orderId,
      orderDatabaseId: fulfillment.order._id,
      message: `New paid order #${fulfillment.order.orderId} is awaiting vendor acceptance.`,
      url: `/admin/orders/${fulfillment.order._id}`,
    }),
    sendSuperAdminOrderEmail(
      {
        ...fulfillment.order,
        customerName: context.customerName,
        phone: context.phone || fulfillment.order.phone,
        deliveryAddress: context.deliveryAddress || fulfillment.order.deliveryAddress,
        total: koboToNaira(context.totalKobo),
        items: emailOrderItems,
      },
      restaurantNames
    )
  );

  const results = await Promise.allSettled(notificationTasks);
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length) {
    console.error("Postgres paid-order notification fan-out failures:", failures.map((failure) => failure.reason?.message));
  }
}

export const postgresPaymentRepository = {
  async findOrderByPaymentReference(reference) {
    if (!reference) return null;

    const order = await prisma.order.findUnique({
      where: { paymentReference: reference },
      include: {
        user: { select: { legacyMongoId: true } },
      },
    });

    return order;
  },

  async findPaymentAttemptByReference(reference) {
    if (!reference) return null;
    await ensurePaymentIntegritySchemaReady();
    return prisma.paymentAttempt.findUnique({
      where: { reference: String(reference) },
      include: paymentAttemptInclude,
    });
  },

  async recordOrCheckWebhookEvent({
    eventKey,
    eventType,
    providerEventId = null,
    reference = null,
    payload = {},
    signatureValid = true,
  }) {
    if (!eventKey) return { alreadyProcessed: false, record: null };
    await ensurePaymentIntegritySchemaReady();
    const sanitized = sanitizeWebhookPayload(payload);

    try {
      const created = await prisma.paymentWebhookEvent.create({
        data: {
          eventKey: String(eventKey),
          provider: "paystack",
          eventType: String(eventType || "unknown"),
          providerEventId: providerEventId ? String(providerEventId) : null,
          reference: reference ? String(reference) : null,
          signatureValid: Boolean(signatureValid),
          processingStatus: signatureValid ? "received" : "failed",
          lastError: signatureValid ? null : "Invalid Paystack HMAC signature",
          attemptCount: 1,
          payloadSanitized: sanitized,
        },
      });
      return { alreadyProcessed: false, record: created };
    } catch (error) {
      if (error?.code !== "P2002") throw error;
      const existing = await prisma.paymentWebhookEvent.findUnique({
        where: { eventKey: String(eventKey) },
      });
      if (!existing) return { alreadyProcessed: false, record: null };
      const updated = await prisma.paymentWebhookEvent.update({
        where: { id: existing.id },
        data: { attemptCount: { increment: 1 } },
      });
      return {
        alreadyProcessed: existing.processingStatus === "processed",
        record: updated,
      };
    }
  },

  async completeWebhookEvent({ eventKey, processingStatus, lastError = null }) {
    if (!eventKey) return null;
    try {
      return await prisma.paymentWebhookEvent.update({
        where: { eventKey: String(eventKey) },
        data: {
          processingStatus: String(processingStatus || "processed"),
          lastError: lastError ? String(lastError).slice(0, 1000) : null,
          ...(processingStatus === "processed" ? { processedAt: new Date() } : {}),
        },
      });
    } catch {
      return null;
    }
  },

  shapeOrder(order) {
    return postgresOrderShape(order);
  },

  async initializeOrderPaymentReference({
    orderId,
    reference,
    cartSnapshot = null,
  }) {
    if (!orderId) throw new Error("Order ID is required");
    if (!reference) throw new Error("Payment reference is required");
    await ensurePaymentIntegritySchemaReady();

    return prisma.$transaction(async (tx) => {
      const order = await tx.order.update({
        where: { id: orderId },
        data: { paymentReference: reference },
        select: {
          id: true,
          userId: true,
          orderCode: true,
          total: true,
          walletAmountKobo: true,
          subtotal: true,
          deliveryFee: true,
          serviceFee: true,
          paymentStatus: true,
          orderStatus: true,
        },
      });

      const totalKobo = Number(order.total || 0);
      const walletAmountKobo = Math.max(0, Math.min(totalKobo, Number(order.walletAmountKobo || 0)));
      const expectedPaystackKobo = Math.max(0, totalKobo - walletAmountKobo);
      const isWalletOnly = String(reference).startsWith("WALLET_") || expectedPaystackKobo === 0;
      const attemptExpectedKobo = isWalletOnly ? totalKobo : expectedPaystackKobo;

      const existingAttempt = await tx.paymentAttempt.findUnique({
        where: { reference },
        select: { events: true },
      });

      const attempt = await tx.paymentAttempt.upsert({
        where: { reference },
        create: {
          reference,
          provider: isWalletOnly ? "wallet" : "paystack",
          transactionType: walletAmountKobo > 0 && expectedPaystackKobo > 0 ? "split_order_payment" : "order_payment",
          paymentMethod: isWalletOnly ? "wallet" : (walletAmountKobo > 0 ? "wallet_paystack_split" : "paystack"),
          orderId: order.id,
          orderCode: order.orderCode,
          userId: order.userId,
          status: "initialized",
          recoveryState: "awaiting_verification",
          expectedAmount: toBigIntKobo(attemptExpectedKobo),
          expectedAmountKobo: toBigIntKobo(attemptExpectedKobo),
          orderSnapshot: orderSnapshot(order),
          cartSnapshot: cartSnapshot || {},
          events: appendEvent([], {
            type: "payment_initialized",
            message: walletAmountKobo > 0 && expectedPaystackKobo > 0
              ? `Split payment initialized: ₦${walletAmountKobo / 100} wallet + ₦${expectedPaystackKobo / 100} Paystack`
              : "Payment reference created before Paystack redirect",
            metadata: { moneyUnit: "kobo", walletAmountKobo, paystackAmountKobo: expectedPaystackKobo },
          }),
        },
        update: {
          orderId: order.id,
          orderCode: order.orderCode,
          userId: order.userId,
          provider: isWalletOnly ? "wallet" : "paystack",
          transactionType: walletAmountKobo > 0 && expectedPaystackKobo > 0 ? "split_order_payment" : "order_payment",
          paymentMethod: isWalletOnly ? "wallet" : (walletAmountKobo > 0 ? "wallet_paystack_split" : "paystack"),
          status: "initialized",
          recoveryState: "awaiting_verification",
          expectedAmount: toBigIntKobo(attemptExpectedKobo),
          expectedAmountKobo: toBigIntKobo(attemptExpectedKobo),
          orderSnapshot: orderSnapshot(order),
          cartSnapshot: cartSnapshot || {},
          events: appendEvent(existingAttempt?.events, {
            type: "payment_initialized",
            message: walletAmountKobo > 0 && expectedPaystackKobo > 0
              ? `Split payment initialized: ₦${walletAmountKobo / 100} wallet + ₦${expectedPaystackKobo / 100} Paystack`
              : "Payment reference created before Paystack redirect",
            metadata: { moneyUnit: "kobo", walletAmountKobo, paystackAmountKobo: expectedPaystackKobo },
          }),
        },
        include: paymentAttemptInclude,
      });

      return {
        order: { ...order, paymentReference: reference },
        attempt: paymentAttemptShape(attempt),
      };
    });
  },

  async recordProviderInitialized({
    reference,
    authorizationUrl = "",
    accessCode = "",
    providerPayload = null,
  }) {
    const existingAttempt = await prisma.paymentAttempt.findUnique({
      where: { reference },
      select: { events: true },
    });

    const attempt = await prisma.paymentAttempt.update({
      where: { reference },
      data: {
        status: "pending",
        recoveryState: "awaiting_verification",
        authorizationUrl,
        accessCode,
        providerPayload: providerPayload || {},
        events: appendEvent(existingAttempt?.events, {
          type: "payment_provider_initialized",
          message: "Paystack authorization URL generated",
          metadata: {
            authorizationUrl,
            accessCode,
          },
        }),
      },
      include: paymentAttemptInclude,
    });

    return paymentAttemptShape(attempt);
  },

  async recordInitializationFailed({
    reference,
    message,
    metadata = {},
  }) {
    if (!reference) return null;
    await ensurePaymentIntegritySchemaReady();

    const existingAttempt = await prisma.paymentAttempt.findUnique({
      where: { reference },
      select: { events: true },
    });

    const attempt = await prisma.paymentAttempt.update({
      where: { reference },
      data: {
        status: "failed",
        recoveryState: "review",
        failureReason: message || "Payment initialization failed",
        events: appendEvent(existingAttempt?.events, {
          type: "payment_initialization_failed",
          message: message || "Payment initialization failed",
          metadata,
        }),
      },
      include: paymentAttemptInclude,
    });

    return paymentAttemptShape(attempt);
  },

  async recordPaymentAttemptEvent({
    reference,
    order = null,
    status,
    recoveryState,
    type,
    message,
    metadata = {},
    payData = null,
    cartSnapshot = null,
    authorizationUrl = "",
    accessCode = "",
  }) {
    if (!reference) return null;
    await ensurePaymentIntegritySchemaReady();

    const existingAttempt = await prisma.paymentAttempt.findUnique({
      where: { reference },
      select: { events: true, verifiedAt: true },
    });

    const totalKobo = Number(order?.total || 0);
    const walletAmountKobo = Math.max(0, Math.min(totalKobo, Number(order?.walletAmountKobo || 0)));
    const isWalletOnly = String(reference).startsWith("WALLET_");
    const isWalletFunding = String(reference).startsWith("W_FUND_") || payData?.metadata?.type === "wallet_funding";
    const expectedNumKobo = order
      ? (isWalletOnly ? totalKobo : Math.max(0, totalKobo - walletAmountKobo))
      : 0;
    const expectedKobo = toBigIntKobo(expectedNumKobo);
    const paidKobo = toBigIntKobo(payData?.amount || 0);
    const transactionType = isWalletFunding
      ? "wallet_funding"
      : (walletAmountKobo > 0 && !isWalletOnly ? "split_order_payment" : "order_payment");
    const paymentMethod = isWalletOnly
      ? "wallet"
      : (walletAmountKobo > 0 && !isWalletFunding ? "wallet_paystack_split" : "paystack");
    const providerRef = payData?.id ? String(payData.id) : undefined;
    const verifiedAt = type === "payment_verified" && !existingAttempt?.verifiedAt ? new Date() : undefined;

    const attempt = await prisma.paymentAttempt.upsert({
      where: { reference },
      create: {
        reference,
        provider: isWalletOnly ? "wallet" : "paystack",
        providerReference: providerRef || null,
        transactionType,
        paymentMethod,
        orderId: order?.id || null,
        orderCode: order?.orderCode || order?.orderId || "",
        userId: order?.userId || null,
        status: status || "initialized",
        recoveryState: recoveryState || "awaiting_verification",
        verifiedAt: verifiedAt || null,
        expectedAmount: expectedKobo,
        expectedAmountKobo: expectedKobo,
        paidAmount: paidKobo,
        paidAmountKobo: paidKobo,
        currency: payData?.currency || "NGN",
        providerStatus: payData?.status || "",
        gatewayResponse: payData?.gateway_response || "",
        authorizationUrl,
        accessCode,
        orderSnapshot: order ? orderSnapshot(order) : {},
        cartSnapshot: cartSnapshot || {},
        providerPayload: payData ? providerSnapshot(payData) : {},
        events: appendEvent([], { type, message, metadata }),
      },
      update: {
        ...(order
          ? {
              orderId: order.id,
              orderCode: order.orderCode || order.orderId || "",
              userId: order.userId || null,
              transactionType,
              paymentMethod,
              expectedAmount: expectedKobo,
              expectedAmountKobo: expectedKobo,
              orderSnapshot: orderSnapshot(order),
            }
          : {}),
        ...(providerRef ? { providerReference: providerRef } : {}),
        ...(verifiedAt ? { verifiedAt } : {}),
        ...(status ? { status } : {}),
        ...(recoveryState ? { recoveryState } : {}),
        ...(payData
          ? {
              paidAmount: paidKobo,
              paidAmountKobo: paidKobo,
              currency: payData.currency || "NGN",
              providerStatus: payData.status || "",
              gatewayResponse: payData.gateway_response || "",
              providerPayload: providerSnapshot(payData),
            }
          : {}),
        ...(cartSnapshot ? { cartSnapshot } : {}),
        ...(authorizationUrl ? { authorizationUrl } : {}),
        ...(accessCode ? { accessCode } : {}),
        events: appendEvent(existingAttempt?.events, { type, message, metadata }),
      },
      include: paymentAttemptInclude,
    });

    return paymentAttemptShape(attempt);
  },

  async hasProcessedWebhookEvent(reference, webhookEventKey) {
    if (!reference || !webhookEventKey) return false;

    const attempt = await prisma.paymentAttempt.findUnique({
      where: { reference },
      select: { events: true },
    });

    return Array.isArray(attempt?.events) && attempt.events.some((event) =>
      event?.metadata?.webhookEventKey === webhookEventKey &&
      event?.metadata?.webhookProcessed === true
    );
  },

  async markWebhookEventProcessed({
    reference,
    order = null,
    payData = null,
    eventType,
    webhookEventKey,
    providerEventId = null,
    message = "Paystack webhook processed",
  }) {
    return this.recordPaymentAttemptEvent({
      reference,
      order,
      payData,
      status: "success",
      recoveryState: "recovered",
      type: "paystack_webhook_processed",
      message,
      metadata: {
        eventType,
        providerEventId,
        webhookEventKey,
        webhookProcessed: true,
      },
    });
  },

  async validateSuccessfulPaymentForOrder(order, payData) {
    const reference = order?.paymentReference;
    if (!reference) throw new Error("Payment reference is required");

    if (!payData || payData.status !== "success") {
      await this.recordPaymentAttemptEvent({
        reference,
        order,
        payData,
        status: "failed",
        recoveryState: "failed",
        type: "payment_verify_failed",
        message: payData?.gateway_response || "Payment not successful on provider",
      });
      const error = new Error("Payment not successful");
      error.code = "PAYMENT_NOT_SUCCESSFUL";
      error.statusCode = 400;
      throw error;
    }

    if (payData.reference && reference && payData.reference !== reference) {
      await this.recordPaymentAttemptEvent({
        reference,
        order,
        payData,
        status: "provider_mismatch",
        recoveryState: "review",
        type: "payment_reference_mismatch",
        message: "Provider reference does not match local order reference",
        metadata: { localReference: reference, providerReference: payData.reference },
      });
      const error = new Error("Payment reference mismatch. Please contact support.");
      error.code = "PAYMENT_REFERENCE_MISMATCH";
      error.statusCode = 409;
      throw error;
    }

    const currency = String(payData.currency || "NGN").toUpperCase();
    if (currency !== "NGN") {
      await this.recordPaymentAttemptEvent({
        reference,
        order,
        payData,
        status: "currency_mismatch",
        recoveryState: "review",
        type: "payment_currency_mismatch",
        message: "Provider currency does not match platform currency",
        metadata: { expectedCurrency: "NGN", providerCurrency: currency },
      });
      const error = new Error("Payment currency mismatch. Please contact support.");
      error.code = "PAYMENT_CURRENCY_MISMATCH";
      error.statusCode = 409;
      throw error;
    }

    const totalKobo = Number(order.total || 0);
    const walletAmountKobo = Math.max(0, Math.min(totalKobo, Number(order.walletAmountKobo || 0)));
    const expectedKobo = Math.max(0, totalKobo - walletAmountKobo);
    const paidKobo = Number(payData.amount || 0);

    const rawFees = payData.fees !== undefined && payData.fees !== null ? payData.fees : payData.fees_split?.paystack;
    const feesKobo = rawFees !== undefined && rawFees !== null ? Number(rawFees) : null;
    const platformConfig = payData.metadata?.feeBearer ? null : await getPlatformConfig().catch(() => null);
    const feeBearer = payData.metadata?.feeBearer || platformConfig?.paystackFeeBearer || "customer";

    if (feesKobo === null) {
      await this.recordPaymentAttemptEvent({
        reference,
        order,
        payData,
        status: "amount_mismatch",
        recoveryState: "review",
        type: "payment_fees_data_missing",
        message: "Paystack verification payload is missing fees data; flagged for manual review",
        metadata: {
          expectedKobo,
          paidKobo,
          feeBearer,
          moneyUnit: "kobo",
        },
      });
      const error = new Error("Payment fee verification data missing. Flagged for manual review.");
      error.code = "PAYMENT_FEES_DATA_MISSING";
      error.statusCode = 409;
      throw error;
    }

    let isAmountValid = false;
    let expectedPaidKobo = expectedKobo;

    if (feeBearer === "customer") {
      expectedPaidKobo = expectedKobo + feesKobo;
      isAmountValid = paidKobo === expectedPaidKobo || paidKobo === expectedKobo;
    } else {
      expectedPaidKobo = expectedKobo;
      isAmountValid = paidKobo === expectedKobo;
    }

    if (!isAmountValid) {
      await this.recordPaymentAttemptEvent({
        reference,
        order,
        payData,
        status: "amount_mismatch",
        recoveryState: "review",
        type: "payment_amount_mismatch",
        message: `Provider amount mismatch under '${feeBearer}' fee bearer mode`,
        metadata: {
          feeBearerMode: feeBearer,
          expectedKobo,
          paidKobo,
          feesKobo,
          expectedPaidKobo,
          diffKobo: paidKobo - expectedPaidKobo,
          moneyUnit: "kobo",
        },
      });
      const error = new Error(
        `Payment amount mismatch (${feeBearer} fee mode). Expected ₦${(expectedPaidKobo / 100).toLocaleString()}, received ₦${(paidKobo / 100).toLocaleString()} (fees: ₦${(feesKobo / 100).toLocaleString()}). Please contact support.`
      );
      error.code = "PAYMENT_AMOUNT_MISMATCH";
      error.statusCode = 409;
      throw error;
    }

    await this.recordPaymentAttemptEvent({
      reference,
      order,
      payData,
      status: "success",
      recoveryState: "awaiting_verification",
      type: "payment_verified",
      message: `Provider payment verified under '${feeBearer}' fee bearer mode`,
      metadata: { expectedKobo, paidKobo, feesKobo, feeBearerMode: feeBearer, fulfillmentMigrated: false },
    });

    return { expectedKobo, paidKobo, feesKobo, feeBearerMode: feeBearer, paidAmount: paidKobo / 100 };
  },

  async markOrderPaymentFailed(order, payData = null) {
    // Guard: NEVER downgrade an already paid or refunded order on a stale/delayed failure response
    const updateRes = await prisma.order.updateMany({
      where: {
        id: order.id,
        paymentStatus: { notIn: ["paid", "refunded"] },
      },
      data: {
        paymentStatus: "failed",
        orderStatus: "failed",
      },
    });

    const updated = await prisma.order.findUnique({
      where: { id: order.id },
      include: {
        user: { select: { legacyMongoId: true } },
      },
    });

    if (updateRes.count > 0) {
      await prisma.vendorOrder.updateMany({
        where: { userOrderId: order.id, orderStatus: "pending" },
        data: { orderStatus: "failed", escrowAmount: 0 },
      });
    }

    await this.recordPaymentAttemptEvent({
      reference: order.paymentReference,
      order: updated,
      payData,
      status: updateRes.count > 0 ? "failed" : undefined,
      recoveryState: updateRes.count > 0 ? "failed" : undefined,
      type: "customer_payment_verify_failed",
      message: payData?.gateway_response || "Payment was not successful on provider",
    });

    return postgresOrderShape(updated);
  },

  async fulfillPaidOrder(reference, { walletPayment = false } = {}) {
    if (!reference) throw new Error("Payment reference is required");

    return prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { paymentReference: reference },
        include: paidFulfillmentInclude,
      });
      if (!order) {
        const error = new Error("Postgres order not found for payment reference");
        error.code = "POSTGRES_ORDER_NOT_FOUND";
        error.statusCode = 404;
        throw error;
      }

      if (order.paymentStatus === "paid") {
        return {
          order: postgresOrderShape(order),
          idempotent: true,
          notificationContext: paidNotificationContext(order),
          walletTransactions: [],
          creditedKobo: 0,
        };
      }

      if (order.paymentStatus === "failed" || order.paymentStatus === "refunded") {
        const error = new Error(`Cannot fulfill order with payment status ${order.paymentStatus}`);
        error.code = "POSTGRES_ORDER_NOT_FULFILLABLE";
        error.statusCode = 409;
        throw error;
      }

      let adminWallet = await tx.wallet.findFirst({
        where: { ownerModel: "Admin" },
        orderBy: { createdAt: "asc" },
      });
      if (!adminWallet) {
        const admin = await tx.admin.findFirst({
          where: { isActive: true },
          orderBy: { createdAt: "asc" },
          select: { id: true },
        });
        if (!admin) {
          const error = new Error("Admin wallet cannot be created because no active admin exists");
          error.code = "POSTGRES_ADMIN_WALLET_MISSING";
          error.statusCode = 409;
          throw error;
        }
        adminWallet = await tx.wallet.create({
          data: {
            ownerId: admin.id,
            ownerModel: "Admin",
            balance: 0,
            totalEarned: 0,
          },
        });
      }

      const updatedCount = await tx.order.updateMany({
        where: {
          id: order.id,
          paymentStatus: { notIn: ["paid", "failed", "refunded"] },
        },
        data: {
          paymentStatus: "paid",
          orderStatus: "pending",
          statusLog: appendEvent(order.statusLog, {
            type: "paid",
            message: "Payment verified; awaiting restaurant acceptance",
            metadata: { source: "postgres_payment_fulfillment" },
          }),
        },
      });

      if (!updatedCount.count) {
        const currentOrder = await tx.order.findUnique({
          where: { id: order.id },
          include: { user: { select: { legacyMongoId: true } } },
        });
        return {
          order: postgresOrderShape(currentOrder),
          idempotent: true,
          walletTransactions: [],
          creditedKobo: 0,
        };
      }

      const totalKobo = Number(order.total || 0);
      const orderWalletKobo = Math.max(0, Math.min(totalKobo, Number(order.walletAmountKobo || 0)));
      const walletDebitKobo = walletPayment ? (orderWalletKobo > 0 ? orderWalletKobo : totalKobo) : orderWalletKobo;
      const paystackPaidKobo = walletPayment ? 0 : Math.max(0, totalKobo - walletDebitKobo);
      const isSplitPayment = !walletPayment && walletDebitKobo > 0 && paystackPaidKobo > 0;

      if (walletDebitKobo > 0) {
        const customerWallet = await tx.wallet.findUnique({
          where: { ownerId_ownerModel: { ownerId: order.userId, ownerModel: "User" } },
        });
        if (!customerWallet) {
          if (isSplitPayment) {
            const error = new Error("Wallet not found during split payment fulfillment.");
            error.code = "SPLIT_WALLET_INSUFFICIENT";
            error.statusCode = 409;
            error.splitFallback = { orderId: order.id, userId: order.userId, orderCode: order.orderCode, paystackPaidKobo, reference };
            throw error;
          }
          const error = new Error("Wallet not found. Please fund your wallet first.");
          error.code = "POSTGRES_CUSTOMER_WALLET_MISSING";
          error.statusCode = 400;
          throw error;
        }
        const debited = await tx.wallet.updateMany({
          where: { id: customerWallet.id, balance: { gte: walletDebitKobo } },
          data: { balance: { decrement: walletDebitKobo } },
        });
        if (debited.count !== 1) {
          if (isSplitPayment) {
            const error = new Error(`Wallet balance changed before Paystack finished (available ₦${customerWallet.balance / 100}, needed ₦${walletDebitKobo / 100}).`);
            error.code = "SPLIT_WALLET_INSUFFICIENT";
            error.statusCode = 409;
            error.splitFallback = { orderId: order.id, userId: order.userId, orderCode: order.orderCode, paystackPaidKobo, reference };
            throw error;
          }
          const error = new Error(`Insufficient wallet balance (₦${customerWallet.balance / 100}) for total ₦${walletDebitKobo / 100}`);
          error.code = "POSTGRES_WALLET_INSUFFICIENT";
          error.statusCode = 400;
          throw error;
        }
        await tx.walletTransaction.create({
          data: {
            walletId: customerWallet.id,
            type: "debit",
            amount: walletDebitKobo,
            transactionType: "order_payment",
            orderId: order.id,
            reference,
            idempotencyKey: `order_wallet_debit:${order.id}`,
            description: isSplitPayment
              ? `Wallet portion (₦${(walletDebitKobo / 100).toLocaleString()}) for split-paid order ${order.orderCode}`
              : `Payment for order ${order.orderCode}`,
            metadata: {
              source: isSplitPayment ? "postgres_split_wallet_paystack_payment" : "postgres_wallet_order_payment",
              reference,
              walletAmountKobo: walletDebitKobo,
              paystackAmountKobo: paystackPaidKobo,
              orderTotalKobo: totalKobo,
            },
          },
        });
      }

      const walletTransactions = [];
      const transactionData = [];
      const metadataBase = {
        source: "postgres_payment_fulfillment",
        reference,
        legacyOrderId: order.legacyMongoId,
        orderCode: order.orderCode,
      };

      for (const vendorOrder of order.vendorOrders || []) {
        const escrowAmount = Number(vendorOrder.escrowAmount || 0);
        if (escrowAmount > 0) {
          transactionData.push({
            walletId: adminWallet.id,
            type: "credit",
            amount: escrowAmount,
            description: `Escrow: vendor food revenue held for Order ${order.orderCode}`,
            transactionType: "escrow_hold",
            orderId: order.id,
            reference,
            idempotencyKey: `order_escrow_hold:${vendorOrder.id}`,
            metadata: {
              ...metadataBase,
              vendorOrderId: vendorOrder.id,
              legacyVendorOrderId: vendorOrder.legacyMongoId,
              vendorId: vendorOrder.restaurantId,
              legacyVendorId: vendorOrder.restaurant?.legacyMongoId,
              vendorName: vendorOrder.restaurant?.storeName || "",
            },
          });
        }

        const commissionAmount = Number(vendorOrder.commission || 0);
        if (commissionAmount > 0) {
          transactionData.push({
            walletId: adminWallet.id,
            type: "credit",
            amount: commissionAmount,
            description: `Platform commission for Order ${order.orderCode}`,
            transactionType: "commission",
            orderId: order.id,
            reference,
            idempotencyKey: `order_commission:${vendorOrder.id}`,
            metadata: {
              ...metadataBase,
              vendorOrderId: vendorOrder.id,
              legacyVendorOrderId: vendorOrder.legacyMongoId,
              vendorId: vendorOrder.restaurantId,
              legacyVendorId: vendorOrder.restaurant?.legacyMongoId,
              vendorName: vendorOrder.restaurant?.storeName || "",
            },
          });
        }
      }

      for (const fee of order.vendorDeliveryFees || []) {
        const deliveryAmount = Number(fee.deliveryFee || 0);
        if (deliveryAmount <= 0) continue;
        transactionData.push({
          walletId: adminWallet.id,
          type: "credit",
          amount: deliveryAmount,
          description: `Delivery fee received - Order ${order.orderCode}`,
          transactionType: "delivery_fee",
          orderId: order.id,
          reference,
          idempotencyKey: `order_delivery_fee:${order.id}:${fee.restaurantId}`,
          metadata: {
            ...metadataBase,
            vendorId: fee.restaurantId,
            legacyVendorId: fee.restaurant?.legacyMongoId,
            vendorName: fee.restaurant?.storeName || "",
          },
        });
      }

      const serviceFee = Number(order.serviceFee || 0);
      if (serviceFee > 0) {
        transactionData.push({
          walletId: adminWallet.id,
          type: "credit",
          amount: serviceFee,
          description: `Service fee collected for Order ${order.orderCode}`,
          transactionType: "service_fee",
          orderId: order.id,
          reference,
          idempotencyKey: `order_service_fee:${order.id}`,
          metadata: metadataBase,
        });
      }

      const grossCreditsKobo = transactionData.reduce((sum, txRow) => sum + Number(txRow.amount || 0), 0);
      // If platform discounts or referral reward credits reduced the customer's total below
      // the gross escrow+commission+fees credited above, record a balancing platform subsidy
      // debit so adminWallet.balance and the ledger stay conserved against collected cash.
      const subsidyOffsetKobo = Math.max(0, grossCreditsKobo - totalKobo);
      if (subsidyOffsetKobo > 0) {
        transactionData.push({
          walletId: adminWallet.id,
          type: "debit",
          amount: subsidyOffsetKobo,
          description: `Platform discount/reward subsidy for Order ${order.orderCode}`,
          transactionType: "manual_debit",
          orderId: order.id,
          reference,
          idempotencyKey: `order_subsidy:${order.id}`,
          metadata: {
            ...metadataBase,
            rewardCreditKobo: Number(order.rewardCreditKobo || 0),
            grossCreditsKobo,
            orderTotalKobo: totalKobo,
          },
        });
      }

      const creditedKobo = grossCreditsKobo - subsidyOffsetKobo;
      if (transactionData.length > 0) {
        if (creditedKobo !== 0) {
          await tx.wallet.update({
            where: { id: adminWallet.id },
            data: { balance: { increment: creditedKobo } },
          });
        }

        for (const txRow of transactionData) {
          const created = await tx.walletTransaction.create({ data: txRow });
          walletTransactions.push({
            id: created.id,
            type: created.type,
            amount: created.amount,
            transactionType: created.transactionType,
          });
        }
      }

      let invoice = await tx.invoice.findFirst({
        where: { type: "order", orderId: order.id },
        select: { id: true, invoiceNumber: true, amount: true },
      });
      if (!invoice) {
        invoice = await tx.invoice.create({
          data: {
            invoiceNumber: nextInvoiceNumber("order"),
            userId: order.userId,
            type: "order",
            orderId: order.id,
            paymentReference: order.paymentReference || "",
            amount: toBigIntKobo(order.total),
            lines: orderInvoiceLines(order),
            metadata: {
              orderCode: order.orderCode,
              legacyOrderId: order.legacyMongoId,
              legacyUserId: order.user?.legacyMongoId,
              status: "paid",
              currency: "NGN",
              paymentMode: isSplitPayment ? "wallet_paystack_split" : walletPayment ? "wallet" : "paystack",
              walletAmountKobo: walletDebitKobo,
              paystackAmountKobo: paystackPaidKobo,
              subtotal: order.subtotal,
              deliveryFee: order.deliveryFee,
              serviceFee: order.serviceFee,
              paidAt: new Date().toISOString(),
              customer: customerFromPostgres(order.user, order.deliveryAddress),
              source: "postgres_payment_fulfillment",
            },
          },
          select: { id: true, invoiceNumber: true, amount: true },
        });
      }

      const existingAttempt = await tx.paymentAttempt.findUnique({
        where: { reference },
        select: { events: true, verifiedAt: true },
      });
      const now = new Date();
      await tx.paymentAttempt.update({
        where: { reference },
        data: {
          status: "recovered",
          recoveryState: "recovered",
          verifiedAt: existingAttempt?.verifiedAt || now,
          completedAt: now,
          events: appendEvent(existingAttempt?.events, {
            type: "order_fulfillment_created",
            message: "Postgres paid-order fulfillment created admin wallet credits and order invoice",
            metadata: { creditedKobo, walletTransactionCount: walletTransactions.length, invoiceNumber: invoice.invoiceNumber },
          }),
        },
      });

      const fulfilledOrder = await tx.order.findUnique({
        where: { id: order.id },
        include: { user: { select: { legacyMongoId: true } } },
      });

      return {
        order: postgresOrderShape(fulfilledOrder),
        idempotent: false,
        notificationContext: paidNotificationContext(order),
        walletTransactions,
        invoice: {
          id: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          amount: koboToNaira(invoice.amount),
        },
        creditedKobo,
      };
    }).catch(async (error) => {
      // Safety net for split payment: if Paystack already captured the remainder but the user's
      // wallet balance dropped concurrently before verification, safely credit the verified
      // Paystack amount into the customer's MelaChow Wallet so zero funds are stranded.
      if (error?.code === "SPLIT_WALLET_INSUFFICIENT" && error.splitFallback?.paystackPaidKobo > 0) {
        const { orderId, userId, orderCode, paystackPaidKobo, reference: ref } = error.splitFallback;
        const fallbackKey = `split_fallback_refund:${orderId}`;
        try {
          await prisma.$transaction(async (tx) => {
            const existingRefund = await tx.refund.findUnique({
              where: { idempotencyKey: fallbackKey },
              select: { id: true },
            });
            const existingWalletCredit = await tx.walletTransaction.findUnique({
              where: { idempotencyKey: fallbackKey },
              select: { id: true },
            });
            await tx.order.updateMany({
              where: { id: orderId, paymentStatus: { notIn: ["paid", "refunded"] } },
              data: { paymentStatus: "failed", orderStatus: "failed" },
            });
            await tx.vendorOrder.updateMany({
              where: { userOrderId: orderId, orderStatus: { notIn: ["delivered", "completed"] } },
              data: { orderStatus: "failed", escrowAmount: 0 },
            });
            if (!existingRefund && !existingWalletCredit) {
              const wallet = await tx.wallet.upsert({
                where: { ownerId_ownerModel: { ownerId: userId, ownerModel: "User" } },
                create: { ownerId: userId, ownerModel: "User", balance: paystackPaidKobo, totalEarned: 0 },
                update: { balance: { increment: paystackPaidKobo } },
              });
              await tx.walletTransaction.create({
                data: {
                  walletId: wallet.id,
                  type: "credit",
                  amount: paystackPaidKobo,
                  transactionType: "refund",
                  orderId,
                  reference: ref,
                  idempotencyKey: fallbackKey,
                  description: `Paystack payment (₦${(paystackPaidKobo / 100).toLocaleString()}) credited to wallet after wallet balance changed during split checkout for ${orderCode}`,
                  metadata: { source: "split_payment_wallet_insufficient_credit", reference: ref, paystackPaidKobo },
                },
              });
              await tx.refund.create({
                data: {
                  orderId,
                  userId,
                  amount: BigInt(paystackPaidKobo),
                  reason: "split_wallet_insufficient_credit",
                  status: "completed",
                  idempotencyKey: fallbackKey,
                  paymentReference: ref,
                  refundChannel: "wallet",
                  walletAmountKobo: BigInt(paystackPaidKobo),
                  externalAmountKobo: 0n,
                  reconciliationStatus: "reconciled",
                  reconciledAt: new Date(),
                  completedAt: new Date(),
                  metadata: { source: "split_payment_wallet_insufficient_credit", reference: ref, paystackPaidKobo },
                },
              });
            }
            const existingAttempt = await tx.paymentAttempt.findUnique({ where: { reference: ref }, select: { events: true } });
            if (existingAttempt) {
              await tx.paymentAttempt.update({
                where: { reference: ref },
                data: {
                  status: "refunded",
                  recoveryState: "refunded",
                  refundedAt: new Date(),
                  events: appendEvent(existingAttempt.events, {
                    type: "split_payment_paystack_credited_to_wallet",
                    message: `Wallet balance dropped before verification; credited ₦${paystackPaidKobo / 100} Paystack payment to customer wallet`,
                    metadata: { orderId, orderCode, paystackPaidKobo },
                  }),
                },
              });
            }
          }, { isolationLevel: "Serializable" });
        } catch (fallbackErr) {
          // Concurrent verify + webhook hitting unique idempotencyKey: first already credited safely
          if (fallbackErr?.code !== "P2002" && fallbackErr?.code !== "P2034") {
            throw fallbackErr;
          }
        }
        const safeError = new Error(
          `Your wallet balance changed before payment completed, so your ₦${(paystackPaidKobo / 100).toLocaleString()} Paystack payment has been credited to your MelaChow Wallet. Please place your order again.`
        );
        trackPaymentFailed({
          userId,
          order: { id: orderId, orderCode },
          paymentReference: ref,
          paymentMethod: "wallet_paystack_split",
          transactionAmount: paystackPaidKobo,
          paystackAmount: paystackPaidKobo,
          failureStage: "fulfillment",
          failureReasonCategory: "split_wallet_insufficient",
          inKobo: true,
        });
        trackOrderRefunded({
          userId,
          order: { id: orderId, orderCode },
          refundAmount: paystackPaidKobo,
          reason: "split_wallet_insufficient_credit",
          refundStatus: "completed",
          inKobo: true,
        });
        safeError.code = "SPLIT_WALLET_INSUFFICIENT_CREDITED";
        safeError.statusCode = 409;
        throw safeError;
      }
      throw error;
    });
  },
};
