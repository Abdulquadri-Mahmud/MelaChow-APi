import crypto from "crypto";
import axios from "axios";
import prisma from "../../config/prisma.js";
import logger from "../../config/logger.js";
import { postgresPaymentRepository, dispatchFulfilledOrderNotifications } from "../postgres/payment.repository.js";
import { walletRepository } from "../postgres/wallet.repository.js";
import { listPaystackTransactions } from "../paystackTransactions.service.js";
import { getPlatformConfig } from "../platformConfig.service.js";
import { ensurePaymentIntegritySchemaReady } from "../postgres/paymentIntegritySchema.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const RECONCILIATION_STATUSES = Object.freeze({
  UNRECONCILED: "unreconciled",
  PENDING_RECONCILIATION: "pending_reconciliation",
  RECONCILED: "reconciled",
  DISCREPANCY_DETECTED: "discrepancy_detected",
  REQUIRES_REVIEW: "requires_review",
  RESOLVED: "resolved",
  FAILED_RECONCILIATION: "failed_reconciliation",
});

export const DISCREPANCY_TYPES = Object.freeze({
  EXTERNAL_SUCCESS_INTERNAL_PENDING: "external_success_internal_pending",
  INTERNAL_SUCCESS_EXTERNAL_UNVERIFIED: "internal_success_external_unverified",
  AMOUNT_MISMATCH: "amount_mismatch",
  CURRENCY_MISMATCH: "currency_mismatch",
  REFERENCE_MISMATCH: "reference_mismatch",
  DUPLICATE_EXTERNAL_PAYMENT: "duplicate_external_payment",
  MISSING_INTERNAL_RECORD: "missing_internal_record",
  MISSING_EXTERNAL_PAYMENT: "missing_external_payment",
  WALLET_INCONSISTENCY: "wallet_inconsistency",
  REFUND_INCONSISTENCY: "refund_inconsistency",
  ORDER_PAYMENT_INCONSISTENCY: "order_payment_inconsistency",
  PARTIAL_PAYMENT_INCONSISTENCY: "partial_payment_inconsistency",
  VENDOR_SETTLEMENT_INCONSISTENCY: "vendor_settlement_inconsistency",
  DISPUTE_OPEN: "dispute_open",
});

export const ALLOWED_MANUAL_RESOLUTION_METHODS = new Set([
  "manual_reviewed",
  "manual_linked",
  "refund_confirmed",
  "external_confirmed",
  "dismissed_with_evidence",
]);

const PENDING_PAYSTACK_STATUSES = new Set(["ongoing", "pending", "processing", "queued"]);
const FAILED_PAYSTACK_STATUSES = new Set(["failed", "abandoned"]);

const toNumber = (val) => (typeof val === "bigint" ? Number(val) : Number(val || 0));
const toNaira = (kobo) => Number((toNumber(kobo) / 100).toFixed(2));
const nextRunCode = () =>
  `REC-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

const sanitizeProviderData = (payData) => {
  if (!payData || typeof payData !== "object") return null;
  return {
    id: payData.id ? String(payData.id) : null,
    reference: payData.reference || null,
    status: payData.status || null,
    amountKobo: payData.amount !== undefined && payData.amount !== null ? Number(payData.amount) : null,
    feesKobo: payData.fees !== undefined && payData.fees !== null ? Number(payData.fees) : null,
    currency: payData.currency || null,
    channel: payData.channel || null,
    gatewayResponse: payData.gateway_response || null,
    paidAt: payData.paid_at || null,
    createdAt: payData.created_at || null,
    metadataType: payData.metadata?.type || null,
    metadataOrderId: payData.metadata?.orderId || null,
    paymentMode: payData.metadata?.paymentMode || null,
  };
};

export const verifyWithPaystack = async (reference) => {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) {
    const err = new Error("PAYSTACK_SECRET_KEY is not configured");
    err.code = "PAYSTACK_NOT_CONFIGURED";
    err.isTransient = true;
    throw err;
  }

  try {
    const resp = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(String(reference))}`,
      {
        headers: { Authorization: `Bearer ${secret}` },
        timeout: 15000,
      }
    );
    return { found: true, data: resp.data?.data || null };
  } catch (error) {
    const status = error?.response?.status;
    const providerMessage = String(error?.response?.data?.message || error?.message || "");
    if (status === 404 || (status === 400 && /not found|could not find|invalid reference/i.test(providerMessage))) {
      return { found: false, data: null, providerMessage };
    }
    const wrapped = new Error(providerMessage || "Paystack verification unavailable");
    wrapped.code = error?.code || "PAYSTACK_UNAVAILABLE";
    wrapped.httpStatus = status || 503;
    wrapped.isTransient = true;
    throw wrapped;
  }
};

export const upsertDiscrepancy = async ({
  runId = null,
  fingerprint,
  entityType,
  entityId = null,
  reference = null,
  orderId = null,
  orderCode = null,
  userId = null,
  discrepancyType,
  severity = "medium",
  status = "requires_review",
  internalAmountKobo = null,
  externalAmountKobo = null,
  internalStatus = null,
  externalStatus = null,
  currency = "NGN",
  summary,
  details = {},
}) => {
  const now = new Date();
  const safeOrderId = orderId && UUID_RE.test(String(orderId)) ? String(orderId) : null;
  const safeUserId = userId && UUID_RE.test(String(userId)) ? String(userId) : null;

  const existing = await prisma.reconciliationDiscrepancy.findUnique({
    where: { fingerprint },
  });

  if (existing) {
    const isAlreadyClosed = ["resolved", "dismissed", "auto_resolved"].includes(existing.status);
    return prisma.reconciliationDiscrepancy.update({
      where: { id: existing.id },
      data: {
        ...(runId ? { runId } : {}),
        lastSeenAt: now,
        internalAmountKobo: internalAmountKobo !== null ? BigInt(Math.round(Number(internalAmountKobo))) : existing.internalAmountKobo,
        externalAmountKobo: externalAmountKobo !== null ? BigInt(Math.round(Number(externalAmountKobo))) : existing.externalAmountKobo,
        internalStatus: internalStatus ?? existing.internalStatus,
        externalStatus: externalStatus ?? existing.externalStatus,
        summary,
        details,
        ...(isAlreadyClosed ? {} : { severity, status }),
      },
    });
  }

  return prisma.reconciliationDiscrepancy.create({
    data: {
      runId: runId || null,
      fingerprint,
      entityType,
      entityId: entityId ? String(entityId) : null,
      reference: reference ? String(reference) : null,
      orderId: safeOrderId,
      orderCode: orderCode ? String(orderCode) : null,
      userId: safeUserId,
      discrepancyType,
      severity,
      status,
      internalAmountKobo: internalAmountKobo !== null ? BigInt(Math.round(Number(internalAmountKobo))) : null,
      externalAmountKobo: externalAmountKobo !== null ? BigInt(Math.round(Number(externalAmountKobo))) : null,
      internalStatus: internalStatus || null,
      externalStatus: externalStatus || null,
      currency: String(currency || "NGN").toUpperCase(),
      summary,
      details,
      auditTrail: [
        {
          action: "detected",
          status,
          runId: runId || null,
          summary,
          at: now.toISOString(),
        },
      ],
      detectedAt: now,
      lastSeenAt: now,
    },
  });
};

const autoCloseDiscrepancyByFingerprint = async (fingerprint, { resolutionMethod = "auto_verified", resolutionReason = "Resolved automatically upon reconciliation verification", runId = null } = {}) => {
  const existing = await prisma.reconciliationDiscrepancy.findUnique({ where: { fingerprint } });
  if (!existing || ["resolved", "dismissed", "auto_resolved"].includes(existing.status)) return null;
  const now = new Date();
  const trail = Array.isArray(existing.auditTrail) ? existing.auditTrail : [];
  return prisma.reconciliationDiscrepancy.update({
    where: { id: existing.id },
    data: {
      status: "auto_resolved",
      resolutionMethod,
      resolutionReason,
      resolvedAt: now,
      lastSeenAt: now,
      auditTrail: [
        ...trail,
        {
          action: "auto_resolved",
          method: resolutionMethod,
          reason: resolutionReason,
          runId,
          at: now.toISOString(),
        },
      ],
    },
  });
};

const updateAttemptReconciliation = async (
  reference,
  {
    reconciliationStatus,
    runId = null,
    discrepancyType = null,
    discrepancyNotes = null,
    resolutionMethod = null,
    resolutionReason = null,
    payData = null,
  }
) => {
  if (!reference) return null;
  const now = new Date();
  const data = {
    reconciliationStatus,
    ...(reconciliationStatus === RECONCILIATION_STATUSES.RECONCILED || reconciliationStatus === RECONCILIATION_STATUSES.RESOLVED
      ? { reconciledAt: now }
      : {}),
    ...(runId ? { lastReconciliationRunId: runId } : {}),
    discrepancyType: discrepancyType ?? null,
    discrepancyNotes: discrepancyNotes ?? null,
    ...(resolutionMethod ? { resolutionMethod } : {}),
    ...(resolutionReason ? { resolutionReason } : {}),
    ...(payData
      ? {
          providerReference: payData.id ? String(payData.id) : undefined,
          providerStatus: String(payData.status || ""),
          gatewayResponse: String(payData.gateway_response || ""),
          paidAmount: BigInt(Math.round(Number(payData.amount || 0))),
          paidAmountKobo: BigInt(Math.round(Number(payData.amount || 0))),
          currency: String(payData.currency || "NGN").toUpperCase(),
        }
      : {}),
  };

  const res = await prisma.paymentAttempt.updateMany({
    where: { reference: String(reference) },
    data,
  });
  return res.count;
};

/**
 * Reconciles a single payment reference (order payment, split payment, or wallet funding)
 * conservatively against Paystack.
 */
