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
      entryType: "payout_auto",
      status: { in: ["pending", "processing"] },
    },
    select: { id: true, reference: true },
  });
  if (inFlight) {
    return { skipped: true, reason: `in-flight payout already exists (${inFlight.reference})` };
  }

  let recipientCode = String(source.paystackRecipientCode || "").trim();
  if (!recipientCode) {
    try {
      recipientCode = await ensureMarketerRecipientCode(source);
    } catch (recErr) {
      return {
        skipped: true,
        reason: `could not register Paystack transfer recipient: ${recErr?.response?.data?.message || recErr.message}`,
      };
    }
  }
  if (!recipientCode) {
    return { skipped: true, reason: "verified bank account details missing" };
  }

  const localBypass =
    process.env.NODE_ENV !== "production" && process.env.LOCAL_VENDOR_PAYOUT_BYPASS === "true";

  if (!localBypass) {
    const { sufficient } = await checkPaystackBalance(Number(amountKobo));
    if (!sufficient) {
      throw new Error("Insufficient Paystack platform balance");
    }
  }

  const reference = `${MARKETER_AUTO_PAYOUT_PREFIX}${randomUUID().replace(/-/g, "").toUpperCase()}`;

  // Step 1: Atomically lock source row, verify balance & no in-flight payout, deduct availableBalanceKobo
  const reserved = await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "go_fulfillment_sources" WHERE id = ${source.id}::uuid FOR UPDATE`;

      const fresh = await tx.goFulfillmentSource.findUnique({ where: { id: source.id } });
      if (!fresh || !fresh.isActive) return { error: "marketer source unavailable" };
      if ((fresh.availableBalanceKobo || 0n) < amountKobo) {
        return { error: "available balance changed before reservation" };
      }

      const active = await tx.goSourceLedgerEntry.findFirst({
        where: {
          sourceId: source.id,
          entryType: "payout_auto",
          status: { in: ["pending", "processing"] },
        },
        select: { id: true },
      });
      if (active) return { error: "in-flight payout already exists" };

      await tx.goFulfillmentSource.update({
        where: { id: source.id },
        data: {
          availableBalanceKobo: { decrement: amountKobo },
          lastAutoPayoutAt: new Date(),
          lastAutoPayoutStatus: "processing",
        },
      });

      const entry = await tx.goSourceLedgerEntry.create({
        data: {
          sourceId: source.id,
          entryType: "payout_auto",
          amountKobo,
          status: "processing",
          reference,
          providerStatus: "pending",
          notes: `T+1 auto-payout (${triggerSource}) to ${fresh.bankName || "bank"} ${fresh.bankAccountNumber || ""}`.trim().slice(0, 500),
          createdBy: actorId || null,
        },
      });

      await tx.goAuditEvent.create({
        data: {
          actorId: actorId || null,
          actorRole: actorId ? "finance-admin" : "system",
          action: "go.fulfillment_source.auto_payout_initiated",
          entityType: "GoFulfillmentSource",
          entityId: source.id,
          details: {
            reference,
            amountKobo: String(amountKobo),
            amountNaira: requestedAmountNaira,
            triggerSource,
            recipientCode,
          },
        },
      });

      return { entry };
    },
    { isolationLevel: "Serializable", maxWait: 10000, timeout: 20000 }
  );

  if (reserved.error) {
    return { skipped: true, reason: reserved.error };
  }

  if (localBypass) {
    await prisma.goSourceLedgerEntry.update({
      where: { reference },
      data: {
        transferCode: `local_${reference}`,
        providerStatus: "local_test",
      },
    });
    return {
      success: true,
      reference,
      amount: requestedAmountNaira,
      amountKobo: Number(amountKobo),
      localBypass: true,
    };
  }

  // Step 2: Initiate Paystack Transfer
  try {
    const provider = await initiatePaystackTransfer({
      recipientCode,
      amountKobo: Number(amountKobo),
      reference,
      reason: `MelaChow Go T+1 auto-payout — ${source.name}`,
    });

    await prisma.goSourceLedgerEntry.update({
      where: { reference },
      data: {
        transferCode: provider.transferCode || "",
        providerStatus: provider.status || "pending",
      },
    });

    console.log(
      `✅ [MarketerAutoPayout] Initiated ${source.name} (${source.id}) | ₦${requestedAmountNaira.toLocaleString("en-NG")} | ref: ${reference}`
    );
    return {
      success: true,
      reference,
      transferCode: provider.transferCode,
      amount: requestedAmountNaira,
      amountKobo: Number(amountKobo),
    };
  } catch (error) {
    const definitive = error.response && error.response.status >= 400 && error.response.status < 500;
    const reason = String(error.response?.data?.message || error.message || "Paystack transfer error").slice(0, 500);

    if (definitive) {
      await restoreFailedMarketerPayout(reference, "failed", reason);
      console.error(`❌ [MarketerAutoPayout] Paystack rejected ${reference} for ${source.name}: ${reason}`);
      throw error;
    }

    // Uncertain outcome (timeout / 5xx): keep funds reserved until reconciliation verifies with Paystack
    await prisma.goSourceLedgerEntry.update({
      where: { reference },
      data: {
        providerStatus: "uncertain",
        failureReason: `Submission uncertain: ${reason}`.slice(0, 500),
      },
    });
    console.error(`⚠️ [MarketerAutoPayout] Uncertain outcome for ${reference}; queued for reconciliation.`);
    return { success: true, uncertain: true, reference, amountKobo: Number(amountKobo) };
  }
}

async function restoreFailedMarketerPayout(reference, finalStatus, reason) {
  return prisma.$transaction(
    async (tx) => {
      const entry = await tx.goSourceLedgerEntry.findUnique({ where: { reference } });
      if (!entry) return null;
      if (entry.status === "failed" || entry.status === "reversed" || entry.status === "settled") {
        return entry;
      }

      await tx.$queryRaw`SELECT id FROM "go_fulfillment_sources" WHERE id = ${entry.sourceId}::uuid FOR UPDATE`;

      await tx.goFulfillmentSource.update({
        where: { id: entry.sourceId },
        data: {
          availableBalanceKobo: { increment: entry.amountKobo },
          lastAutoPayoutStatus: finalStatus,
        },
      });

      const updated = await tx.goSourceLedgerEntry.update({
        where: { id: entry.id },
        data: {
          status: finalStatus,
          providerStatus: finalStatus,
          failureReason: String(reason || "Transfer failed").slice(0, 500),
          notes: `${entry.notes} | ${finalStatus.toUpperCase()}: ${String(reason || "Funds restored").slice(0, 200)}`.slice(0, 500),
        },
      });

      await tx.goAuditEvent.create({
        data: {
          actorId: null,
          actorRole: "system",
          action: "go.fulfillment_source.auto_payout_restored",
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

/**
 * Applies Paystack webhook / verification outcome for AUTO_MARKETER_* transfers.
 * Idempotent for transfer.success, transfer.failed, and transfer.reversed.
 */
export async function applyMarketerTransferOutcome({ reference, providerData, source = "webhook" }) {
  await ensureGoFulfillmentSchema();
  if (!reference) return { found: false, reference };

  const entry = await prisma.goSourceLedgerEntry.findUnique({ where: { reference: String(reference) } });
  if (!entry) return { found: false, reference };

  const providerStatus = String(providerData?.status || "").toLowerCase();
  if (!providerStatus) return { found: true, type: "marketer", outcome: "ignored" };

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
              providerStatus: "success",
              failureReason: "CRITICAL: Paystack reported success after local funds were restored",
            },
          });
          return { found: true, type: "marketer", outcome: "manual_review" };
        }

        await tx.$queryRaw`SELECT id FROM "go_fulfillment_sources" WHERE id = ${fresh.sourceId}::uuid FOR UPDATE`;

        await tx.goFulfillmentSource.update({
          where: { id: fresh.sourceId },
          data: {
            totalPaidOutKobo: { increment: fresh.amountKobo },
            lastAutoPayoutStatus: "settled",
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
            action: "go.fulfillment_source.auto_payout_settled",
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
    await restoreFailedMarketerPayout(reference, providerStatus, reason);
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

  return { found: true, type: "marketer", outcome: "manual_review", providerStatus };
}

/**
 * Reconciles stale processing marketer auto-payouts against Paystack Transfer Verify API.
 * Runs inside the 5-minute transfer reconciliation cron alongside Vendor & Rider reconciliation.
 */
export async function reconcileStaleMarketerPayouts({ olderThanMinutes = 10, limit = 50 } = {}) {
  await ensureGoFulfillmentSchema();
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000);
  const rows = await prisma.goSourceLedgerEntry.findMany({
    where: {
      entryType: "payout_auto",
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
