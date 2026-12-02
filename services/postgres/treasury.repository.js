import prisma from "../../config/prisma.js";
import { adminFinanceRepository } from "./adminFinance.repository.js";
import { platformConfigRepository } from "./platformConfig.repository.js";
import { ensureTreasuryAndPromoSchemaReady } from "./treasuryAndPromoSchema.js";
import {
  PROPOSAL_DEFAULT_BUCKETS,
  calculateBucketRollup,
  calculateCashVsLiabilityReconciliation,
  calculateMonthlyBillsSummary,
  calculateMonthlyInvestorPayout,
  calculatePoolCashSummary,
  computeOperatingMonthNumber,
  koboToNaira,
  nairaToKobo,
} from "./treasuryMath.js";

const extractNetRevenueKobo = (financeResponse) => {
  const payload = financeResponse?.data || financeResponse || {};
  const raw = Number(payload.netPlatformOrderRevenue ?? payload.combinedPlatformRevenue ?? payload.platformRevenue ?? 0);
  if (!Number.isFinite(raw)) return 0;
  return payload.moneyUnit === "kobo" ? Math.round(raw) : nairaToKobo(raw);
};

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeUuid = (v) => (v && uuidRe.test(String(v)) ? String(v) : null);

/**
 * Recursively serializes BigInt/Date values so Prisma snapshots store cleanly in JSONB.
 */
const serializeSnapshot = (obj) => {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "bigint") return Number(obj);
  if (obj instanceof Date) return obj.toISOString();
  if (Array.isArray(obj)) return obj.map(serializeSnapshot);
  if (typeof obj === "object") {
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, serializeSnapshot(v)]));
  }
  return obj;
};

const writeAudit = async (tx, { entityType, entityId, action, actor, reason = "", before = null, after }) => {
  await tx.financeAuditLog.create({
    data: {
      entityType,
      entityId: String(entityId),
      action,
      actorAdminId: safeUuid(actor?.adminId),
      actorName: String(actor?.name || actor?.email || "Admin"),
      actorRole: String(actor?.role || "finance-admin"),
      reason: String(reason || "").trim(),
      beforeSnapshot: before ? serializeSnapshot(before) : undefined,
      afterSnapshot: serializeSnapshot(after),
    },
  });
};

const shapeTranche = (t) => ({
  id: t.id,
  poolId: t.poolId,
  investorName: t.investorName,
  amount: koboToNaira(t.amount),
  receivedAt: t.receivedAt,
  paymentMethod: t.paymentMethod,
  reference: t.reference,
  receiptUrl: t.receiptUrl,
  notes: t.notes,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});

const shapeExpense = (e) => ({
  id: e.id,
  poolId: e.poolId,
  bucketId: e.bucketId,
  lineItemId: e.lineItemId,
  bucketName: e.bucket?.name || null,
  lineItemName: e.lineItem?.name || null,
  poolName: e.pool?.name || null,
  fundingSource: e.fundingSource,
  category: e.category,
  title: e.title,
  description: e.description,
  vendorPayee: e.vendorPayee,
  quantity: Number(e.quantity || 1),
  unitCost: koboToNaira(e.unitCost),
  totalAmount: koboToNaira(e.totalAmount),
  spentAt: e.spentAt,
  receiptUrl: e.receiptUrl,
  receiptPublicId: e.receiptPublicId,
  assetTag: e.assetTag,
  assetStatus: e.assetStatus,
  assignedTo: e.assignedTo,
  notes: e.notes,
  createdAt: e.createdAt,
  updatedAt: e.updatedAt,
});

const shapeBill = (b) => ({
  id: b.id,
  monthKey: b.monthKey,
  category: b.category,
  label: b.label,
  budgetedCap: koboToNaira(b.budgetedCap),
  actualAmount: koboToNaira(b.actualAmount),
  fundingSource: b.fundingSource,
  paymentStatus: b.paymentStatus,
  paidAt: b.paidAt,
  receiptUrl: b.receiptUrl,
  notes: b.notes,
  createdAt: b.createdAt,
  updatedAt: b.updatedAt,
});