export const reconcileSingleReference = async (
  reference,
  {
    runId = null,
    allowAutoResolve = true,
    admin = null,
    paystackVerifyFn = verifyWithPaystack,
  } = {}
) => {
  const ref = String(reference || "").trim();
  if (!ref) {
    const err = new Error("Payment reference is required");
    err.statusCode = 400;
    throw err;
  }

  let attempt = await prisma.paymentAttempt.findUnique({
    where: { reference: ref },
    include: { order: true, user: { select: { id: true, legacyMongoId: true, email: true } } },
  });

  let order = attempt?.order || (await prisma.order.findFirst({
    where: { OR: [{ paymentReference: ref }, { orderCode: ref }] },
    include: { user: { select: { id: true, legacyMongoId: true, email: true } } },
  }));

  const effectiveRef = attempt?.reference || order?.paymentReference || ref;

  // Internal wallet-only payments do not exist on Paystack; verify internal ledger consistency instead.
  if (effectiveRef.startsWith("WALLET_") || attempt?.provider === "wallet") {
    if (!order) {
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `wallet_order_missing:${effectiveRef}`,
        entityType: "payment_attempt",
        entityId: attempt?.id || effectiveRef,
        reference: effectiveRef,
        discrepancyType: DISCREPANCY_TYPES.ORDER_PAYMENT_INCONSISTENCY,
        severity: "high",
        status: "requires_review",
        internalAmountKobo: attempt ? toNumber(attempt.expectedAmount) : 0,
        internalStatus: attempt?.status || "unknown",
        externalStatus: "internal_wallet",
        summary: `Wallet payment attempt ${effectiveRef} has no associated order record`,
      });
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
        runId,
        discrepancyType: DISCREPANCY_TYPES.ORDER_PAYMENT_INCONSISTENCY,
        discrepancyNotes: disc.summary,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
    }

    const walletDebit = await prisma.walletTransaction.findFirst({
      where: { orderId: order.id, type: "debit", transactionType: "order_payment" },
    });
    const expectedWalletDebit = Number(order.total || 0);
    if (order.paymentStatus === "paid" && expectedWalletDebit > 0 && (!walletDebit || Number(walletDebit.amount) !== expectedWalletDebit)) {
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `wallet_debit_mismatch:${order.id}`,
        entityType: "order",
        entityId: order.id,
        reference: effectiveRef,
        orderId: order.id,
        orderCode: order.orderCode,
        userId: order.userId,
        discrepancyType: DISCREPANCY_TYPES.ORDER_PAYMENT_INCONSISTENCY,
        severity: "critical",
        status: "requires_review",
        internalAmountKobo: walletDebit ? Number(walletDebit.amount) : 0,
        externalAmountKobo: expectedWalletDebit,
        internalStatus: order.paymentStatus,
        externalStatus: "internal_wallet",
        summary: `Wallet-paid order ${order.orderCode} debit record (${walletDebit ? toNaira(walletDebit.amount) : 0}) does not match order total (${toNaira(expectedWalletDebit)})`,
      });
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
        runId,
        discrepancyType: DISCREPANCY_TYPES.ORDER_PAYMENT_INCONSISTENCY,
        discrepancyNotes: disc.summary,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
    }

    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.RECONCILED,
      runId,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.RECONCILED, autoResolved: false };
  }

  // Call Paystack verification API
  let verifyResult;
  try {
    verifyResult = await paystackVerifyFn(effectiveRef);
  } catch (transientErr) {
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.FAILED_RECONCILIATION,
      runId,
      discrepancyNotes: `Transient Paystack error: ${transientErr.message}`,
    });
    return {
      reference: effectiveRef,
      outcome: RECONCILIATION_STATUSES.FAILED_RECONCILIATION,
      transient: true,
      error: transientErr.message,
    };
  }

  // Case 1: External payment NOT found on Paystack
  if (!verifyResult.found || !verifyResult.data) {
    if (!order && !attempt) {
      return { reference: effectiveRef, outcome: "not_found", message: "No internal or external record found" };
    }

    const internallySuccessful =
      order?.paymentStatus === "paid" ||
      order?.paymentStatus === "refunded" ||
      ["success", "recovered"].includes(attempt?.status || "");

    if (internallySuccessful) {
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `internal_paid_external_missing:${effectiveRef}`,
        entityType: order ? "order" : "payment_attempt",
        entityId: order?.id || attempt?.id,
        reference: effectiveRef,
        orderId: order?.id || null,
        orderCode: order?.orderCode || attempt?.orderCode || null,
        userId: order?.userId || attempt?.userId || null,
        discrepancyType: DISCREPANCY_TYPES.INTERNAL_SUCCESS_EXTERNAL_UNVERIFIED,
        severity: "critical",
        status: "requires_review",
        internalAmountKobo: order ? Math.max(0, Number(order.total || 0) - Number(order.walletAmountKobo || 0)) : toNumber(attempt?.expectedAmount),
        externalAmountKobo: 0,
        internalStatus: order?.paymentStatus || attempt?.status,
        externalStatus: "not_found",
        summary: `Internal payment ${effectiveRef} is marked successful, but Paystack has no matching transaction record`,
        details: { providerMessage: verifyResult.providerMessage || null },
      });
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
        runId,
        discrepancyType: DISCREPANCY_TYPES.INTERNAL_SUCCESS_EXTERNAL_UNVERIFIED,
        discrepancyNotes: disc.summary,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
    }

    // Internal record is still pending/initialized or failed without Paystack transaction
    const ageMs = Date.now() - new Date(attempt?.createdAt || order?.createdAt || Date.now()).getTime();
    if (["failed", "abandoned", "cancelled"].includes(attempt?.status || "") || ["failed", "cancelled"].includes(order?.paymentStatus || "")) {
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.RECONCILED,
        runId,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.RECONCILED, autoResolved: false };
    }

    if (ageMs > 30 * 60 * 1000) {
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `missing_external_payment:${effectiveRef}`,
        entityType: order ? "order" : "payment_attempt",
        entityId: order?.id || attempt?.id,
        reference: effectiveRef,
        orderId: order?.id || null,
        orderCode: order?.orderCode || attempt?.orderCode || null,
        userId: order?.userId || attempt?.userId || null,
        discrepancyType: DISCREPANCY_TYPES.MISSING_EXTERNAL_PAYMENT,
        severity: "low",
        status: "open",
        internalAmountKobo: order ? Math.max(0, Number(order.total || 0) - Number(order.walletAmountKobo || 0)) : toNumber(attempt?.expectedAmount),
        externalAmountKobo: 0,
        internalStatus: order?.paymentStatus || attempt?.status || "pending",
        externalStatus: "not_found",
        summary: `Pending payment ${effectiveRef} has no corresponding Paystack record after 30+ minutes (likely abandoned before checkout completion)`,
      });
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.DISCREPANCY_DETECTED,
        runId,
        discrepancyType: DISCREPANCY_TYPES.MISSING_EXTERNAL_PAYMENT,
        discrepancyNotes: disc.summary,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.DISCREPANCY_DETECTED, discrepancy: disc };
    }

    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.PENDING_RECONCILIATION,
      runId,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.PENDING_RECONCILIATION };
  }

  const payData = verifyResult.data;
  const providerStatus = String(payData.status || "").toLowerCase();
  const providerCurrency = String(payData.currency || "NGN").toUpperCase();
  const providerPaidKobo = Math.round(Number(payData.amount || 0));
  const providerRef = String(payData.reference || "");

  // Case 2: External payment exists on Paystack, but NO internal Order or PaymentAttempt exists
  if (!order && !attempt) {
    if (providerStatus === "success") {
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `missing_internal_record:${effectiveRef}`,
        entityType: "paystack_orphan",
        entityId: payData.id ? String(payData.id) : effectiveRef,
        reference: effectiveRef,
        discrepancyType: DISCREPANCY_TYPES.MISSING_INTERNAL_RECORD,
        severity: "critical",
        status: "requires_review",
        internalAmountKobo: 0,
        externalAmountKobo: providerPaidKobo,
        internalStatus: "missing",
        externalStatus: providerStatus,
        currency: providerCurrency,
        summary: `Paystack confirmed payment ${effectiveRef} (₦${toNaira(providerPaidKobo).toLocaleString()}) with no matching local order or wallet funding record`,
        details: { provider: sanitizeProviderData(payData) },
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc, paystack: sanitizeProviderData(payData) };
    }
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.RECONCILED, paystack: sanitizeProviderData(payData) };
  }

  // Validate reference & currency consistency first
  if (providerRef && providerRef !== effectiveRef) {
    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `reference_mismatch:${effectiveRef}`,
      entityType: order ? "order" : "payment_attempt",
      entityId: order?.id || attempt?.id,
      reference: effectiveRef,
      orderId: order?.id || null,
      orderCode: order?.orderCode || attempt?.orderCode || null,
      userId: order?.userId || attempt?.userId || null,
      discrepancyType: DISCREPANCY_TYPES.REFERENCE_MISMATCH,
      severity: "critical",
      status: "requires_review",
      internalAmountKobo: order ? Math.max(0, Number(order.total || 0) - Number(order.walletAmountKobo || 0)) : toNumber(attempt?.expectedAmount),
      externalAmountKobo: providerPaidKobo,
      internalStatus: order?.paymentStatus || attempt?.status,
      externalStatus: providerStatus,
      currency: providerCurrency,
      summary: `Reference mismatch: local '${effectiveRef}' vs Paystack '${providerRef}'`,
      details: { localReference: effectiveRef, providerReference: providerRef },
    });
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
      runId,
      discrepancyType: DISCREPANCY_TYPES.REFERENCE_MISMATCH,
      discrepancyNotes: disc.summary,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
  }

  if (providerCurrency !== "NGN") {
    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `currency_mismatch:${effectiveRef}`,
      entityType: order ? "order" : "payment_attempt",
      entityId: order?.id || attempt?.id,
      reference: effectiveRef,
      orderId: order?.id || null,
      orderCode: order?.orderCode || attempt?.orderCode || null,
      userId: order?.userId || attempt?.userId || null,
      discrepancyType: DISCREPANCY_TYPES.CURRENCY_MISMATCH,
      severity: "critical",
      status: "requires_review",
      internalAmountKobo: order ? Math.max(0, Number(order.total || 0) - Number(order.walletAmountKobo || 0)) : toNumber(attempt?.expectedAmount),
      externalAmountKobo: providerPaidKobo,
      internalStatus: order?.paymentStatus || attempt?.status,
      externalStatus: providerStatus,
      currency: providerCurrency,
      summary: `Currency mismatch for ${effectiveRef}: expected NGN, received ${providerCurrency}`,
      details: { expectedCurrency: "NGN", providerCurrency },
    });
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
      runId,
      discrepancyType: DISCREPANCY_TYPES.CURRENCY_MISMATCH,
      discrepancyNotes: disc.summary,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
  }

  // Case 3: Paystack still processing (pending/ongoing/queued)
  if (PENDING_PAYSTACK_STATUSES.has(providerStatus)) {
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.PENDING_RECONCILIATION,
      runId,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.PENDING_RECONCILIATION, paystack: sanitizeProviderData(payData) };
  }

  // Case 4: Paystack transaction reversed
  if (providerStatus === "reversed") {
    const isLocallyRefunded = order?.paymentStatus === "refunded" || attempt?.status === "refunded" || attempt?.status === "reversed";
    if (isLocallyRefunded) {
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.RECONCILED,
        runId,
        payData,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.RECONCILED, paystack: sanitizeProviderData(payData) };
    }
    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `external_reversed:${effectiveRef}`,
      entityType: order ? "order" : "payment_attempt",
      entityId: order?.id || attempt?.id,
      reference: effectiveRef,
      orderId: order?.id || null,
      orderCode: order?.orderCode || attempt?.orderCode || null,
      userId: order?.userId || attempt?.userId || null,
      discrepancyType: DISCREPANCY_TYPES.REFUND_INCONSISTENCY,
      severity: "critical",
      status: "requires_review",
      internalAmountKobo: order ? Number(order.total || 0) : toNumber(attempt?.expectedAmount),
      externalAmountKobo: providerPaidKobo,
      internalStatus: order?.paymentStatus || attempt?.status,
      externalStatus: "reversed",
      summary: `Paystack reversed payment ${effectiveRef}, but local status is '${order?.paymentStatus || attempt?.status}'`,
      details: { provider: sanitizeProviderData(payData) },
    });
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
      runId,
      discrepancyType: DISCREPANCY_TYPES.REFUND_INCONSISTENCY,
      discrepancyNotes: disc.summary,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
  }

  // Case 5: Paystack transaction failed / abandoned
  if (FAILED_PAYSTACK_STATUSES.has(providerStatus)) {
    const internallySuccessful =
      order?.paymentStatus === "paid" ||
      order?.paymentStatus === "refunded" ||
      ["success", "recovered"].includes(attempt?.status || "");

    if (internallySuccessful) {
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `internal_paid_external_failed:${effectiveRef}`,
        entityType: order ? "order" : "payment_attempt",
        entityId: order?.id || attempt?.id,
        reference: effectiveRef,
        orderId: order?.id || null,
        orderCode: order?.orderCode || attempt?.orderCode || null,
        userId: order?.userId || attempt?.userId || null,
        discrepancyType: DISCREPANCY_TYPES.INTERNAL_SUCCESS_EXTERNAL_UNVERIFIED,
        severity: "critical",
        status: "requires_review",
        internalAmountKobo: order ? Math.max(0, Number(order.total || 0) - Number(order.walletAmountKobo || 0)) : toNumber(attempt?.expectedAmount),
        externalAmountKobo: providerPaidKobo,
        internalStatus: order?.paymentStatus || attempt?.status,
        externalStatus: providerStatus,
        summary: `CRITICAL: Local record ${effectiveRef} is marked paid/successful, but Paystack reports '${providerStatus}'`,
        details: { provider: sanitizeProviderData(payData) },
      });
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
        runId,
        discrepancyType: DISCREPANCY_TYPES.INTERNAL_SUCCESS_EXTERNAL_UNVERIFIED,
        discrepancyNotes: disc.summary,
        payData,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
    }

    // Both failed/unpaid — safely mark reconciled (if pending order, mark failed safely)
    if (order && order.paymentStatus === "pending" && allowAutoResolve) {
      await postgresPaymentRepository.markOrderPaymentFailed(order, payData);
    }
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.RECONCILED,
      runId,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.RECONCILED, paystack: sanitizeProviderData(payData) };
  }

  // Case 6: Paystack status === "success"
  if (providerStatus !== "success") {
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.PENDING_RECONCILIATION,
      runId,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.PENDING_RECONCILIATION, paystack: sanitizeProviderData(payData) };
  }

  // Subcase 6A: Wallet Funding (W_FUND_*)
  const isWalletFunding =
    effectiveRef.startsWith("W_FUND_") ||
    attempt?.transactionType === "wallet_funding" ||
    payData.metadata?.type === "wallet_funding";

  if (isWalletFunding && !order) {
    const expectedKobo = toNumber(attempt?.expectedAmount || payData.metadata?.expectedAmountKobo || providerPaidKobo);
    const feesKobo = payData.fees !== undefined && payData.fees !== null ? Number(payData.fees) : 0;
    const amountOk = providerPaidKobo === expectedKobo || (feesKobo > 0 && providerPaidKobo === expectedKobo + feesKobo);

    if (!amountOk) {
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `amount_mismatch:${effectiveRef}`,
        entityType: "payment_attempt",
        entityId: attempt?.id || effectiveRef,
        reference: effectiveRef,
        userId: attempt?.userId || null,
        discrepancyType: DISCREPANCY_TYPES.AMOUNT_MISMATCH,
        severity: "critical",
        status: "requires_review",
        internalAmountKobo: expectedKobo,
        externalAmountKobo: providerPaidKobo,
        internalStatus: attempt?.status || "pending",
        externalStatus: "success",
        summary: `Wallet top-up amount mismatch for ${effectiveRef}: expected ₦${toNaira(expectedKobo)}, Paystack settled ₦${toNaira(providerPaidKobo)}`,
        details: { expectedKobo, providerPaidKobo, feesKobo },
      });
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
        runId,
        discrepancyType: DISCREPANCY_TYPES.AMOUNT_MISMATCH,
        discrepancyNotes: disc.summary,
        payData,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
    }

    const existingWalletCredit = await prisma.walletTransaction.findFirst({
      where: {
        OR: [
          { idempotencyKey: `wallet_topup:${effectiveRef}` },
          { reference: effectiveRef, transactionType: "top_up", type: "credit" },
        ],
      },
    });

    if (existingWalletCredit) {
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.RECONCILED,
        runId,
        payData,
      });
      await autoCloseDiscrepancyByFingerprint(`external_success_internal_pending:${effectiveRef}`, { runId });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.RECONCILED, autoResolved: false };
    }

    // External success, wallet never credited — safe auto-resolve if user context is verified
    const targetUserId = attempt?.userId || payData.metadata?.postgresUserId || payData.metadata?.userId || null;
    if (allowAutoResolve && targetUserId) {
      await walletRepository.fundUserWalletFromPaystack({
        userId: targetUserId,
        reference: effectiveRef,
        amountKobo: providerPaidKobo,
        feesKobo: payData.fees ?? null,
        verificationSource: "reconciliation_engine",
        providerPayload: sanitizeProviderData(payData) || {},
      });
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.RECONCILED,
        runId,
        resolutionMethod: "auto_verified",
        resolutionReason: "Verified against Paystack and credited customer wallet idempotently",
        payData,
      });
      await autoCloseDiscrepancyByFingerprint(`external_success_internal_pending:${effectiveRef}`, { runId });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.RECONCILED, autoResolved: true };
    }

    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `external_success_internal_pending:${effectiveRef}`,
      entityType: "payment_attempt",
      entityId: attempt?.id || effectiveRef,
      reference: effectiveRef,
      userId: attempt?.userId || null,
      discrepancyType: DISCREPANCY_TYPES.EXTERNAL_SUCCESS_INTERNAL_PENDING,
      severity: "high",
      status: "requires_review",
      internalAmountKobo: expectedKobo,
      externalAmountKobo: providerPaidKobo,
      internalStatus: attempt?.status || "pending",
      externalStatus: "success",
      summary: `Paystack confirmed wallet top-up ${effectiveRef}, but wallet credit was not applied`,
    });
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
      runId,
      discrepancyType: DISCREPANCY_TYPES.EXTERNAL_SUCCESS_INTERNAL_PENDING,
      discrepancyNotes: disc.summary,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
  }

  // Subcase 6B: Order / Split-Order Payment on Paystack
  if (!order) {
    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `missing_order_for_attempt:${effectiveRef}`,
      entityType: "payment_attempt",
      entityId: attempt?.id || effectiveRef,
      reference: effectiveRef,
      userId: attempt?.userId || null,
      discrepancyType: DISCREPANCY_TYPES.MISSING_INTERNAL_RECORD,
      severity: "critical",
      status: "requires_review",
      internalAmountKobo: toNumber(attempt?.expectedAmount),
      externalAmountKobo: providerPaidKobo,
      internalStatus: attempt?.status || "missing_order",
      externalStatus: "success",
      summary: `Paystack confirmed ${effectiveRef} (₦${toNaira(providerPaidKobo).toLocaleString()}), but no matching Order record exists`,
      details: { provider: sanitizeProviderData(payData) },
    });
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
      runId,
      discrepancyType: DISCREPANCY_TYPES.MISSING_INTERNAL_RECORD,
      discrepancyNotes: disc.summary,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
  }

  // Validate expected Paystack amount (respecting split walletAmountKobo & feeBearer)
  const totalKobo = Number(order.total || 0);
  const walletAmountKobo = Math.max(0, Math.min(totalKobo, Number(order.walletAmountKobo || 0)));
  const expectedPaystackKobo = Math.max(0, totalKobo - walletAmountKobo);
  const rawFees = payData.fees !== undefined && payData.fees !== null ? payData.fees : payData.fees_split?.paystack;
  const feesKobo = rawFees !== undefined && rawFees !== null ? Number(rawFees) : null;
  const platformConfig = payData.metadata?.feeBearer ? null : await getPlatformConfig().catch(() => null);
  const feeBearer = payData.metadata?.feeBearer || platformConfig?.paystackFeeBearer || "customer";

  const amountValid =
    feesKobo !== null &&
    (feeBearer === "customer"
      ? providerPaidKobo === expectedPaystackKobo + feesKobo || providerPaidKobo === expectedPaystackKobo
      : providerPaidKobo === expectedPaystackKobo);

  if (!amountValid) {
    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `amount_mismatch:${effectiveRef}`,
      entityType: "order",
      entityId: order.id,
      reference: effectiveRef,
      orderId: order.id,
      orderCode: order.orderCode,
      userId: order.userId,
      discrepancyType: DISCREPANCY_TYPES.AMOUNT_MISMATCH,
      severity: "critical",
      status: "requires_review",
      internalAmountKobo: expectedPaystackKobo,
      externalAmountKobo: providerPaidKobo,
      internalStatus: order.paymentStatus,
      externalStatus: "success",
      summary: `Amount mismatch on Order ${order.orderCode}: expected ₦${toNaira(expectedPaystackKobo)} (${feeBearer} fee mode), Paystack paid ₦${toNaira(providerPaidKobo)} (fees: ${feesKobo !== null ? `₦${toNaira(feesKobo)}` : "missing"})`,
      details: { totalKobo, walletAmountKobo, expectedPaystackKobo, providerPaidKobo, feesKobo, feeBearer },
    });
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
      runId,
      discrepancyType: DISCREPANCY_TYPES.AMOUNT_MISMATCH,
      discrepancyNotes: disc.summary,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
  }

  // Already paid or refunded locally — clean match!
  if (order.paymentStatus === "paid" || order.paymentStatus === "refunded") {
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.RECONCILED,
      runId,
      payData,
    });
    await autoCloseDiscrepancyByFingerprint(`external_success_internal_pending:${effectiveRef}`, { runId });
    return {
      reference: effectiveRef,
      outcome: RECONCILIATION_STATUSES.RECONCILED,
      autoResolved: false,
      orderCode: order.orderCode,
      paystack: sanitizeProviderData(payData),
    };
  }

  // External succeeded, but order was ALREADY cancelled or failed — NEVER auto-resurrect!
  if (order.orderStatus === "cancelled" || order.paymentStatus === "failed") {
    const splitRefundExists = await prisma.refund.findFirst({
      where: {
        orderId: order.id,
        status: "completed",
      },
      select: { id: true },
    });
    if (splitRefundExists) {
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.RECONCILED,
        runId,
        payData,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.RECONCILED, autoResolved: false };
    }

    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `late_payment_cancelled_order:${effectiveRef}`,
      entityType: "order",
      entityId: order.id,
      reference: effectiveRef,
      orderId: order.id,
      orderCode: order.orderCode,
      userId: order.userId,
      discrepancyType: DISCREPANCY_TYPES.EXTERNAL_SUCCESS_INTERNAL_PENDING,
      severity: "critical",
      status: "requires_review",
      internalAmountKobo: expectedPaystackKobo,
      externalAmountKobo: providerPaidKobo,
      internalStatus: `${order.paymentStatus}/${order.orderStatus}`,
      externalStatus: "success",
      summary: `Paystack confirmed ₦${toNaira(providerPaidKobo).toLocaleString()} for ${order.orderCode}, but the order is '${order.orderStatus}' with no refund recorded. Manual refund review required.`,
      details: { orderStatus: order.orderStatus, paymentStatus: order.paymentStatus, provider: sanitizeProviderData(payData) },
    });
    await updateAttemptReconciliation(effectiveRef, {
      reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
      runId,
      discrepancyType: DISCREPANCY_TYPES.EXTERNAL_SUCCESS_INTERNAL_PENDING,
      discrepancyNotes: disc.summary,
      payData,
    });
    return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
  }

  // External succeeded, internal order is still pending — SAFE automated verification & fulfillment!
  if (order.paymentStatus === "pending" && allowAutoResolve) {
    try {
      await postgresPaymentRepository.validateSuccessfulPaymentForOrder(order, payData);
      const fulfillment = await postgresPaymentRepository.fulfillPaidOrder(effectiveRef);
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.RECONCILED,
        runId,
        resolutionMethod: "auto_verified",
        resolutionReason: admin
          ? `Manually reconciled and verified against Paystack by ${admin.name || admin.email || "Admin"}`
          : "Automatically reconciled and verified against Paystack after missed webhook/redirect",
        payData,
      });
      await autoCloseDiscrepancyByFingerprint(`external_success_internal_pending:${effectiveRef}`, {
        runId,
        resolutionMethod: "auto_verified",
      });
      if (!fulfillment.idempotent && fulfillment.notificationContext) {
        dispatchFulfilledOrderNotifications(fulfillment).catch((err) => {
          logger.warn({ err: err.message, reference: effectiveRef }, "Reconciliation notification dispatch error");
        });
      }
      return {
        reference: effectiveRef,
        outcome: RECONCILIATION_STATUSES.RECONCILED,
        autoResolved: true,
        orderCode: order.orderCode,
        paystack: sanitizeProviderData(payData),
      };
    } catch (fulfillErr) {
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `external_success_internal_pending:${effectiveRef}`,
        entityType: "order",
        entityId: order.id,
        reference: effectiveRef,
        orderId: order.id,
        orderCode: order.orderCode,
        userId: order.userId,
        discrepancyType: DISCREPANCY_TYPES.EXTERNAL_SUCCESS_INTERNAL_PENDING,
        severity: "high",
        status: "requires_review",
        internalAmountKobo: expectedPaystackKobo,
        externalAmountKobo: providerPaidKobo,
        internalStatus: order.paymentStatus,
        externalStatus: "success",
        summary: `Paystack confirmed ${effectiveRef}, but fulfillment could not auto-complete: ${fulfillErr.message}`,
        details: { code: fulfillErr.code || null, message: fulfillErr.message },
      });
      await updateAttemptReconciliation(effectiveRef, {
        reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
        runId,
        discrepancyType: DISCREPANCY_TYPES.EXTERNAL_SUCCESS_INTERNAL_PENDING,
        discrepancyNotes: fulfillErr.message,
        payData,
      });
      return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
    }
  }

  // allowAutoResolve === false: record discrepancy for manual review
  const disc = await upsertDiscrepancy({
    runId,
    fingerprint: `external_success_internal_pending:${effectiveRef}`,
    entityType: "order",
    entityId: order.id,
    reference: effectiveRef,
    orderId: order.id,
    orderCode: order.orderCode,
    userId: order.userId,
    discrepancyType: DISCREPANCY_TYPES.EXTERNAL_SUCCESS_INTERNAL_PENDING,
    severity: "high",
    status: "requires_review",
    internalAmountKobo: expectedPaystackKobo,
    externalAmountKobo: providerPaidKobo,
    internalStatus: order.paymentStatus,
    externalStatus: "success",
    summary: `Paystack confirmed ${effectiveRef} for Order ${order.orderCode}, but internal payment status is still '${order.paymentStatus}'`,
  });
  await updateAttemptReconciliation(effectiveRef, {
    reconciliationStatus: RECONCILIATION_STATUSES.REQUIRES_REVIEW,
    runId,
    discrepancyType: DISCREPANCY_TYPES.EXTERNAL_SUCCESS_INTERNAL_PENDING,
    discrepancyNotes: disc.summary,
    payData,
  });
  return { reference: effectiveRef, outcome: RECONCILIATION_STATUSES.REQUIRES_REVIEW, discrepancy: disc };
};

