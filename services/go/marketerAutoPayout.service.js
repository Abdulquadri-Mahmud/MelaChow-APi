import { randomUUID } from "crypto";
import prisma from "../../config/prisma.js";
import { ensureGoFulfillmentSchema } from "./goSchemaEnsure.js";
import { MARKETER_PAYOUT_THRESHOLD } from "../../config/payouts.js";
import {
  checkPaystackBalance,
  createTransferRecipient,
  initiatePaystackTransfer,
  verifyPaystackTransfer,
} from "../paystackTransfer.service.js";

const PAYABLE_SOURCE_TYPES = new Set(["marketer", "supermarket"]);
const TERMINAL_FAILURES = new Set(["failed", "reversed"]);
const IN_FLIGHT = new Set(["pending", "processing", "otp"]);

export const MARKETER_AUTO_PAYOUT_PREFIX = "AUTO_MARKETER_";
export const MARKETER_MANUAL_PAYOUT_PREFIX = "MANUAL_MARKETER_";
const SOURCE_PAYOUT_TYPES = ["payout_auto", "payout_manual"];

const providerFailureReason = (data) =>
  String(
    data?.reason ||
      data?.gateway_response ||
      data?.failures?.[0]?.reason ||
      "Paystack transfer failed"
  ).slice(0, 500);

/**
 * Ensures a partnered marketer/supermarket has a Paystack transfer recipient code.
 * Creates and persists one lazily if bank details are complete.
 */
export async function ensureMarketerRecipientCode(source) {
  if (!source || !PAYABLE_SOURCE_TYPES.has(source.sourceType)) return null;
  if (source.paystackRecipientCode && String(source.paystackRecipientCode).trim()) {
    return String(source.paystackRecipientCode).trim();
  }
  const accountNumber = String(source.bankAccountNumber || "").trim();
  const bankCode = String(source.bankCode || "").trim();
  const accountName = String(source.bankAccountName || source.name || "").trim();
  if (!accountNumber || !bankCode || !accountName) return null;

  const recipientCode = await createTransferRecipient({
    name: accountName,
    accountNumber,
    bankCode,
  });

  await prisma.goFulfillmentSource.update({
    where: { id: source.id },
    data: { paystackRecipientCode: recipientCode },
  });

  return recipientCode;
}

/**
 * Lists partnered marketers/supermarkets eligible for the daily T+1 auto-payout sweep.
 */
export async function listEligibleAutoPayoutMarketers() {
  await ensureGoFulfillmentSchema();
  const minKobo = BigInt(Math.max(0, Math.round(MARKETER_PAYOUT_THRESHOLD * 100)));

  const sources = await prisma.goFulfillmentSource.findMany({
    where: {
      isActive: true,
      autoPayoutEnabled: true,
      sourceType: { in: ["marketer", "supermarket"] },
      availableBalanceKobo: minKobo > 0n ? { gte: minKobo } : { gt: 0n },
      bankAccountNumber: { not: "" },
      bankCode: { not: "" },
    },
    select: {
      id: true,
      name: true,
      sourceType: true,
      availableBalanceKobo: true,
      bankName: true,
      bankAccountNumber: true,
      bankAccountName: true,
      bankCode: true,
      paystackRecipientCode: true,
    },
  });

  return sources.filter(
    (s) =>
      String(s.bankAccountNumber || "").trim().length >= 10 &&
      String(s.bankCode || "").trim().length > 0
  );
}

/**
 * Executes a single T+1 automated Paystack payout for a partnered marketer/supermarket.
 * Mirrors Vendor T+1 auto-payout safety:
 *  - Serializable row-locked reservation (prevents double-payouts)
 *  - Guards against in-flight processing payouts
 *  - Checks Paystack platform balance first
 *  - Restores balance automatically on definitive 4xx rejection
 *  - Leaves uncertain 5xx/network errors as "processing" for 5-min reconciliation
 */