const shapePayout = (p) => ({
  id: p.id,
  poolId: p.poolId,
  monthKey: p.monthKey,
  operatingMonthNumber: p.operatingMonthNumber,
  netOrderRevenue: koboToNaira(p.netOrderRevenue),
  operatingBillsTotal: koboToNaira(p.operatingBillsTotal),
  monthlyNetProfit: koboToNaira(p.monthlyNetProfit),
  profitSharePct: p.profitSharePct,
  calculatedPayout: koboToNaira(p.calculatedPayout),
  actualPaidAmount: koboToNaira(p.actualPaidAmount),
  companyRetainedProfit: koboToNaira(Number(p.monthlyNetProfit) - Number(p.actualPaidAmount || p.calculatedPayout)),
  status: p.status,
  paidAt: p.paidAt,
  paymentReference: p.paymentReference,
  receiptUrl: p.receiptUrl,
  notes: p.notes,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

const monthKeyRange = (monthKey) => {
  const [yStr, mStr] = String(monthKey).split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) {
    throw new Error("monthKey must be in YYYY-MM format");
  }
  const startDate = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
  const endDate = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
  return { startDate, endDate };
};

/**
 * IMMUTABLE ACCOUNTING REPOSITORY — CREATE & EDIT ONLY.
 * NO DELETE OPERATIONS EXIST IN THIS MODULE BY DESIGN.
 */
export const treasuryRepository = {
  // ── 1. OVERVIEW DASHBOARD ────────────────────────────────────────────────
  async getTreasuryOverview({ poolId = null, monthKey = null } = {}) {
    await ensureTreasuryAndPromoSchemaReady();
    const activeMonthKey = monthKey || new Date().toISOString().slice(0, 7);
    const [pools, allExpenses, allBills, config, walletAggs, unreleasedEscrowAgg, cumulativeFinance] =
      await Promise.all([
        prisma.investorFundingPool.findMany({
          include: {
            tranches: { orderBy: { receivedAt: "desc" } },
            buckets: {
              orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
              include: { lineItems: { orderBy: { createdAt: "asc" } } },
            },
            payouts: { orderBy: { monthKey: "asc" } },
          },
          orderBy: { createdAt: "desc" },
        }),
        prisma.capitalExpense.findMany({
          include: {
            bucket: { select: { name: true } },
            lineItem: { select: { name: true } },
            pool: { select: { name: true } },
          },
          orderBy: { spentAt: "desc" },
        }),
        prisma.monthlyOperatingBill.findMany({ orderBy: [{ monthKey: "desc" }, { createdAt: "desc" }] }),
        platformConfigRepository.getRuntimeConfig(),
        prisma.wallet.groupBy({
          by: ["ownerModel"],
          _sum: { balance: true },
        }),
        prisma.vendorOrder.aggregate({
          where: { escrowReleased: false, orderStatus: { notIn: ["cancelled", "failed", "refunded"] } },
          _sum: { escrowAmount: true },
        }),
        adminFinanceRepository.getRevenueSummary({}),
      ]);

    const selectedPool = (poolId ? pools.find((p) => p.id === poolId) : pools[0]) || null;

    // Spend by funding source across ALL recorded expenses
    let founderSpentKobo = 0;
    let investorExpensesAllKobo = 0;
    let operatingExpensesAllKobo = 0;
    for (const e of allExpenses) {
      const amt = Number(e.totalAmount || 0);
      if (e.fundingSource === "FOUNDER_OUT_OF_POCKET") founderSpentKobo += amt;
      else if (e.fundingSource === "INVESTOR_POOL") investorExpensesAllKobo += amt;
      else operatingExpensesAllKobo += amt;
    }

    let investorBillsAllKobo = 0;
    let operatingBillsAllKobo = 0;
    let founderBillsAllKobo = 0;
    for (const b of allBills) {
      const amt = Number(b.actualAmount || 0);
      if (b.fundingSource === "INVESTOR_POOL") investorBillsAllKobo += amt;
      else if (b.fundingSource === "FOUNDER_OUT_OF_POCKET") founderBillsAllKobo += amt;
      else operatingBillsAllKobo += amt;
    }

    // Selected pool details
    let poolDetail = null;
    if (selectedPool) {
      const poolExpenses = allExpenses.filter(
        (e) => e.poolId === selectedPool.id || (e.fundingSource === "INVESTOR_POOL" && !e.poolId)
      );
      const poolCapitalSpentKobo = poolExpenses.reduce((s, e) => s + Number(e.totalAmount || 0), 0);
      const poolPayoutsPaidKobo = selectedPool.payouts.reduce((s, p) => s + Number(p.actualPaidAmount || 0), 0);

      const summary = calculatePoolCashSummary({
        targetAmountKobo: selectedPool.targetAmount,
        collectedKobo: selectedPool.collectedAmount,
        investorSpentKobo: poolCapitalSpentKobo,
        investorBillsSpentKobo: investorBillsAllKobo,
        returnCapMultiplier: selectedPool.returnCapMultiplier,
        cumulativePayoutKobo: poolPayoutsPaidKobo,
      });

      const buckets = selectedPool.buckets.map((b) =>
        calculateBucketRollup(b, b.lineItems || [], poolExpenses)
      );

      poolDetail = {
        id: selectedPool.id,
        name: selectedPool.name,
        investorName: selectedPool.investorName,
        startDate: selectedPool.startDate,
        gracePeriodMonths: selectedPool.gracePeriodMonths,
        profitSharePct: selectedPool.profitSharePct,
        returnCapMultiplier: selectedPool.returnCapMultiplier,
        status: selectedPool.status,
        notes: selectedPool.notes,
        summary,
        tranches: selectedPool.tranches.map(shapeTranche),
        buckets,
        payouts: selectedPool.payouts.map(shapePayout),
        totalAllocatedAcrossBuckets: Number(
          buckets.reduce((s, b) => s + b.allocatedAmount, 0).toFixed(2)
        ),
      };
    }

    // Monthly bills for selected month
    const monthBills = allBills.filter((b) => b.monthKey === activeMonthKey);
    const monthlyBillsSummary = calculateMonthlyBillsSummary(
      monthBills,
      config?.monthlyFixedOpExBudget || 265000
    );

    // Cash vs Liability Reconciliation
    const vendorWalletKobo = Number(walletAggs.find((w) => w.ownerModel === "Vendor")?._sum?.balance || 0);
    const riderWalletKobo = Number(walletAggs.find((w) => w.ownerModel === "Rider")?._sum?.balance || 0);
    const unreleasedEscrowKobo = Number(unreleasedEscrowAgg?._sum?.escrowAmount || 0);
    const totalCollectedAllKobo = pools.reduce((s, p) => s + Number(p.collectedAmount || 0), 0);
    const totalPayoutsPaidAllKobo = pools.reduce(
      (s, p) => s + p.payouts.reduce((ps, pay) => ps + Number(pay.actualPaidAmount || 0), 0),
      0
    );
    const investorPoolCashRemainingKobo =
      totalCollectedAllKobo - investorExpensesAllKobo - investorBillsAllKobo;
    const cumulativeNetOrderRevenueKobo = extractNetRevenueKobo(cumulativeFinance);

    const reconciliation = calculateCashVsLiabilityReconciliation({
      investorPoolCashRemainingKobo,
      cumulativeNetOrderRevenueKobo,
      operatingFundedBillsKobo: operatingBillsAllKobo,
      operatingFundedExpensesKobo: operatingExpensesAllKobo,
      investorPayoutsPaidKobo: totalPayoutsPaidAllKobo,
      vendorWalletLiabilityKobo: vendorWalletKobo,
      riderWalletLiabilityKobo: riderWalletKobo,
      unreleasedEscrowKobo,
    });

    return {
      activeMonthKey,
      pools: pools.map((p) => ({
        id: p.id,
        name: p.name,
        investorName: p.investorName,
        targetAmount: koboToNaira(p.targetAmount),
        collectedAmount: koboToNaira(p.collectedAmount),
        returnCapMultiplier: p.returnCapMultiplier,
        profitSharePct: p.profitSharePct,
        gracePeriodMonths: p.gracePeriodMonths,
        startDate: p.startDate,
        status: p.status,
      })),
      selectedPool: poolDetail,
      spendByFundingSource: {
        investorPoolCapital: koboToNaira(investorExpensesAllKobo),
        investorPoolBills: koboToNaira(investorBillsAllKobo),
        investorPoolTotal: koboToNaira(investorExpensesAllKobo + investorBillsAllKobo),
        founderOutOfPocket: koboToNaira(founderSpentKobo + founderBillsAllKobo),
        operatingRevenue: koboToNaira(operatingExpensesAllKobo + operatingBillsAllKobo),
        grandTotalSpent: koboToNaira(
          investorExpensesAllKobo +
            investorBillsAllKobo +
            founderSpentKobo +
            founderBillsAllKobo +
            operatingExpensesAllKobo +
            operatingBillsAllKobo
        ),
      },
      monthlyBills: {
        monthKey: activeMonthKey,
        summary: monthlyBillsSummary,
        items: monthBills.map(shapeBill),
      },
      recentExpenses: allExpenses.slice(0, 50).map(shapeExpense),
      assetCount: allExpenses.filter((e) => e.assetStatus && e.assetStatus !== "N_A").length,
      reconciliation,
    };
  },

  // ── 2. FUNDING POOLS (CREATE & UPDATE ONLY) ──────────────────────────────
  async createFundingPool(payload, actor) {
    return prisma.$transaction(async (tx) => {
      const created = await tx.investorFundingPool.create({
        data: {
          name: String(payload.name).trim(),
          investorName: String(payload.investorName || "").trim(),
          targetAmount: BigInt(nairaToKobo(payload.targetAmount || 3675800)),
          collectedAmount: BigInt(0),
          returnCapMultiplier: Number(payload.returnCapMultiplier || 1.5),
          profitSharePct: Number(payload.profitSharePct ?? 25),
          gracePeriodMonths: Math.max(0, Math.round(Number(payload.gracePeriodMonths ?? 3))),
          startDate: payload.startDate ? new Date(payload.startDate) : new Date(),
          status: payload.status || "ACTIVE",
          notes: String(payload.notes || "").trim(),
          createdByAdminId: safeUuid(actor?.adminId),
        },
      });
      await writeAudit(tx, {
        entityType: "FUNDING_POOL",
        entityId: created.id,
        action: "CREATE",
        actor,
        reason: payload.reason || "Created investor funding pool",
        after: created,
      });
      return {
        ...created,
        targetAmount: koboToNaira(created.targetAmount),
        collectedAmount: koboToNaira(created.collectedAmount),
      };
    });
  },

  async updateFundingPool(poolId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.investorFundingPool.findUnique({ where: { id: poolId } });
      if (!existing) return null;
      const updated = await tx.investorFundingPool.update({
        where: { id: poolId },
        data: {
          ...(payload.name !== undefined && { name: String(payload.name).trim() }),
          ...(payload.investorName !== undefined && { investorName: String(payload.investorName).trim() }),
          ...(payload.targetAmount !== undefined && { targetAmount: BigInt(nairaToKobo(payload.targetAmount)) }),
          ...(payload.returnCapMultiplier !== undefined && { returnCapMultiplier: Number(payload.returnCapMultiplier) }),
          ...(payload.profitSharePct !== undefined && { profitSharePct: Number(payload.profitSharePct) }),
          ...(payload.gracePeriodMonths !== undefined && {
            gracePeriodMonths: Math.max(0, Math.round(Number(payload.gracePeriodMonths))),
          }),
          ...(payload.startDate !== undefined && { startDate: new Date(payload.startDate) }),
          ...(payload.status !== undefined && { status: String(payload.status) }),
          ...(payload.notes !== undefined && { notes: String(payload.notes).trim() }),
        },
      });
      await writeAudit(tx, {
        entityType: "FUNDING_POOL",
        entityId: updated.id,
        action: "UPDATE",
        actor,
        reason: payload.reason || "Updated funding pool terms",
        before: existing,
        after: updated,
      });
      return {
        ...updated,
        targetAmount: koboToNaira(updated.targetAmount),
        collectedAmount: koboToNaira(updated.collectedAmount),
      };
    });
  },

  // ── 3. INVESTOR TRANCHES (CREATE & UPDATE ONLY) ──────────────────────────
  async createTranche(poolId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const pool = await tx.investorFundingPool.findUnique({ where: { id: poolId } });
      if (!pool) return null;

      const created = await tx.investorTranche.create({
        data: {
          poolId,
          investorName: String(payload.investorName || pool.investorName || "Investor").trim(),
          amount: BigInt(nairaToKobo(payload.amount)),
          receivedAt: payload.receivedAt ? new Date(payload.receivedAt) : new Date(),
          paymentMethod: String(payload.paymentMethod || "BANK_TRANSFER"),
          reference: String(payload.reference || "").trim(),
          receiptUrl: payload.receiptUrl || null,
          notes: String(payload.notes || "").trim(),
          recordedByAdminId: safeUuid(actor?.adminId),
        },
      });

      const sumAgg = await tx.investorTranche.aggregate({
        where: { poolId },
        _sum: { amount: true },
      });
      await tx.investorFundingPool.update({
        where: { id: poolId },
        data: { collectedAmount: sumAgg._sum.amount || BigInt(0) },
      });

      await writeAudit(tx, {
        entityType: "INVESTOR_TRANCHE",
        entityId: created.id,
        action: "CREATE",
        actor,
        reason: payload.reason || "Recorded investor funding tranche",
        after: created,
      });

      return shapeTranche(created);
    });
  },

  async updateTranche(trancheId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.investorTranche.findUnique({ where: { id: trancheId } });
      if (!existing) return null;

      const updated = await tx.investorTranche.update({
        where: { id: trancheId },
        data: {
          ...(payload.investorName !== undefined && { investorName: String(payload.investorName).trim() }),
          ...(payload.amount !== undefined && { amount: BigInt(nairaToKobo(payload.amount)) }),
          ...(payload.receivedAt !== undefined && { receivedAt: new Date(payload.receivedAt) }),
          ...(payload.paymentMethod !== undefined && { paymentMethod: String(payload.paymentMethod) }),
          ...(payload.reference !== undefined && { reference: String(payload.reference).trim() }),
          ...(payload.receiptUrl !== undefined && { receiptUrl: payload.receiptUrl || null }),
          ...(payload.notes !== undefined && { notes: String(payload.notes).trim() }),
        },
      });

      const sumAgg = await tx.investorTranche.aggregate({
        where: { poolId: existing.poolId },
        _sum: { amount: true },
      });
      await tx.investorFundingPool.update({
        where: { id: existing.poolId },
        data: { collectedAmount: sumAgg._sum.amount || BigInt(0) },
      });

      await writeAudit(tx, {
        entityType: "INVESTOR_TRANCHE",
        entityId: updated.id,
        action: "UPDATE",
        actor,
        reason: payload.reason || "Updated investor funding tranche",
        before: existing,
        after: updated,
      });

      return shapeTranche(updated);
    });
  },

  // ── 4. BUDGET BUCKETS & GRANULAR LINE ITEMS (CREATE & UPDATE ONLY) ───────
  async seedProposalDefaultBuckets(poolId, actor) {
    return prisma.$transaction(async (tx) => {
      const pool = await tx.investorFundingPool.findUnique({
        where: { id: poolId },
        include: { buckets: true },
      });
      if (!pool) return null;

      const existingCodes = new Set(pool.buckets.map((b) => b.code));
      const createdBuckets = [];

      for (const preset of PROPOSAL_DEFAULT_BUCKETS) {
        if (existingCodes.has(preset.code)) continue;
        const bucket = await tx.budgetBucket.create({
          data: {
            poolId,
            code: preset.code,
            name: preset.name,
            description: preset.description,
            allocatedAmount: BigInt(nairaToKobo(preset.allocatedNaira)),
            sortOrder: preset.sortOrder,
            status: "ACTIVE",
            createdByAdminId: safeUuid(actor?.adminId),
          },
        });
        await writeAudit(tx, {
          entityType: "BUDGET_BUCKET",
          entityId: bucket.id,
          action: "CREATE",
          actor,
          reason: "Seeded proposal default budget bucket",
          after: bucket,
        });

        for (const li of preset.lineItems) {
          const unitCostKobo = nairaToKobo(li.unitCostNaira);
          const allocKobo = unitCostKobo * li.quantity;
          const lineItem = await tx.budgetLineItem.create({
            data: {
              bucketId: bucket.id,
              name: li.name,
              description: li.description || "",
              quantity: li.quantity,
              unitCost: BigInt(unitCostKobo),
              allocatedAmount: BigInt(allocKobo),
              status: "PLANNED",
              createdByAdminId: safeUuid(actor?.adminId),
            },
          });
          await writeAudit(tx, {
            entityType: "BUDGET_LINE_ITEM",
            entityId: lineItem.id,
            action: "CREATE",
            actor,
            reason: "Seeded proposal default line item",
            after: lineItem,
          });
        }
        createdBuckets.push(bucket.name);
      }

      return { createdCount: createdBuckets.length, createdBuckets };
    });
  },

  async createBudgetBucket(poolId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const pool = await tx.investorFundingPool.findUnique({ where: { id: poolId } });
      if (!pool) return null;

      const created = await tx.budgetBucket.create({
        data: {
          poolId,
          code: String(payload.code || payload.name || "")
            .trim()
            .toUpperCase()
            .replace(/[^A-Z0-9]+/g, "_")
            .slice(0, 40),
          name: String(payload.name).trim(),
          description: String(payload.description || "").trim(),
          allocatedAmount: BigInt(nairaToKobo(payload.allocatedAmount || 0)),
          sortOrder: Number(payload.sortOrder || 0),
          status: payload.status || "ACTIVE",
          createdByAdminId: safeUuid(actor?.adminId),
        },
      });

      await writeAudit(tx, {
        entityType: "BUDGET_BUCKET",
        entityId: created.id,
        action: "CREATE",
        actor,
        reason: payload.reason || "Created budget bucket",
        after: created,
      });

      return calculateBucketRollup(created, [], []);
    });
  },

  async updateBudgetBucket(bucketId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.budgetBucket.findUnique({
        where: { id: bucketId },
        include: { lineItems: true, expenses: true },
      });
      if (!existing) return null;

      const updated = await tx.budgetBucket.update({
        where: { id: bucketId },
        data: {
          ...(payload.name !== undefined && { name: String(payload.name).trim() }),
          ...(payload.description !== undefined && { description: String(payload.description).trim() }),
          ...(payload.allocatedAmount !== undefined && {
            allocatedAmount: BigInt(nairaToKobo(payload.allocatedAmount)),
          }),
          ...(payload.sortOrder !== undefined && { sortOrder: Number(payload.sortOrder) }),
          ...(payload.status !== undefined && { status: String(payload.status) }),
        },
      });

      await writeAudit(tx, {
        entityType: "BUDGET_BUCKET",
        entityId: updated.id,
        action: "UPDATE",
        actor,
        reason: payload.reason || "Updated budget bucket",
        before: existing,
        after: updated,
      });

      return calculateBucketRollup(updated, existing.lineItems, existing.expenses);
    });
  },

  async createBudgetLineItem(bucketId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const bucket = await tx.budgetBucket.findUnique({ where: { id: bucketId } });
      if (!bucket) return null;

      const quantity = Math.max(1, Math.round(Number(payload.quantity || 1)));
      const unitCostKobo = nairaToKobo(payload.unitCost || 0);
      const allocatedKobo =
        payload.allocatedAmount !== undefined && payload.allocatedAmount !== "" && payload.allocatedAmount !== null
          ? nairaToKobo(payload.allocatedAmount)
          : unitCostKobo * quantity;

      const created = await tx.budgetLineItem.create({
        data: {
          bucketId,
          name: String(payload.name).trim(),
          description: String(payload.description || "").trim(),
          quantity,
          unitCost: BigInt(unitCostKobo || Math.round(allocatedKobo / quantity)),
          allocatedAmount: BigInt(allocatedKobo),
          status: payload.status || "PLANNED",
          notes: String(payload.notes || "").trim(),
          createdByAdminId: safeUuid(actor?.adminId),
        },
      });

      await writeAudit(tx, {
        entityType: "BUDGET_LINE_ITEM",
        entityId: created.id,
        action: "CREATE",
        actor,
        reason: payload.reason || "Created granular budget line item",
        after: created,
      });

      return {
        ...created,
        unitCost: koboToNaira(created.unitCost),
        allocatedAmount: koboToNaira(created.allocatedAmount),
      };
    });
  },

  async updateBudgetLineItem(lineItemId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.budgetLineItem.findUnique({ where: { id: lineItemId } });
      if (!existing) return null;

      const nextQuantity =
        payload.quantity !== undefined ? Math.max(1, Math.round(Number(payload.quantity))) : existing.quantity;
      const nextUnitCostKobo =
        payload.unitCost !== undefined ? nairaToKobo(payload.unitCost) : Number(existing.unitCost);
      const nextAllocatedKobo =
        payload.allocatedAmount !== undefined && payload.allocatedAmount !== ""
          ? nairaToKobo(payload.allocatedAmount)
          : payload.quantity !== undefined || payload.unitCost !== undefined
            ? nextUnitCostKobo * nextQuantity
            : Number(existing.allocatedAmount);

      const updated = await tx.budgetLineItem.update({
        where: { id: lineItemId },
        data: {
          ...(payload.name !== undefined && { name: String(payload.name).trim() }),
          ...(payload.description !== undefined && { description: String(payload.description).trim() }),
          quantity: nextQuantity,
          unitCost: BigInt(nextUnitCostKobo),
          allocatedAmount: BigInt(nextAllocatedKobo),
          ...(payload.status !== undefined && { status: String(payload.status) }),
          ...(payload.notes !== undefined && { notes: String(payload.notes).trim() }),
        },
      });

      await writeAudit(tx, {
        entityType: "BUDGET_LINE_ITEM",
        entityId: updated.id,
        action: "UPDATE",
        actor,
        reason: payload.reason || "Updated budget line item",
        before: existing,
        after: updated,
      });

      return {
        ...updated,
        unitCost: koboToNaira(updated.unitCost),
        allocatedAmount: koboToNaira(updated.allocatedAmount),
      };
    });
  },

  // ── 5. PHYSICAL ASSET & SPEND INVENTORY (CREATE & UPDATE ONLY) ───────────
  async listExpenses({ fundingSource = "ALL", category = "ALL", poolId = "", bucketId = "", search = "" } = {}) {
    await ensureTreasuryAndPromoSchemaReady();
    const where = {};
    if (fundingSource && fundingSource !== "ALL") where.fundingSource = fundingSource;
    if (category && category !== "ALL") where.category = category;
    if (poolId) where.poolId = poolId;
    if (bucketId) where.bucketId = bucketId;

    const rows = await prisma.capitalExpense.findMany({
      where,
      include: {
        bucket: { select: { name: true } },
        lineItem: { select: { name: true } },
        pool: { select: { name: true } },
      },
      orderBy: { spentAt: "desc" },
    });

    const q = String(search || "").trim().toLowerCase();
    const filtered = q
      ? rows.filter((r) =>
          `${r.title} ${r.description} ${r.vendorPayee} ${r.assetTag} ${r.assignedTo} ${r.bucket?.name || ""} ${r.lineItem?.name || ""}`
            .toLowerCase()
            .includes(q)
        )
      : rows;

    const totalAmountKobo = filtered.reduce((s, r) => s + Number(r.totalAmount || 0), 0);
    return {
      items: filtered.map(shapeExpense),
      count: filtered.length,
      totalAmount: koboToNaira(totalAmountKobo),
    };
  },

  async createExpense(payload, actor) {
    return prisma.$transaction(async (tx) => {
      const quantity = Math.max(1, Math.round(Number(payload.quantity || 1)));
      const unitCostKobo = nairaToKobo(payload.unitCost || 0);
      const totalAmountKobo =
        payload.totalAmount !== undefined && payload.totalAmount !== "" && payload.totalAmount !== null
          ? nairaToKobo(payload.totalAmount)
          : unitCostKobo * quantity;

      let resolvedBucketId = safeUuid(payload.bucketId);
      let resolvedPoolId = safeUuid(payload.poolId);
      const resolvedLineItemId = safeUuid(payload.lineItemId);

      if (resolvedLineItemId && !resolvedBucketId) {
        const li = await tx.budgetLineItem.findUnique({
          where: { id: resolvedLineItemId },
          include: { bucket: true },
        });
        if (li) {
          resolvedBucketId = li.bucketId;
          if (!resolvedPoolId) resolvedPoolId = li.bucket.poolId;
        }
      } else if (resolvedBucketId && !resolvedPoolId) {
        const b = await tx.budgetBucket.findUnique({ where: { id: resolvedBucketId } });
        if (b) resolvedPoolId = b.poolId;
      }

      const created = await tx.capitalExpense.create({
        data: {
          poolId: resolvedPoolId,
          bucketId: resolvedBucketId,
          lineItemId: resolvedLineItemId,
          fundingSource: payload.fundingSource || "INVESTOR_POOL",
          category: payload.category || "OPERATIONS",
          title: String(payload.title).trim(),
          description: String(payload.description || "").trim(),
          vendorPayee: String(payload.vendorPayee || "").trim(),
          quantity,
          unitCost: BigInt(unitCostKobo || Math.round(totalAmountKobo / quantity)),
          totalAmount: BigInt(totalAmountKobo),
          spentAt: payload.spentAt ? new Date(payload.spentAt) : new Date(),
          receiptUrl: payload.receiptUrl || null,
          receiptPublicId: payload.receiptPublicId || null,
          assetTag: String(payload.assetTag || "").trim(),
          assetStatus: payload.assetStatus || "N_A",
          assignedTo: String(payload.assignedTo || "").trim(),
          notes: String(payload.notes || "").trim(),
          recordedByAdminId: safeUuid(actor?.adminId),
        },
        include: {
          bucket: { select: { name: true } },
          lineItem: { select: { name: true } },
          pool: { select: { name: true } },
        },
      });

      // Automatically progress linked line item status if spent reaches allocation
      if (resolvedLineItemId) {
        const li = await tx.budgetLineItem.findUnique({ where: { id: resolvedLineItemId } });
        if (li) {
          const agg = await tx.capitalExpense.aggregate({
            where: { lineItemId: resolvedLineItemId },
            _sum: { totalAmount: true },
          });
          const spent = Number(agg._sum.totalAmount || 0);
          const nextStatus = spent >= Number(li.allocatedAmount) ? "COMPLETED" : "IN_PROGRESS";
          if (li.status !== nextStatus) {
            await tx.budgetLineItem.update({
              where: { id: resolvedLineItemId },
              data: { status: nextStatus },
            });
          }
        }
      }

      await writeAudit(tx, {
        entityType: "CAPITAL_EXPENSE",
        entityId: created.id,
        action: "CREATE",
        actor,
        reason: payload.reason || "Recorded capital spend / asset inventory item",
        after: created,
      });

      return shapeExpense(created);
    });
  },

  async updateExpense(expenseId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.capitalExpense.findUnique({ where: { id: expenseId } });
      if (!existing) return null;

      const nextQty = payload.quantity !== undefined ? Math.max(1, Math.round(Number(payload.quantity))) : existing.quantity;
      const nextUnit = payload.unitCost !== undefined ? nairaToKobo(payload.unitCost) : Number(existing.unitCost);
      const nextTotal =
        payload.totalAmount !== undefined && payload.totalAmount !== ""
          ? nairaToKobo(payload.totalAmount)
          : payload.quantity !== undefined || payload.unitCost !== undefined
            ? nextUnit * nextQty
            : Number(existing.totalAmount);

      const updated = await tx.capitalExpense.update({
        where: { id: expenseId },
        data: {
          ...(payload.poolId !== undefined && { poolId: safeUuid(payload.poolId) }),
          ...(payload.bucketId !== undefined && { bucketId: safeUuid(payload.bucketId) }),
          ...(payload.lineItemId !== undefined && { lineItemId: safeUuid(payload.lineItemId) }),
          ...(payload.fundingSource !== undefined && { fundingSource: String(payload.fundingSource) }),
          ...(payload.category !== undefined && { category: String(payload.category) }),
          ...(payload.title !== undefined && { title: String(payload.title).trim() }),
          ...(payload.description !== undefined && { description: String(payload.description).trim() }),
          ...(payload.vendorPayee !== undefined && { vendorPayee: String(payload.vendorPayee).trim() }),
          quantity: nextQty,
          unitCost: BigInt(nextUnit),
          totalAmount: BigInt(nextTotal),
          ...(payload.spentAt !== undefined && { spentAt: new Date(payload.spentAt) }),
          ...(payload.receiptUrl !== undefined && { receiptUrl: payload.receiptUrl || null }),
          ...(payload.receiptPublicId !== undefined && { receiptPublicId: payload.receiptPublicId || null }),
          ...(payload.assetTag !== undefined && { assetTag: String(payload.assetTag).trim() }),
          ...(payload.assetStatus !== undefined && { assetStatus: String(payload.assetStatus) }),
          ...(payload.assignedTo !== undefined && { assignedTo: String(payload.assignedTo).trim() }),
          ...(payload.notes !== undefined && { notes: String(payload.notes).trim() }),
        },
        include: {
          bucket: { select: { name: true } },
          lineItem: { select: { name: true } },
          pool: { select: { name: true } },
        },
      });

      await writeAudit(tx, {
        entityType: "CAPITAL_EXPENSE",
        entityId: updated.id,
        action: "UPDATE",
        actor,
        reason: payload.reason || "Updated spend / asset inventory item",
        before: existing,
        after: updated,
      });

      return shapeExpense(updated);
    });
  },

  // ── 6. MONTHLY OPERATING BILLS LEDGER (CREATE & UPDATE ONLY) ─────────────
  async listMonthlyBills(monthKey) {
    await ensureTreasuryAndPromoSchemaReady();
    const targetMonth = monthKey || new Date().toISOString().slice(0, 7);
    const [bills, config] = await Promise.all([
      prisma.monthlyOperatingBill.findMany({
        where: { monthKey: targetMonth },
        orderBy: { createdAt: "asc" },
      }),
      platformConfigRepository.getRuntimeConfig(),
    ]);
    return {
      monthKey: targetMonth,
      summary: calculateMonthlyBillsSummary(bills, config?.monthlyFixedOpExBudget || 265000),
      items: bills.map(shapeBill),
    };
  },

  async createMonthlyBill(payload, actor) {
    return prisma.$transaction(async (tx) => {
      const created = await tx.monthlyOperatingBill.create({
        data: {
          monthKey: String(payload.monthKey || new Date().toISOString().slice(0, 7)).trim(),
          category: String(payload.category || "OTHER").trim(),
          label: String(payload.label || payload.category || "Operating Bill").trim(),
          budgetedCap: BigInt(nairaToKobo(payload.budgetedCap || 0)),
          actualAmount: BigInt(nairaToKobo(payload.actualAmount || 0)),
          fundingSource: String(payload.fundingSource || "OPERATING_REVENUE"),
          paymentStatus: String(payload.paymentStatus || "PAID"),
          paidAt: payload.paymentStatus === "UNPAID" ? null : payload.paidAt ? new Date(payload.paidAt) : new Date(),
          receiptUrl: payload.receiptUrl || null,
          notes: String(payload.notes || "").trim(),
          recordedByAdminId: safeUuid(actor?.adminId),
        },
      });

      await writeAudit(tx, {
        entityType: "MONTHLY_BILL",
        entityId: created.id,
        action: "CREATE",
        actor,
        reason: payload.reason || "Logged monthly operating bill",
        after: created,
      });

      return shapeBill(created);
    });
  },

  async updateMonthlyBill(billId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.monthlyOperatingBill.findUnique({ where: { id: billId } });
      if (!existing) return null;

      const updated = await tx.monthlyOperatingBill.update({
        where: { id: billId },
        data: {
          ...(payload.monthKey !== undefined && { monthKey: String(payload.monthKey).trim() }),
          ...(payload.category !== undefined && { category: String(payload.category).trim() }),
          ...(payload.label !== undefined && { label: String(payload.label).trim() }),
          ...(payload.budgetedCap !== undefined && { budgetedCap: BigInt(nairaToKobo(payload.budgetedCap)) }),
          ...(payload.actualAmount !== undefined && { actualAmount: BigInt(nairaToKobo(payload.actualAmount)) }),
          ...(payload.fundingSource !== undefined && { fundingSource: String(payload.fundingSource) }),
          ...(payload.paymentStatus !== undefined && { paymentStatus: String(payload.paymentStatus) }),
          ...(payload.paidAt !== undefined && { paidAt: payload.paidAt ? new Date(payload.paidAt) : null }),
          ...(payload.receiptUrl !== undefined && { receiptUrl: payload.receiptUrl || null }),
          ...(payload.notes !== undefined && { notes: String(payload.notes).trim() }),
        },
      });

      await writeAudit(tx, {
        entityType: "MONTHLY_BILL",
        entityId: updated.id,
        action: "UPDATE",
        actor,
        reason: payload.reason || "Updated monthly operating bill",
        before: existing,
        after: updated,
      });

      return shapeBill(updated);
    });
  },

  // ── 7. MONTHLY NET PROFIT & 25% INVESTOR PAYOUT TRACKER ──────────────────
  async calculateAndUpsertMonthlyPayout({ poolId, monthKey, notes = "" }, actor) {
    await ensureTreasuryAndPromoSchemaReady();
    const pool = await prisma.investorFundingPool.findUnique({
      where: { id: poolId },
      include: { payouts: true },
    });
    if (!pool) return null;

    const { startDate, endDate } = monthKeyRange(monthKey);
    const [financeSummary, monthBills] = await Promise.all([
      adminFinanceRepository.getRevenueSummary({
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString(),
      }),
      prisma.monthlyOperatingBill.findMany({ where: { monthKey } }),
    ]);

    const netOrderRevenueKobo = extractNetRevenueKobo(financeSummary);
    const operatingBillsKobo = monthBills.reduce((s, b) => s + Number(b.actualAmount || 0), 0);
    const operatingMonthNumber = computeOperatingMonthNumber(pool.startDate, monthKey);
    const returnCapTotalKobo = Math.round(Number(pool.collectedAmount) * Number(pool.returnCapMultiplier || 1.5));
    const priorCumulativePaidKobo = pool.payouts
      .filter((p) => p.monthKey !== monthKey)
      .reduce((s, p) => s + Number(p.actualPaidAmount || 0), 0);

    const calc = calculateMonthlyInvestorPayout({
      netOrderRevenueKobo,
      operatingBillsKobo,
      operatingMonthNumber,
      gracePeriodMonths: pool.gracePeriodMonths,
      profitSharePct: pool.profitSharePct,
      returnCapTotalKobo,
      priorCumulativePaidKobo,
    });

    return prisma.$transaction(async (tx) => {
      const existing = await tx.investorPayout.findUnique({
        where: { poolId_monthKey: { poolId, monthKey } },
      });

      if (existing) {
        const preservePaid = existing.status === "PAID";
        const updated = await tx.investorPayout.update({
          where: { id: existing.id },
          data: {
            operatingMonthNumber: calc.operatingMonthNumber,
            netOrderRevenue: BigInt(calc.netOrderRevenueKobo),
            operatingBillsTotal: BigInt(calc.operatingBillsTotalKobo),
            monthlyNetProfit: BigInt(calc.monthlyNetProfitKobo),
            profitSharePct: calc.profitSharePct,
            calculatedPayout: BigInt(calc.calculatedPayoutKobo),
            status: preservePaid ? "PAID" : calc.status,
            ...(notes ? { notes: String(notes).trim() } : {}),
          },
        });
        await writeAudit(tx, {
          entityType: "INVESTOR_PAYOUT",
          entityId: updated.id,
          action: "UPDATE",
          actor,
          reason: `Recalculated monthly P&L & investor payout for ${monthKey}`,
          before: existing,
          after: updated,
        });
        return shapePayout(updated);
      }

      const created = await tx.investorPayout.create({
        data: {
          poolId,
          monthKey,
          operatingMonthNumber: calc.operatingMonthNumber,
          netOrderRevenue: BigInt(calc.netOrderRevenueKobo),
          operatingBillsTotal: BigInt(calc.operatingBillsTotalKobo),
          monthlyNetProfit: BigInt(calc.monthlyNetProfitKobo),
          profitSharePct: calc.profitSharePct,
          calculatedPayout: BigInt(calc.calculatedPayoutKobo),
          actualPaidAmount: BigInt(0),
          status: calc.status,
          notes: String(notes || "").trim(),
          recordedByAdminId: safeUuid(actor?.adminId),
        },
      });

      await writeAudit(tx, {
        entityType: "INVESTOR_PAYOUT",
        entityId: created.id,
        action: "CREATE",
        actor,
        reason: `Calculated monthly P&L & investor payout for ${monthKey}`,
        after: created,
      });

      return shapePayout(created);
    });
  },

  async recordInvestorPayoutPayment(payoutId, payload, actor) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.investorPayout.findUnique({ where: { id: payoutId } });
      if (!existing) return null;

      const paidKobo =
        payload.actualPaidAmount !== undefined && payload.actualPaidAmount !== ""
          ? nairaToKobo(payload.actualPaidAmount)
          : Number(existing.calculatedPayout);

      const updated = await tx.investorPayout.update({
        where: { id: payoutId },
        data: {
          actualPaidAmount: BigInt(paidKobo),
          status: paidKobo > 0 ? "PAID" : existing.status,
          paidAt: payload.paidAt ? new Date(payload.paidAt) : new Date(),
          paymentReference: String(payload.paymentReference || "").trim(),
          receiptUrl: payload.receiptUrl || existing.receiptUrl,
          notes: payload.notes !== undefined ? String(payload.notes).trim() : existing.notes,
        },
      });

      // Check if pool reached its 1.5x repayment cap
      const pool = await tx.investorFundingPool.findUnique({
        where: { id: existing.poolId },
        include: { payouts: true },
      });
      if (pool) {
        const capTotal = Math.round(Number(pool.collectedAmount) * Number(pool.returnCapMultiplier || 1.5));
        const totalRepaid = pool.payouts.reduce((s, p) => s + Number(p.actualPaidAmount || 0), 0);
        if (capTotal > 0 && totalRepaid >= capTotal && pool.status !== "REPAID") {
          await tx.investorFundingPool.update({
            where: { id: pool.id },
            data: { status: "REPAID" },
          });
        }
      }

      await writeAudit(tx, {
        entityType: "INVESTOR_PAYOUT",
        entityId: updated.id,
        action: "UPDATE",
        actor,
        reason: payload.reason || `Recorded investor profit-share payout for ${existing.monthKey}`,
        before: existing,
        after: updated,
      });

      return shapePayout(updated);
    });
  },

  // ── 8. IMMUTABLE AUDIT LOG ───────────────────────────────────────────────
  async listAuditLogs({ entityType = "ALL", limit = 100 } = {}) {
    await ensureTreasuryAndPromoSchemaReady();
    const where = entityType && entityType !== "ALL" ? { entityType } : {};
    return prisma.financeAuditLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: Math.min(300, Math.max(1, Number(limit) || 100)),
    });
  },
};