/**
 * Scans recent Paystack transactions to detect:
 * 1) Missing internal records (external Paystack success with no local Order/PaymentAttempt)
 * 2) Duplicate external payments (multiple successful Paystack charges for the same MelaChow order)
 */
export const scanPaystackTransactionsForOrphansAndDuplicates = async ({
  runId = null,
  from = null,
  to = null,
  perPage = 50,
  listPaystackFn = listPaystackTransactions,
} = {}) => {
  const discrepancies = [];
  let scanned = 0;

  try {
    const payload = await listPaystackFn({
      status: "success",
      perPage,
      page: 1,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    });
    const txs = Array.isArray(payload?.data) ? payload.data : [];
    scanned = txs.length;

    const orderPaymentGroups = new Map();

    for (const tx of txs) {
      if (String(tx?.status || "").toLowerCase() !== "success") continue;
      // Only check MelaChow transactions (skip unrelated Paystack projects sharing an account)
      const ref = String(tx.reference || "");
      const isMelaChowRef = ref.startsWith("PSK_") || ref.startsWith("W_FUND_") || String(tx.platform || "").toLowerCase() === "melachow";
      if (!isMelaChowRef) continue;

      if (tx.localStatus === "NOT_FOUND_LOCAL") {
        const disc = await upsertDiscrepancy({
          runId,
          fingerprint: `missing_internal_record:${ref}`,
          entityType: "paystack_orphan",
          entityId: tx.id ? String(tx.id) : ref,
          reference: ref,
          discrepancyType: DISCREPANCY_TYPES.MISSING_INTERNAL_RECORD,
          severity: "critical",
          status: "requires_review",
          internalAmountKobo: 0,
          externalAmountKobo: Number(tx.amount || 0),
          internalStatus: "missing",
          externalStatus: "success",
          currency: tx.currency || "NGN",
          summary: `Orphan Paystack transaction ${ref} (₦${toNaira(tx.amount).toLocaleString()}) has no matching MelaChow record`,
          details: { provider: sanitizeProviderData(tx) },
        });
        discrepancies.push(disc);
      }

      const orderKey = tx.metadata?.postgresOrderId || tx.metadata?.orderId || tx.localOrder?.orderId || null;
      if (orderKey) {
        const list = orderPaymentGroups.get(String(orderKey)) || [];
        list.push(tx);
        orderPaymentGroups.set(String(orderKey), list);
      }
    }

    for (const [orderKey, group] of orderPaymentGroups.entries()) {
      const uniqueRefs = [...new Set(group.map((t) => t.reference).filter(Boolean))];
      if (uniqueRefs.length > 1) {
        const totalExternalKobo = group.reduce((s, t) => s + Number(t.amount || 0), 0);
        const disc = await upsertDiscrepancy({
          runId,
          fingerprint: `duplicate_external_payment:${orderKey}`,
          entityType: "order",
          entityId: orderKey,
          reference: uniqueRefs[0],
          orderCode: group[0]?.metadata?.orderId || group[0]?.localOrder?.orderId || orderKey,
          discrepancyType: DISCREPANCY_TYPES.DUPLICATE_EXTERNAL_PAYMENT,
          severity: "critical",
          status: "requires_review",
          externalAmountKobo: totalExternalKobo,
          externalStatus: "success",
          summary: `Potential duplicate Paystack payments (${uniqueRefs.length} charges totaling ₦${toNaira(totalExternalKobo).toLocaleString()}) linked to order ${orderKey}`,
          details: { references: uniqueRefs, count: uniqueRefs.length, totalExternalKobo },
        });
        discrepancies.push(disc);
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, "External Paystack orphan/duplicate scan failed");
    return { scanned, discrepancies, error: err.message };
  }

  return { scanned, discrepancies, error: null };
};

/**
 * Runs internal financial integrity audits across PostgreSQL:
 * - Wallet balance vs WalletTransaction ledger sum
 * - Paid order total vs wallet + external payment allocations
 * - Cumulative refund caps & stale pending refunds
 * - Vendor settlement / escrow release integrity
 * Strictly read-only detection + discrepancy logging (never silently alters balances).
 */
export const runInternalFinancialIntegrityChecks = async ({ runId = null, limit = 500 } = {}) => {
  const findings = {
    walletsChecked: 0,
    walletMismatches: 0,
    ordersChecked: 0,
    orderPaymentMismatches: 0,
    partialPaymentMismatches: 0,
    refundsChecked: 0,
    refundMismatches: 0,
    vendorOrdersChecked: 0,
    settlementMismatches: 0,
    discrepancies: [],
  };

  // 1. Wallet Balance vs WalletTransaction Ledger Sum
  const [wallets, ledgerAgg] = await Promise.all([
    prisma.wallet.findMany({
      take: limit,
      select: { id: true, ownerId: true, ownerModel: true, balance: true },
    }),
    prisma.walletTransaction.groupBy({
      by: ["walletId", "type"],
      _sum: { amount: true },
    }),
  ]);

  const ledgerNetMap = new Map();
  for (const row of ledgerAgg) {
    const current = ledgerNetMap.get(row.walletId) || 0;
    const amt = Number(row._sum.amount || 0);
    ledgerNetMap.set(row.walletId, row.type === "credit" ? current + amt : current - amt);
  }

  findings.walletsChecked = wallets.length;
  for (const wallet of wallets) {
    const storedBalance = Number(wallet.balance || 0);
    const ledgerBalance = ledgerNetMap.get(wallet.id) || 0;
    if (storedBalance !== ledgerBalance) {
      findings.walletMismatches += 1;
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `wallet_ledger_drift:${wallet.id}`,
        entityType: "wallet",
        entityId: wallet.id,
        userId: wallet.ownerModel === "User" ? wallet.ownerId : null,
        discrepancyType: DISCREPANCY_TYPES.WALLET_INCONSISTENCY,
        severity: wallet.ownerModel === "Admin" ? "critical" : "high",
        status: "requires_review",
        internalAmountKobo: storedBalance,
        externalAmountKobo: ledgerBalance,
        internalStatus: `${wallet.ownerModel}_wallet`,
        externalStatus: "ledger_sum",
        summary: `${wallet.ownerModel} wallet (${wallet.id.slice(0, 8)}) stored balance ₦${toNaira(storedBalance).toLocaleString()} disagrees with ledger sum ₦${toNaira(ledgerBalance).toLocaleString()} (diff: ₦${toNaira(storedBalance - ledgerBalance).toLocaleString()})`,
        details: {
          walletId: wallet.id,
          ownerId: wallet.ownerId,
          ownerModel: wallet.ownerModel,
          storedBalanceKobo: storedBalance,
          ledgerSumKobo: ledgerBalance,
          diffKobo: storedBalance - ledgerBalance,
        },
      });
      findings.discrepancies.push(disc);
    } else {
      await autoCloseDiscrepancyByFingerprint(`wallet_ledger_drift:${wallet.id}`, {
        runId,
        resolutionMethod: "auto_verified",
        resolutionReason: "Wallet stored balance matches ledger sum",
      });
    }
  }

  // 2. Paid Order Payment Allocation Consistency (Full Paystack, Full Wallet, Split Wallet + Paystack)
  const recentPaidOrders = await prisma.order.findMany({
    where: { paymentStatus: { in: ["paid", "refunded"] } },
    orderBy: { createdAt: "desc" },
    take: Math.min(limit, 250),
    select: {
      id: true,
      orderCode: true,
      userId: true,
      total: true,
      walletAmountKobo: true,
      paymentStatus: true,
      paymentReference: true,
      paymentAttempts: {
        select: { id: true, reference: true, status: true, expectedAmount: true, paidAmount: true },
      },
      walletTransactions: {
        where: { type: "debit", transactionType: "order_payment" },
        select: { id: true, amount: true },
      },
      refunds: {
        select: { id: true, amount: true, status: true },
      },
      supportRefundSettlements: {
        select: { id: true, refundAmount: true },
      },
    },
  });

  findings.ordersChecked = recentPaidOrders.length;
  for (const ord of recentPaidOrders) {
    const totalKobo = Number(ord.total || 0);
    const walletKobo = Number(ord.walletAmountKobo || 0);
    const expectedPaystackKobo = Math.max(0, totalKobo - walletKobo);
    const walletDebitedKobo = (ord.walletTransactions || []).reduce((s, t) => s + Number(t.amount || 0), 0);

    // Check split payment allocation consistency
    if (walletKobo > 0 && expectedPaystackKobo > 0) {
      const matchingAttempt = (ord.paymentAttempts || []).find((a) => a.reference === ord.paymentReference);
      const walletMismatch = walletDebitedKobo !== walletKobo;
      const attemptMissing = !matchingAttempt;
      if (walletMismatch || attemptMissing) {
        findings.partialPaymentMismatches += 1;
        const disc = await upsertDiscrepancy({
          runId,
          fingerprint: `partial_payment_inconsistency:${ord.id}`,
          entityType: "order",
          entityId: ord.id,
          reference: ord.paymentReference,
          orderId: ord.id,
          orderCode: ord.orderCode,
          userId: ord.userId,
          discrepancyType: DISCREPANCY_TYPES.PARTIAL_PAYMENT_INCONSISTENCY,
          severity: "high",
          status: "requires_review",
          internalAmountKobo: walletDebitedKobo + (matchingAttempt ? toNumber(matchingAttempt.paidAmount) : 0),
          externalAmountKobo: totalKobo,
          internalStatus: ord.paymentStatus,
          summary: `Split-paid order ${ord.orderCode} allocation mismatch: expected ₦${toNaira(walletKobo)} wallet + ₦${toNaira(expectedPaystackKobo)} Paystack`,
          details: { totalKobo, walletKobo, expectedPaystackKobo, walletDebitedKobo, hasAttempt: !attemptMissing },
        });
        findings.discrepancies.push(disc);
      }
    } else if (totalKobo > 0 && !ord.paymentReference && walletDebitedKobo < totalKobo) {
      findings.orderPaymentMismatches += 1;
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `order_missing_payment_evidence:${ord.id}`,
        entityType: "order",
        entityId: ord.id,
        orderId: ord.id,
        orderCode: ord.orderCode,
        userId: ord.userId,
        discrepancyType: DISCREPANCY_TYPES.ORDER_PAYMENT_INCONSISTENCY,
        severity: "critical",
        status: "requires_review",
        internalAmountKobo: walletDebitedKobo,
        externalAmountKobo: totalKobo,
        internalStatus: ord.paymentStatus,
        summary: `Order ${ord.orderCode} is marked '${ord.paymentStatus}' (₦${toNaira(totalKobo)}) without a payment reference or sufficient wallet debit`,
      });
      findings.discrepancies.push(disc);
    }

    // 3. Refund Integrity Checks per Order
    const refundTotalKobo =
      (ord.refunds || [])
        .filter((r) => ["pending", "processing", "completed"].includes(r.status))
        .reduce((s, r) => s + toNumber(r.amount), 0) +
      (ord.supportRefundSettlements || []).reduce((s, r) => s + toNumber(r.refundAmount), 0);

    if (refundTotalKobo > totalKobo) {
      findings.refundMismatches += 1;
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `refund_exceeds_order_total:${ord.id}`,
        entityType: "refund",
        entityId: ord.id,
        reference: ord.paymentReference,
        orderId: ord.id,
        orderCode: ord.orderCode,
        userId: ord.userId,
        discrepancyType: DISCREPANCY_TYPES.REFUND_INCONSISTENCY,
        severity: "critical",
        status: "requires_review",
        internalAmountKobo: refundTotalKobo,
        externalAmountKobo: totalKobo,
        internalStatus: ord.paymentStatus,
        summary: `Cumulative refunds (₦${toNaira(refundTotalKobo).toLocaleString()}) exceed Order ${ord.orderCode} total (₦${toNaira(totalKobo).toLocaleString()})`,
      });
      findings.discrepancies.push(disc);
    }

    if (ord.paymentStatus === "refunded" && refundTotalKobo === 0) {
      findings.refundMismatches += 1;
      const disc = await upsertDiscrepancy({
        runId,
        fingerprint: `refunded_order_no_refund_row:${ord.id}`,
        entityType: "refund",
        entityId: ord.id,
        reference: ord.paymentReference,
        orderId: ord.id,
        orderCode: ord.orderCode,
        userId: ord.userId,
        discrepancyType: DISCREPANCY_TYPES.REFUND_INCONSISTENCY,
        severity: "high",
        status: "requires_review",
        internalAmountKobo: 0,
        externalAmountKobo: totalKobo,
        internalStatus: "refunded",
        summary: `Order ${ord.orderCode} has paymentStatus='refunded' but no matching Refund or SupportRefundSettlement record`,
      });
      findings.discrepancies.push(disc);
    }
  }

  // Pending/failed refunds older than 15 minutes
  const staleCutoff = new Date(Date.now() - 15 * 60 * 1000);
  const stuckRefunds = await prisma.refund.findMany({
    where: { status: { in: ["pending", "failed"] }, createdAt: { lte: staleCutoff } },
    take: 100,
    include: { order: { select: { orderCode: true, paymentReference: true } } },
  });
  findings.refundsChecked = stuckRefunds.length;
  for (const refund of stuckRefunds) {
    findings.refundMismatches += 1;
    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `stuck_refund:${refund.id}`,
      entityType: "refund",
      entityId: refund.id,
      reference: refund.paymentReference || refund.order?.paymentReference || null,
      orderId: refund.orderId,
      orderCode: refund.order?.orderCode || null,
      userId: refund.userId,
      discrepancyType: DISCREPANCY_TYPES.REFUND_INCONSISTENCY,
      severity: "high",
      status: "requires_review",
      internalAmountKobo: toNumber(refund.amount),
      internalStatus: refund.status,
      summary: `Refund ${refund.id.slice(0, 8)} (₦${toNaira(refund.amount).toLocaleString()}) for Order ${refund.order?.orderCode || "N/A"} is stuck in '${refund.status}'`,
      details: { reason: refund.reason, refundChannel: refund.refundChannel },
    });
    findings.discrepancies.push(disc);
  }

  // 4. Vendor Settlement & Escrow Integrity
  const [invalidReleasedEscrow, stuckCompletedEscrow] = await Promise.all([
    prisma.vendorOrder.findMany({
      where: {
        escrowReleased: true,
        OR: [
          { orderStatus: { in: ["cancelled", "failed"] } },
          { userOrder: { paymentStatus: { not: "paid" } } },
        ],
      },
      take: 100,
      include: {
        userOrder: { select: { id: true, orderCode: true, paymentStatus: true, paymentReference: true } },
        restaurant: { select: { storeName: true } },
      },
    }),
    prisma.vendorOrder.findMany({
      where: {
        escrowReleased: false,
        escrowAmount: { gt: 0 },
        orderStatus: { in: ["delivered", "completed"] },
        userOrder: { paymentStatus: "paid" },
        updatedAt: { lte: staleCutoff },
      },
      take: 100,
      include: {
        userOrder: { select: { id: true, orderCode: true, paymentStatus: true, paymentReference: true } },
        restaurant: { select: { storeName: true } },
      },
    }),
  ]);

  findings.vendorOrdersChecked = invalidReleasedEscrow.length + stuckCompletedEscrow.length;

  for (const vo of invalidReleasedEscrow) {
    // Ignore refunded orders that were legitimately refunded via support ticket AFTER delivery
    if (vo.userOrder?.paymentStatus === "refunded" && ["delivered", "completed"].includes(vo.orderStatus)) {
      continue;
    }
    findings.settlementMismatches += 1;
    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `escrow_released_invalid_order:${vo.id}`,
      entityType: "vendor_order",
      entityId: vo.id,
      reference: vo.userOrder?.paymentReference || null,
      orderId: vo.userOrderId,
      orderCode: vo.userOrder?.orderCode || null,
      discrepancyType: DISCREPANCY_TYPES.VENDOR_SETTLEMENT_INCONSISTENCY,
      severity: "critical",
      status: "requires_review",
      internalAmountKobo: Number(vo.escrowAmount || 0),
      internalStatus: `${vo.orderStatus}/${vo.userOrder?.paymentStatus}`,
      summary: `Escrow (₦${toNaira(vo.escrowAmount).toLocaleString()}) was released to ${vo.restaurant?.storeName || "vendor"} for Order ${vo.userOrder?.orderCode} while status is '${vo.orderStatus}' / payment '${vo.userOrder?.paymentStatus}'`,
    });
    findings.discrepancies.push(disc);
  }

  for (const vo of stuckCompletedEscrow) {
    findings.settlementMismatches += 1;
    const disc = await upsertDiscrepancy({
      runId,
      fingerprint: `escrow_unreleased_delivered:${vo.id}`,
      entityType: "vendor_order",
      entityId: vo.id,
      reference: vo.userOrder?.paymentReference || null,
      orderId: vo.userOrderId,
      orderCode: vo.userOrder?.orderCode || null,
      discrepancyType: DISCREPANCY_TYPES.VENDOR_SETTLEMENT_INCONSISTENCY,
      severity: "high",
      status: "requires_review",
      internalAmountKobo: Number(vo.escrowAmount || 0),
      internalStatus: `${vo.orderStatus}/escrow_unreleased`,
      summary: `Delivered paid order ${vo.userOrder?.orderCode} still has unreleased vendor escrow of ₦${toNaira(vo.escrowAmount).toLocaleString()} for ${vo.restaurant?.storeName || "vendor"}`,
    });
    findings.discrepancies.push(disc);
  }

  return findings;
};