export async function processMarketerPayout(sourceId, { actorId = null, triggerSource = "scheduled" } = {}) {
  await ensureGoFulfillmentSchema();
  const source = await prisma.goFulfillmentSource.findUnique({
    where: { id: String(sourceId) },
  });

  if (!source) return { skipped: true, reason: "marketer source not found" };
  if (!source.isActive) return { skipped: true, reason: "marketer source is inactive" };
  if (!PAYABLE_SOURCE_TYPES.has(source.sourceType)) {
    return { skipped: true, reason: "internal warehouse does not receive external payouts" };
  }
  if (triggerSource === "scheduled" && !source.autoPayoutEnabled) {
    return { skipped: true, reason: "auto-payout disabled for this marketer" };
  }

  const thresholdKobo = BigInt(Math.max(0, Math.round(MARKETER_PAYOUT_THRESHOLD * 100)));
  const availableKobo = source.availableBalanceKobo || 0n;
  if (availableKobo <= 0n || availableKobo < thresholdKobo) {
    return { skipped: true, reason: "available balance insufficient at processing time" };
  }

  // Whole naira payout (matches Vendor T+1 auto-payout behavior)
  const requestedAmountNaira = Math.floor(Number(availableKobo) / 100);
  if (requestedAmountNaira <= 0) {
    return { skipped: true, reason: "available balance below ₦1" };
  }
  const amountKobo = BigInt(requestedAmountNaira) * 100n;

  const inFlight = await prisma.goSourceLedgerEntry.findFirst({
    where: {
      sourceId: source.id,
      entryType: { in: SOURCE_PAYOUT_TYPES },
      status: { in: ["pending", "processing", "manual_review"] },
    },
    select: { id: true, reference: true },
  });
  if (inFlight) {
    return { skipped: true, reason: `in-flight payout already exists (${inFlight.reference})` };
  }

  return submitMarketerPayoutTransfer(source, amountKobo, { actorId, triggerSource, payoutKind: "auto" });
}

export async function initiateManualMarketerPayout(sourceId, { amountKobo = null, notes = "", actorId = null } = {}) {
  await ensureGoFulfillmentSchema();
  const source = await prisma.goFulfillmentSource.findUnique({ where: { id: String(sourceId) } });
  if (!source) throw Object.assign(new Error("Fulfillment source not found."), { statusCode: 404 });
  if (!PAYABLE_SOURCE_TYPES.has(source.sourceType)) {
    throw Object.assign(new Error("Internal warehouses do not require external payouts."), { statusCode: 409 });
  }

  const availableKobo = source.availableBalanceKobo || 0n;
  if (availableKobo <= 0n) {
    throw Object.assign(new Error("No available balance to pay for this store."), { statusCode: 409 });
  }

  let payoutAmount;
  try {
    payoutAmount = amountKobo === null || amountKobo === undefined || amountKobo === ""
      ? availableKobo
      : BigInt(String(amountKobo));
  } catch {
    throw Object.assign(new Error("Payout amount must be a valid whole number of kobo."), { statusCode: 400 });
  }
  if (payoutAmount < 100n || payoutAmount > availableKobo) {
    throw Object.assign(new Error("Payout amount must be between ₦1 and the available balance."), { statusCode: 400 });
  }
  if (payoutAmount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw Object.assign(new Error("Payout amount exceeds Paystack's supported amount range."), { statusCode: 400 });
  }

  const result = await submitMarketerPayoutTransfer(source, payoutAmount, {
    actorId,
    triggerSource: "finance_admin",
    payoutKind: "manual",
    notes,
  });
  if (result.skipped) {
    throw Object.assign(new Error(result.reason), { statusCode: 409 });
  }
  return result;
}