/**
 * Executes a full or scoped ReconciliationRun (scheduled cron or manual admin trigger).
 */
export const runReconciliationBatch = async ({
  runType = "scheduled",
  triggerSource = "cron",
  admin = null,
  from = null,
  to = null,
  references = [],
  includeIntegrityChecks = true,
  includeExternalScan = true,
  allowAutoResolve = true,
  limit = 50,
  paystackVerifyFn = verifyWithPaystack,
  listPaystackFn = listPaystackTransactions,
} = {}) => {
  await ensurePaymentIntegritySchemaReady();
  const startedAt = new Date();
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const adminId = admin?._id && UUID_RE.test(String(admin._id))
    ? String(admin._id)
    : admin?.id && UUID_RE.test(String(admin.id))
      ? String(admin.id)
      : null;

  const run = await prisma.reconciliationRun.create({
    data: {
      runCode: nextRunCode(),
      runType,
      status: "running",
      triggerSource,
      initiatedByAdminId: adminId,
      initiatedByAdminName: admin?.name || admin?.email || "System",
      scopeParams: {
        from: from || null,
        to: to || null,
        referencesCount: Array.isArray(references) ? references.length : 0,
        includeIntegrityChecks,
        includeExternalScan,
        allowAutoResolve,
        limit: safeLimit,
      },
      startedAt,
    },
  });

  let examinedCount = 0;
  let reconciledCount = 0;
  let unresolvedCount = 0;
  let discrepanciesDetectedCount = 0;
  let autoResolvedCount = 0;
  let manualReviewCount = 0;
  const itemResults = [];
  let integritySummary = null;
  let externalScanSummary = null;

  try {
    let targetRefs = Array.isArray(references) ? [...new Set(references.map((r) => String(r || "").trim()).filter(Boolean))] : [];

    if (targetRefs.length === 0) {
      const dateWhere = {
        ...(from ? { gte: new Date(from) } : {}),
        ...(to ? { lte: new Date(to) } : {}),
      };
      const attempts = await prisma.paymentAttempt.findMany({
        where: {
          ...(from || to ? { createdAt: dateWhere } : {}),
          reconciliationStatus: {
            in: [
              RECONCILIATION_STATUSES.UNRECONCILED,
              RECONCILIATION_STATUSES.PENDING_RECONCILIATION,
              RECONCILIATION_STATUSES.FAILED_RECONCILIATION,
              RECONCILIATION_STATUSES.DISCREPANCY_DETECTED,
            ],
          },
        },
        orderBy: { createdAt: "desc" },
        take: safeLimit,
        select: { reference: true },
      });
      targetRefs = attempts.map((a) => a.reference);
    }

    for (const ref of targetRefs) {
      examinedCount += 1;
      const res = await reconcileSingleReference(ref, {
        runId: run.id,
        allowAutoResolve,
        admin,
        paystackVerifyFn,
      });
      itemResults.push({
        reference: res.reference,
        outcome: res.outcome,
        autoResolved: Boolean(res.autoResolved),
        discrepancyType: res.discrepancy?.discrepancyType || null,
        error: res.error || null,
      });

      if (res.outcome === RECONCILIATION_STATUSES.RECONCILED) {
        reconciledCount += 1;
        if (res.autoResolved) autoResolvedCount += 1;
      } else if (res.outcome === RECONCILIATION_STATUSES.REQUIRES_REVIEW || res.outcome === RECONCILIATION_STATUSES.DISCREPANCY_DETECTED) {
        discrepanciesDetectedCount += 1;
        manualReviewCount += 1;
        unresolvedCount += 1;
      } else {
        unresolvedCount += 1;
      }
    }

    if (includeExternalScan && process.env.PAYSTACK_SECRET_KEY) {
      const ext = await scanPaystackTransactionsForOrphansAndDuplicates({
        runId: run.id,
        from,
        to,
        perPage: Math.min(safeLimit, 50),
        listPaystackFn,
      });
      externalScanSummary = {
        scanned: ext.scanned,
        discrepanciesFound: ext.discrepancies.length,
        error: ext.error,
      };
      examinedCount += ext.scanned;
      discrepanciesDetectedCount += ext.discrepancies.length;
      manualReviewCount += ext.discrepancies.length;
    }

    if (includeIntegrityChecks) {
      const integrity = await runInternalFinancialIntegrityChecks({ runId: run.id, limit: 300 });
      integritySummary = {
        walletsChecked: integrity.walletsChecked,
        walletMismatches: integrity.walletMismatches,
        ordersChecked: integrity.ordersChecked,
        orderPaymentMismatches: integrity.orderPaymentMismatches,
        partialPaymentMismatches: integrity.partialPaymentMismatches,
        refundsChecked: integrity.refundsChecked,
        refundMismatches: integrity.refundMismatches,
        vendorOrdersChecked: integrity.vendorOrdersChecked,
        settlementMismatches: integrity.settlementMismatches,
      };
      discrepanciesDetectedCount += integrity.discrepancies.length;
      manualReviewCount += integrity.discrepancies.length;
    }

    const completedAt = new Date();
    const durationMs = completedAt.getTime() - startedAt.getTime();
    const finalStatus = discrepanciesDetectedCount > 0 ? "completed_with_discrepancies" : "completed";

    const updatedRun = await prisma.reconciliationRun.update({
      where: { id: run.id },
      data: {
        status: finalStatus,
        completedAt,
        durationMs,
        examinedCount,
        reconciledCount,
        unresolvedCount,
        discrepanciesDetectedCount,
        autoResolvedCount,
        manualReviewCount,
        summary: {
          integrity: integritySummary,
          externalScan: externalScanSummary,
          sampleResults: itemResults.slice(0, 50),
        },
      },
    });

    if (triggerSource === "admin") {
      await prisma.activityLog.create({
        data: {
          actorId: adminId,
          actorModel: "Admin",
          action: "FINANCE_RECONCILIATION_TRIGGERED",
          targetId: run.id,
          targetModel: "ReconciliationRun",
          metadata: {
            runCode: updatedRun.runCode,
            runType,
            examinedCount,
            reconciledCount,
            discrepanciesDetectedCount,
            autoResolvedCount,
          },
        },
      }).catch(() => {});
    }

    return updatedRun;
  } catch (err) {
    const completedAt = new Date();
    await prisma.reconciliationRun.update({
      where: { id: run.id },
      data: {
        status: "failed",
        completedAt,
        durationMs: completedAt.getTime() - startedAt.getTime(),
        examinedCount,
        reconciledCount,
        unresolvedCount,
        discrepanciesDetectedCount,
        autoResolvedCount,
        manualReviewCount,
        errorMessage: String(err.message || "Reconciliation run failed").slice(0, 1000),
      },
    });
    throw err;
  }
};

/**
 * Controlled manual resolution workflow for an open/requires_review discrepancy.
 * Strictly requires authorization, valid method, and reason — never silently edits balances.
 */
export const resolveDiscrepancy = async ({
  discrepancyId,
  resolutionMethod,
  resolutionReason,
  admin,
}) => {
  if (!discrepancyId || !UUID_RE.test(String(discrepancyId))) {
    const err = new Error("Valid discrepancy ID is required");
    err.statusCode = 400;
    throw err;
  }
  if (!ALLOWED_MANUAL_RESOLUTION_METHODS.has(String(resolutionMethod || ""))) {
    const err = new Error(`Invalid resolutionMethod. Allowed: ${[...ALLOWED_MANUAL_RESOLUTION_METHODS].join(", ")}`);
    err.statusCode = 400;
    throw err;
  }
  const cleanReason = String(resolutionReason || "").trim();
  if (cleanReason.length < 8) {
    const err = new Error("A clear resolution reason (at least 8 characters) is required for auditability.");
    err.statusCode = 400;
    throw err;
  }

  const adminId = admin?._id && UUID_RE.test(String(admin._id))
    ? String(admin._id)
    : admin?.id && UUID_RE.test(String(admin.id))
      ? String(admin.id)
      : null;
  const adminName = admin?.name || admin?.email || "Finance Admin";

  return prisma.$transaction(async (tx) => {
    const existing = await tx.reconciliationDiscrepancy.findUnique({ where: { id: String(discrepancyId) } });
    if (!existing) {
      const err = new Error("Discrepancy not found");
      err.statusCode = 404;
      throw err;
    }
    if (existing.status === "resolved" || existing.status === "dismissed") {
      const err = new Error(`Discrepancy is already '${existing.status}'`);
      err.statusCode = 409;
      throw err;
    }

    const now = new Date();
    const nextStatus = resolutionMethod === "dismissed_with_evidence" ? "dismissed" : "resolved";
    const trail = Array.isArray(existing.auditTrail) ? existing.auditTrail : [];

    const updated = await tx.reconciliationDiscrepancy.update({
      where: { id: existing.id },
      data: {
        status: nextStatus,
        resolutionMethod,
        resolutionReason: cleanReason,
        resolvedByAdminId: adminId,
        resolvedByAdminName: adminName,
        resolvedAt: now,
        auditTrail: [
          ...trail,
          {
            action: nextStatus,
            previousStatus: existing.status,
            method: resolutionMethod,
            reason: cleanReason,
            adminId: adminId || String(admin?._id || ""),
            adminName,
            at: now.toISOString(),
          },
        ],
      },
    });

    if (existing.reference) {
      await tx.paymentAttempt.updateMany({
        where: { reference: existing.reference },
        data: {
          reconciliationStatus: RECONCILIATION_STATUSES.RESOLVED,
          resolvedAt: now,
          resolvedByAdminId: adminId,
          resolutionMethod,
          resolutionReason: cleanReason,
        },
      });
    }

    await tx.activityLog.create({
      data: {
        actorId: adminId,
        actorModel: "Admin",
        action: "FINANCE_DISCREPANCY_RESOLVED",
        targetId: existing.id,
        targetModel: "ReconciliationDiscrepancy",
        metadata: {
          discrepancyType: existing.discrepancyType,
          reference: existing.reference,
          orderCode: existing.orderCode,
          previousStatus: existing.status,
          newStatus: nextStatus,
          resolutionMethod,
          resolutionReason: cleanReason,
          adminName,
        },
      },
    });

    return shapeDiscrepancy(updated);
  }, { isolationLevel: "Serializable" });
};