async function submitMarketerPayoutTransfer(source, amountKobo, {
  actorId = null,
  triggerSource = "scheduled",
  payoutKind = "auto",
  notes = "",
} = {}) {
  const isManual = payoutKind === "manual";
  const entryType = isManual ? "payout_manual" : "payout_auto";
  const referencePrefix = isManual ? MARKETER_MANUAL_PAYOUT_PREFIX : MARKETER_AUTO_PAYOUT_PREFIX;
  let recipientCode = String(source.paystackRecipientCode || "").trim();
  if (!recipientCode) {
    try {
      recipientCode = await ensureMarketerRecipientCode(source);
    } catch (error) {
      const message = `Could not register Paystack transfer recipient: ${error?.response?.data?.message || error.message}`;
      if (!isManual) return { skipped: true, reason: message };
      throw Object.assign(new Error(message), { statusCode: 502 });
    }
  }
  if (!recipientCode) {
    const reason = "Verified bank account details are missing.";
    if (!isManual) return { skipped: true, reason };
    throw Object.assign(new Error(reason), { statusCode: 409 });
  }

  const localBypass =
    process.env.NODE_ENV !== "production" && process.env.LOCAL_VENDOR_PAYOUT_BYPASS === "true";
  if (!localBypass) {
    let balance;
    try {
      balance = await checkPaystackBalance(Number(amountKobo));
    } catch (error) {
      if (!isManual) throw error;
      throw Object.assign(new Error("Could not verify Paystack balance. No payout was submitted."), { statusCode: 503 });
    }
    if (!balance.sufficient) {
      const error = new Error("Insufficient Paystack platform balance. No payout was submitted.");
      if (!isManual) throw error;
      throw Object.assign(error, { statusCode: 409 });
    }
  }

  const amountNaira = Number(amountKobo) / 100;
  const reference = `${referencePrefix}${randomUUID().replace(/-/g, "").toUpperCase()}`;
  const reserved = await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "go_fulfillment_sources" WHERE id = ${source.id}::uuid FOR UPDATE`;
      const fresh = await tx.goFulfillmentSource.findUnique({ where: { id: source.id } });
      if (!fresh || (!isManual && !fresh.isActive)) return { error: "marketer source unavailable" };
      if (!PAYABLE_SOURCE_TYPES.has(fresh.sourceType)) return { error: "source is not eligible for external payouts" };
      if ((fresh.availableBalanceKobo || 0n) < amountKobo) {
        return { error: "available balance changed before reservation" };
      }

      const active = await tx.goSourceLedgerEntry.findFirst({
        where: {
          sourceId: source.id,
          entryType: { in: SOURCE_PAYOUT_TYPES },
          status: { in: ["pending", "processing", "manual_review"] },
        },
        select: { id: true },
      });
      if (active) return { error: "another payout is pending or requires manual review" };

      await tx.goFulfillmentSource.update({
        where: { id: source.id },
        data: {
          availableBalanceKobo: { decrement: amountKobo },
          ...(!isManual ? { lastAutoPayoutAt: new Date(), lastAutoPayoutStatus: "processing" } : {}),
        },
      });

      const entry = await tx.goSourceLedgerEntry.create({
        data: {
          sourceId: source.id,
          entryType,
          amountKobo,
          status: "processing",
          reference,
          providerStatus: "pending",
          notes: (isManual
            ? `Finance-triggered Paystack payout to ${fresh.bankName || "bank"} ${fresh.bankAccountNumber || ""}${notes ? ` · ${String(notes).trim()}` : ""}`
            : `T+1 auto-payout (${triggerSource}) to ${fresh.bankName || "bank"} ${fresh.bankAccountNumber || ""}`
          ).trim().slice(0, 500),
          createdBy: actorId || null,
        },
      });

      await tx.goAuditEvent.create({
        data: {
          actorId: actorId || null,
          actorRole: actorId ? "finance-admin" : "system",
          action: isManual
            ? "go.fulfillment_source.manual_payout_initiated"
            : "go.fulfillment_source.auto_payout_initiated",
          entityType: "GoFulfillmentSource",
          entityId: source.id,
          details: { reference, amountKobo: String(amountKobo), amountNaira, triggerSource },
        },
      });

      return { entry };
    },
    { isolationLevel: "Serializable", maxWait: 10000, timeout: 20000 }
  );
  if (reserved.error) {
    if (!isManual) return { skipped: true, reason: reserved.error };
    throw Object.assign(new Error(reserved.error), { statusCode: 409 });
  }

  if (localBypass) {
    const entry = await prisma.goSourceLedgerEntry.update({
      where: { reference },
      data: { transferCode: `local_${reference}`, providerStatus: "local_test" },
    });
    return { success: true, reference, amountNaira, amountKobo: Number(amountKobo), localBypass: true, entry };
  }

  try {
    const provider = await initiatePaystackTransfer({
      recipientCode,
      amountKobo: Number(amountKobo),
      reference,
      reason: `MelaChow Go ${isManual ? "finance" : "T+1"} payout — ${source.name}`,
    });
    const entry = await prisma.goSourceLedgerEntry.update({
      where: { reference },
      data: {
        transferCode: provider.transferCode || "",
        providerStatus: provider.status || "pending",
      },
    });
    console.log(`✅ [MarketerPayout] Submitted ${source.name} | ₦${amountNaira.toLocaleString("en-NG")} | ref: ${reference}`);
    return {
      success: true,
      reference,
      transferCode: provider.transferCode,
      amountNaira,
      amountKobo: Number(amountKobo),
      status: entry.status,
      providerStatus: entry.providerStatus,
      entry,
    };
  } catch (error) {
    const definitive = error.response && error.response.status >= 400 && error.response.status < 500;
    const reason = String(error.response?.data?.message || error.message || "Paystack transfer error").slice(0, 500);
    if (definitive) {
      await restoreFailedMarketerPayout(reference, "failed", reason, {
        transferCode: error.response?.data?.data?.transfer_code,
      });
      console.error(`❌ [MarketerPayout] Paystack rejected ${reference} for ${source.name}: ${reason}`);
      if (!isManual) throw error;
      throw Object.assign(new Error(`Paystack rejected the transfer: ${reason}. The balance was restored.`), { statusCode: 502 });
    }

    await prisma.goSourceLedgerEntry.update({
      where: { reference },
      data: {
        providerStatus: "uncertain",
        failureReason: `Submission uncertain: ${reason}`.slice(0, 500),
      },
    });
    console.error(`⚠️ [MarketerPayout] Uncertain submission for ${reference}; funds remain reserved for verification.`);
    return { success: true, uncertain: true, reference, amountKobo: Number(amountKobo), status: "processing" };
  }
}

async function restoreFailedMarketerPayout(reference, finalStatus, reason, { transferCode = "" } = {}) {
  return prisma.$transaction(
    async (tx) => {
      const entry = await tx.goSourceLedgerEntry.findUnique({ where: { reference } });
      if (!entry) return null;
      if (entry.status === "reversed") {
        return entry;
      }
      if (entry.status === "failed" && finalStatus !== "reversed") return entry;

      await tx.$queryRaw`SELECT id FROM "go_fulfillment_sources" WHERE id = ${entry.sourceId}::uuid FOR UPDATE`;

      const wasSettled = entry.status === "settled";
      if (wasSettled && finalStatus !== "reversed") {
        const conflict = await tx.goSourceLedgerEntry.update({
          where: { id: entry.id },
          data: {
            status: "manual_review",
            providerStatus: finalStatus,
            transferCode: String(transferCode || entry.transferCode || ""),
            failureReason: `Paystack reported ${finalStatus} after this payout was recorded as successful. No balance was changed.`,
          },
        });
        if (entry.entryType === "payout_auto") {
          await tx.goFulfillmentSource.update({
            where: { id: entry.sourceId },
            data: { lastAutoPayoutStatus: "manual_review" },
          });
        }
        await tx.goAuditEvent.create({
          data: {
            actorId: null,
            actorRole: "system",
            action: "go.fulfillment_source.payout_status_conflict",
            entityType: "GoFulfillmentSource",
            entityId: entry.sourceId,
            details: { reference, previousStatus: "settled", providerStatus: finalStatus, amountKobo: String(entry.amountKobo) },
          },
        });
        return conflict;
      }

      if (entry.status === "failed" && finalStatus === "reversed") {
        const updated = await tx.goSourceLedgerEntry.update({
          where: { id: entry.id },
          data: {
            status: "reversed",
            providerStatus: "reversed",
            transferCode: String(transferCode || entry.transferCode || ""),
            failureReason: String(reason || "Transfer reversed").slice(0, 500),
          },
        });
        await tx.goAuditEvent.create({
          data: {
            actorId: null,
            actorRole: "system",
            action: "go.fulfillment_source.payout_reversed_after_failure",
            entityType: "GoFulfillmentSource",
            entityId: entry.sourceId,
            details: { reference, amountKobo: String(entry.amountKobo), reason },
          },
        });
        return updated;
      }

      await tx.goFulfillmentSource.update({
        where: { id: entry.sourceId },
        data: {
          availableBalanceKobo: { increment: entry.amountKobo },
          ...(wasSettled ? { totalPaidOutKobo: { decrement: entry.amountKobo } } : {}),
          ...(entry.entryType === "payout_auto" ? { lastAutoPayoutStatus: finalStatus } : {}),
        },
      });

      const updated = await tx.goSourceLedgerEntry.update({
        where: { id: entry.id },
        data: {
          status: finalStatus,
          providerStatus: finalStatus,
          transferCode: String(transferCode || entry.transferCode || ""),
          failureReason: String(reason || "Transfer failed").slice(0, 500),
          notes: `${entry.notes} | ${finalStatus.toUpperCase()}: ${String(reason || "Funds restored").slice(0, 200)}`.slice(0, 500),
        },
      });

      await tx.goAuditEvent.create({
        data: {
          actorId: null,
          actorRole: "system",
          action: entry.entryType === "payout_auto"
            ? "go.fulfillment_source.auto_payout_restored"
            : finalStatus === "reversed"
              ? "go.fulfillment_source.manual_payout_reversed"
              : "go.fulfillment_source.manual_payout_failed",
          entityType: "GoFulfillmentSource",
          entityId: entry.sourceId,
          details: { reference, finalStatus, amountKobo: String(entry.amountKobo), reason },
        },
      });

      return updated;
    },
    { isolationLevel: "Serializable", maxWait: 10000, timeout: 20000 }
  );
}

const payoutProviderMismatch = (entry, reference, providerData) => {
  if (String(providerData?.reference || "") !== String(reference)) {
    return "Paystack reference is missing or does not match the ledger reference.";
  }
  const amountText = String(providerData?.amount ?? "");
  if (!/^\d+$/.test(amountText)) {
    return "Paystack did not return a valid transfer amount.";
  }
  if (BigInt(amountText) !== BigInt(entry.amountKobo)) {
    return `Paystack amount mismatch: expected ${entry.amountKobo} kobo, received ${amountText} kobo.`;
  }
  if (String(providerData?.currency || "").toUpperCase() !== "NGN") {
    return "Paystack currency is missing or is not NGN.";
  }
  return "";
};

async function markPayoutManualReview(entry, providerData, reason) {
  return prisma.$transaction(
    async (tx) => {
      const fresh = await tx.goSourceLedgerEntry.findUnique({ where: { id: entry.id } });
      if (!fresh) return { found: false };
      const terminalStatus = ["failed", "reversed"].includes(fresh.status)
        ? fresh.status
        : "manual_review";
      const updated = await tx.goSourceLedgerEntry.update({
        where: { id: fresh.id },
        data: {
          status: terminalStatus,
          providerStatus: String(providerData?.status || fresh.providerStatus || ""),
          transferCode: String(providerData?.transfer_code || fresh.transferCode || ""),
          failureReason: `PAYSTACK VERIFICATION REVIEW: ${reason}`.slice(0, 500),
        },
      });
      await tx.goAuditEvent.create({
        data: {
          actorId: null,
          actorRole: "system",
          action: "go.fulfillment_source.payout_verification_review",
          entityType: "GoFulfillmentSource",
          entityId: fresh.sourceId,
          details: { reference: fresh.reference, amountKobo: String(fresh.amountKobo), reason },
        },
      });
      if (fresh.entryType === "payout_auto") {
        await tx.goFulfillmentSource.update({
          where: { id: fresh.sourceId },
          data: { lastAutoPayoutStatus: "manual_review" },
        });
      }
      return { found: true, type: "marketer", outcome: "manual_review", entry: updated };
    },
    { isolationLevel: "Serializable", maxWait: 10000, timeout: 20000 }
  );
}

/**
 * Applies Paystack webhook / verification outcomes for Go source payouts.
 * Idempotent for transfer.success, transfer.failed, and transfer.reversed.
 */
export async function applyMarketerTransferOutcome({ reference, providerData, source = "webhook" }) {
  await ensureGoFulfillmentSchema();
  if (!reference) return { found: false, reference };

  const entry = await prisma.goSourceLedgerEntry.findUnique({ where: { reference: String(reference) } });
  if (!entry) return { found: false, reference };

  const providerStatus = String(providerData?.status || "").toLowerCase();
  if (!providerStatus) {
    return markPayoutManualReview(entry, providerData, "Paystack returned a transfer without a status.");
  }

  if (providerStatus === "success" || TERMINAL_FAILURES.has(providerStatus)) {
    const mismatch = payoutProviderMismatch(entry, reference, providerData);
    if (mismatch) return markPayoutManualReview(entry, providerData, mismatch);
  }

  if (providerStatus === "success") {
    const result = await prisma.$transaction(
      async (tx) => {
        const fresh = await tx.goSourceLedgerEntry.findUnique({ where: { id: entry.id } });
        if (!fresh) return { found: false };
        if (fresh.status === "settled") {
          return { found: true, type: "marketer", outcome: "matched", alreadySettled: true };
        }
        if (TERMINAL_FAILURES.has(fresh.status)) {
          await tx.goSourceLedgerEntry.update({
            where: { id: fresh.id },
            data: {
              status: "manual_review",
              providerStatus: "success",
              transferCode: String(providerData?.transfer_code || fresh.transferCode || ""),
              failureReason: "CRITICAL: Paystack reported success after local funds were restored",
            },
          });
          if (fresh.entryType === "payout_auto") {
            await tx.goFulfillmentSource.update({
              where: { id: fresh.sourceId },
              data: { lastAutoPayoutStatus: "manual_review" },
            });
          }
          await tx.goAuditEvent.create({
            data: {
              actorId: null,
              actorRole: "system",
              action: "go.fulfillment_source.payout_success_after_restore",
              entityType: "GoFulfillmentSource",
              entityId: fresh.sourceId,
              details: { reference, amountKobo: String(fresh.amountKobo), source },
            },
          });
          return { found: true, type: "marketer", outcome: "manual_review" };
        }

        await tx.$queryRaw`SELECT id FROM "go_fulfillment_sources" WHERE id = ${fresh.sourceId}::uuid FOR UPDATE`;

        await tx.goFulfillmentSource.update({
          where: { id: fresh.sourceId },
          data: {
            totalPaidOutKobo: { increment: fresh.amountKobo },
            ...(fresh.entryType === "payout_auto" ? { lastAutoPayoutStatus: "settled" } : {}),
          },
        });

        await tx.goSourceLedgerEntry.update({
          where: { id: fresh.id },
          data: {
            status: "settled",
            providerStatus: "success",
            transferCode: String(providerData?.transfer_code || fresh.transferCode || ""),
            failureReason: "",
          },
        });

        await tx.goAuditEvent.create({
          data: {
            actorId: null,
            actorRole: "system",
            action: fresh.entryType === "payout_auto"
              ? "go.fulfillment_source.auto_payout_settled"
              : "go.fulfillment_source.manual_payout_settled",
            entityType: "GoFulfillmentSource",
            entityId: fresh.sourceId,
            details: { reference, source, amountKobo: String(fresh.amountKobo) },
          },
        });

        return { found: true, type: "marketer", outcome: "matched", providerStatus };
      },
      { isolationLevel: "Serializable", maxWait: 10000, timeout: 20000 }
    );

    console.log(`✅ [MarketerAutoPayout] Transfer settled via ${source}: ${reference}`);
    return result;
  }

  if (TERMINAL_FAILURES.has(providerStatus)) {
    const reason = providerFailureReason(providerData);
    await restoreFailedMarketerPayout(reference, providerStatus, reason, {
      transferCode: providerData?.transfer_code,
    });
    console.log(`💸 [MarketerAutoPayout] Transfer ${providerStatus} via ${source}: ${reference} — funds restored`);
    return { found: true, type: "marketer", outcome: "matched", providerStatus };
  }

  if (IN_FLIGHT.has(providerStatus)) {
    await prisma.goSourceLedgerEntry.update({
      where: { id: entry.id },
      data: {
        providerStatus,
        transferCode: String(providerData?.transfer_code || entry.transferCode || ""),
      },
    });
    return { found: true, type: "marketer", outcome: "matched", providerStatus };
  }

  return markPayoutManualReview(entry, providerData, `Unrecognized Paystack transfer status: ${providerStatus}.`);
}

export async function verifyMarketerPayout(sourceId, entryId) {
  await ensureGoFulfillmentSchema();
  const entry = await prisma.goSourceLedgerEntry.findFirst({
    where: {
      id: String(entryId),
      sourceId: String(sourceId),
      entryType: { in: SOURCE_PAYOUT_TYPES },
    },
  });
  if (!entry) throw Object.assign(new Error("Paystack payout ledger entry not found."), { statusCode: 404 });

  let providerData;
  try {
    providerData = await verifyPaystackTransfer(entry.reference);
  } catch (error) {
    throw Object.assign(new Error("Could not verify this payout with Paystack. No ledger balance was changed."), {
      statusCode: 502,
      cause: error,
    });
  }
  if (!providerData) {
    throw Object.assign(new Error("Paystack returned no transfer record for this reference. No ledger balance was changed."), {
      statusCode: 502,
    });
  }

  const outcome = await applyMarketerTransferOutcome({
    reference: entry.reference,
    providerData,
    source: "admin_manual",
  });
  const updatedEntry = await prisma.goSourceLedgerEntry.findUnique({ where: { id: entry.id } });
  return { entry: updatedEntry, outcome };
}

/**
 * Reconciles stale Go source payouts against the Paystack Transfer Verify API.
 * Runs inside the 5-minute transfer reconciliation cron alongside Vendor & Rider reconciliation.
 */
export async function reconcileStaleMarketerPayouts({ olderThanMinutes = 10, limit = 50 } = {}) {
  await ensureGoFulfillmentSchema();
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000);
  const rows = await prisma.goSourceLedgerEntry.findMany({
    where: {
      entryType: { in: SOURCE_PAYOUT_TYPES },
      status: { in: ["pending", "processing"] },
      updatedAt: { lte: cutoff },
    },
    orderBy: { updatedAt: "asc" },
    take: limit,
    select: { reference: true },
  });

  const summary = { checked: 0, reconciled: 0, manualReview: 0, errors: [] };
  for (const row of rows) {
    summary.checked += 1;
    try {
      const providerData = await verifyPaystackTransfer(row.reference);
      const result = await applyMarketerTransferOutcome({
        reference: row.reference,
        providerData,
        source: "scheduled",
      });
      summary.reconciled += 1;
      if (result?.outcome === "manual_review") summary.manualReview += 1;
    } catch (error) {
      summary.errors.push({ reference: row.reference, message: error.message });
    }
  }
  return summary;
}