const shapeDiscrepancy = (row) => ({
  id: row.id,
  runId: row.runId,
  fingerprint: row.fingerprint,
  entityType: row.entityType,
  entityId: row.entityId,
  reference: row.reference,
  orderId: row.orderId,
  orderCode: row.orderCode,
  userId: row.userId,
  discrepancyType: row.discrepancyType,
  severity: row.severity,
  status: row.status,
  internalAmount: row.internalAmountKobo !== null ? toNaira(row.internalAmountKobo) : null,
  externalAmount: row.externalAmountKobo !== null ? toNaira(row.externalAmountKobo) : null,
  internalAmountKobo: row.internalAmountKobo !== null ? toNumber(row.internalAmountKobo) : null,
  externalAmountKobo: row.externalAmountKobo !== null ? toNumber(row.externalAmountKobo) : null,
  internalStatus: row.internalStatus,
  externalStatus: row.externalStatus,
  currency: row.currency,
  summary: row.summary,
  details: row.details || {},
  resolutionMethod: row.resolutionMethod,
  resolutionReason: row.resolutionReason,
  resolvedByAdminId: row.resolvedByAdminId,
  resolvedByAdminName: row.resolvedByAdminName,
  resolvedAt: row.resolvedAt,
  auditTrail: Array.isArray(row.auditTrail) ? row.auditTrail : [],
  detectedAt: row.detectedAt,
  lastSeenAt: row.lastSeenAt,
});

const shapeTransactionRow = (attempt) => ({
  id: attempt.id,
  reference: attempt.reference,
  provider: attempt.provider,
  providerReference: attempt.providerReference || null,
  transactionType: attempt.transactionType || "order_payment",
  paymentMethod: attempt.paymentMethod || attempt.provider || "paystack",
  orderId: attempt.orderId,
  orderCode: attempt.orderCode || attempt.order?.orderCode || null,
  userId: attempt.userId,
  customer: attempt.user
    ? {
        id: attempt.user.id,
        name: attempt.user.fullName || `${attempt.user.firstname || ""} ${attempt.user.lastname || ""}`.trim() || attempt.user.email,
        email: attempt.user.email,
      }
    : null,
  expectedAmount: toNaira(attempt.expectedAmount),
  paidAmount: toNaira(attempt.paidAmount),
  orderTotal: attempt.order ? toNaira(attempt.order.total) : null,
  walletAmount: attempt.order ? toNaira(attempt.order.walletAmountKobo) : 0,
  currency: attempt.currency || "NGN",
  internalPaymentStatus: attempt.order?.paymentStatus || attempt.status,
  attemptStatus: attempt.status,
  externalPaymentStatus: attempt.providerStatus || null,
  reconciliationStatus: attempt.reconciliationStatus || RECONCILIATION_STATUSES.UNRECONCILED,
  discrepancyType: attempt.discrepancyType || null,
  discrepancyNotes: attempt.discrepancyNotes || null,
  failureReason: attempt.failureReason || null,
  verifiedAt: attempt.verifiedAt,
  completedAt: attempt.completedAt,
  refundedAt: attempt.refundedAt,
  reconciledAt: attempt.reconciledAt,
  resolvedAt: attempt.resolvedAt,
  resolutionMethod: attempt.resolutionMethod,
  resolutionReason: attempt.resolutionReason,
  createdAt: attempt.createdAt,
  updatedAt: attempt.updatedAt,
});

export const getReconciliationOverview = async () => {
  await ensurePaymentIntegritySchemaReady();
  const [
    attemptCounts,
    openDiscrepancyByType,
    openDiscrepancyBySeverity,
    webhookStats,
    lastRun,
    totalAttempts,
  ] = await Promise.all([
    prisma.paymentAttempt.groupBy({
      by: ["reconciliationStatus"],
      _count: { _all: true },
    }),
    prisma.reconciliationDiscrepancy.groupBy({
      by: ["discrepancyType"],
      where: { status: { in: ["open", "requires_review"] } },
      _count: { _all: true },
    }),
    prisma.reconciliationDiscrepancy.groupBy({
      by: ["severity"],
      where: { status: { in: ["open", "requires_review"] } },
      _count: { _all: true },
    }),
    prisma.paymentWebhookEvent.groupBy({
      by: ["processingStatus"],
      _count: { _all: true },
    }),
    prisma.reconciliationRun.findFirst({
      orderBy: { startedAt: "desc" },
    }),
    prisma.paymentAttempt.count(),
  ]);

  const byRecStatus = attemptCounts.reduce((acc, row) => {
    acc[row.reconciliationStatus || "unreconciled"] = row._count._all;
    return acc;
  }, {});

  const byDiscType = openDiscrepancyByType.reduce((acc, row) => {
    acc[row.discrepancyType] = row._count._all;
    return acc;
  }, {});

  const bySeverity = openDiscrepancyBySeverity.reduce((acc, row) => {
    acc[row.severity] = row._count._all;
    return acc;
  }, {});

  const openDiscrepanciesTotal = Object.values(byDiscType).reduce((s, n) => s + n, 0);

  return {
    totalTransactions: totalAttempts,
    reconciledCount: (byRecStatus.reconciled || 0) + (byRecStatus.resolved || 0),
    unreconciledCount: byRecStatus.unreconciled || 0,
    pendingReconciliationCount: byRecStatus.pending_reconciliation || 0,
    requiresReviewCount: (byRecStatus.requires_review || 0) + (byRecStatus.discrepancy_detected || 0),
    failedReconciliationCount: byRecStatus.failed_reconciliation || 0,
    openDiscrepanciesTotal,
    discrepanciesByType: byDiscType,
    discrepanciesBySeverity: bySeverity,
    potentialDuplicatesCount: byDiscType[DISCREPANCY_TYPES.DUPLICATE_EXTERNAL_PAYMENT] || 0,
    walletInconsistenciesCount: byDiscType[DISCREPANCY_TYPES.WALLET_INCONSISTENCY] || 0,
    refundDiscrepanciesCount: byDiscType[DISCREPANCY_TYPES.REFUND_INCONSISTENCY] || 0,
    settlementDiscrepanciesCount: byDiscType[DISCREPANCY_TYPES.VENDOR_SETTLEMENT_INCONSISTENCY] || 0,
    webhookStats: webhookStats.reduce((acc, row) => {
      acc[row.processingStatus] = row._count._all;
      return acc;
    }, {}),
    lastRun,
    generatedAt: new Date().toISOString(),
  };
};

export const listReconciliationRuns = async ({ page = 1, limit = 20, status = "", runType = "" } = {}) => {
  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const where = {
    ...(status && status !== "all" ? { status } : {}),
    ...(runType && runType !== "all" ? { runType } : {}),
  };

  const [runs, total] = await Promise.all([
    prisma.reconciliationRun.findMany({
      where,
      orderBy: { startedAt: "desc" },
      skip: (pageNum - 1) * limitNum,
      take: limitNum,
    }),
    prisma.reconciliationRun.count({ where }),
  ]);

  return {
    runs,
    pagination: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    },
  };
};

export const getReconciliationRunDetail = async (runId) => {
  if (!runId || !UUID_RE.test(String(runId))) return null;
  const run = await prisma.reconciliationRun.findUnique({
    where: { id: String(runId) },
    include: {
      discrepancies: {
        orderBy: [{ severity: "asc" }, { detectedAt: "desc" }],
        take: 100,
      },
    },
  });
  if (!run) return null;
  return {
    ...run,
    discrepancies: (run.discrepancies || []).map(shapeDiscrepancy),
  };
};

export const listReconciliationTransactions = async ({
  page = 1,
  limit = 25,
  reconciliationStatus = "",
  paymentStatus = "",
  transactionType = "",
  paymentMethod = "",
  discrepancyType = "",
  from = "",
  to = "",
  search = "",
} = {}) => {
  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.min(Math.max(Number(limit) || 25, 1), 100);

  const where = {
    ...(reconciliationStatus && reconciliationStatus !== "all" ? { reconciliationStatus } : {}),
    ...(paymentStatus && paymentStatus !== "all" ? { status: paymentStatus } : {}),
    ...(transactionType && transactionType !== "all" ? { transactionType } : {}),
    ...(paymentMethod && paymentMethod !== "all" ? { paymentMethod } : {}),
    ...(discrepancyType && discrepancyType !== "all" ? { discrepancyType } : {}),
    ...(from || to
      ? {
          createdAt: {
            ...(from ? { gte: new Date(from) } : {}),
            ...(to ? { lte: new Date(to) } : {}),
          },
        }
      : {}),
  };

  const needle = String(search || "").trim();
  if (needle) {
    where.OR = [
      { reference: { contains: needle, mode: "insensitive" } },
      { orderCode: { contains: needle, mode: "insensitive" } },
      { providerReference: { contains: needle, mode: "insensitive" } },
      { user: { email: { contains: needle, mode: "insensitive" } } },
    ];
  }

  const [rows, total] = await Promise.all([
    prisma.paymentAttempt.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (pageNum - 1) * limitNum,
      take: limitNum,
      include: {
        order: { select: { id: true, orderCode: true, total: true, walletAmountKobo: true, paymentStatus: true, orderStatus: true } },
        user: { select: { id: true, firstname: true, lastname: true, fullName: true, email: true } },
      },
    }),
    prisma.paymentAttempt.count({ where }),
  ]);

  return {
    transactions: rows.map(shapeTransactionRow),
    pagination: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    },
  };
};

export const getReconciliationTransactionDetail = async (idOrRef) => {
  const token = String(idOrRef || "").trim();
  if (!token) return null;

  const attempt = await prisma.paymentAttempt.findFirst({
    where: UUID_RE.test(token) ? { id: token } : { OR: [{ reference: token }, { orderCode: token }] },
    include: {
      order: {
        include: {
          vendorOrders: {
            select: { id: true, restaurantId: true, commission: true, vendorTotal: true, escrowAmount: true, escrowReleased: true, orderStatus: true },
          },
          refunds: true,
          supportRefundSettlements: true,
        },
      },
      user: { select: { id: true, firstname: true, lastname: true, fullName: true, email: true, phone: true } },
    },
  });

  if (!attempt) return null;

  const [walletTransactions, webhookEvents, discrepancies] = await Promise.all([
    prisma.walletTransaction.findMany({
      where: {
        OR: [
          ...(attempt.orderId ? [{ orderId: attempt.orderId }] : []),
          { reference: attempt.reference },
        ],
      },
      orderBy: { date: "desc" },
      take: 30,
      include: { wallet: { select: { ownerModel: true, ownerId: true } } },
    }),
    prisma.paymentWebhookEvent.findMany({
      where: { reference: attempt.reference },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
    prisma.reconciliationDiscrepancy.findMany({
      where: {
        OR: [
          { reference: attempt.reference },
          ...(attempt.orderId ? [{ orderId: attempt.orderId }] : []),
        ],
      },
      orderBy: { detectedAt: "desc" },
      take: 20,
    }),
  ]);

  return {
    transaction: shapeTransactionRow(attempt),
    events: Array.isArray(attempt.events) ? attempt.events : [],
    providerPayload: sanitizeProviderData(attempt.providerPayload),
    order: attempt.order
      ? {
          id: attempt.order.id,
          orderCode: attempt.order.orderCode,
          total: toNaira(attempt.order.total),
          subtotal: toNaira(attempt.order.subtotal),
          deliveryFee: toNaira(attempt.order.deliveryFee),
          serviceFee: toNaira(attempt.order.serviceFee),
          walletAmount: toNaira(attempt.order.walletAmountKobo),
          paystackExpected: toNaira(Math.max(0, Number(attempt.order.total || 0) - Number(attempt.order.walletAmountKobo || 0))),
          paymentStatus: attempt.order.paymentStatus,
          orderStatus: attempt.order.orderStatus,
          paymentReference: attempt.order.paymentReference,
          vendorOrders: (attempt.order.vendorOrders || []).map((vo) => ({
            id: vo.id,
            orderStatus: vo.orderStatus,
            commission: toNaira(vo.commission),
            vendorTotal: toNaira(vo.vendorTotal),
            escrowAmount: toNaira(vo.escrowAmount),
            escrowReleased: vo.escrowReleased,
          })),
          refunds: (attempt.order.refunds || []).map((r) => ({
            id: r.id,
            amount: toNaira(r.amount),
            status: r.status,
            reason: r.reason,
            refundChannel: r.refundChannel,
            reconciliationStatus: r.reconciliationStatus,
            createdAt: r.createdAt,
          })),
        }
      : null,
    walletTransactions: walletTransactions.map((wt) => ({
      id: wt.id,
      ownerModel: wt.wallet?.ownerModel || null,
      type: wt.type,
      transactionType: wt.transactionType,
      amount: toNaira(wt.amount),
      reference: wt.reference,
      idempotencyKey: wt.idempotencyKey,
      description: wt.description,
      date: wt.date,
    })),
    webhookEvents: webhookEvents.map((w) => ({
      id: w.id,
      eventKey: w.eventKey,
      eventType: w.eventType,
      processingStatus: w.processingStatus,
      attemptCount: w.attemptCount,
      lastError: w.lastError,
      processedAt: w.processedAt,
      createdAt: w.createdAt,
    })),
    discrepancies: discrepancies.map(shapeDiscrepancy),
  };
};

export const listReconciliationDiscrepancies = async ({
  page = 1,
  limit = 25,
  status = "",
  severity = "",
  discrepancyType = "",
  entityType = "",
  from = "",
  to = "",
  search = "",
} = {}) => {
  const pageNum = Math.max(Number(page) || 1, 1);
  const limitNum = Math.min(Math.max(Number(limit) || 25, 1), 100);

  const where = {
    ...(status && status !== "all"
      ? status === "unresolved"
        ? { status: { in: ["open", "requires_review"] } }
        : { status }
      : {}),
    ...(severity && severity !== "all" ? { severity } : {}),
    ...(discrepancyType && discrepancyType !== "all" ? { discrepancyType } : {}),
    ...(entityType && entityType !== "all" ? { entityType } : {}),
    ...(from || to
      ? {
          detectedAt: {
            ...(from ? { gte: new Date(from) } : {}),
            ...(to ? { lte: new Date(to) } : {}),
          },
        }
      : {}),
  };

  const needle = String(search || "").trim();
  if (needle) {
    where.OR = [
      { reference: { contains: needle, mode: "insensitive" } },
      { orderCode: { contains: needle, mode: "insensitive" } },
      { summary: { contains: needle, mode: "insensitive" } },
    ];
  }

  const [rows, total] = await Promise.all([
    prisma.reconciliationDiscrepancy.findMany({
      where,
      orderBy: [{ detectedAt: "desc" }],
      skip: (pageNum - 1) * limitNum,
      take: limitNum,
    }),
    prisma.reconciliationDiscrepancy.count({ where }),
  ]);

  return {
    discrepancies: rows.map(shapeDiscrepancy),
    pagination: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    },
  };
};
