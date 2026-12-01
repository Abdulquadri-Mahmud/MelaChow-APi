/**
 * Single source of truth for Promo, Coupon, Delivery Promo & Referral budget math.
 * All internal monetary amounts are integer kobo; public helpers accept/return naira cleanly.
 */

const toKobo = (naira) => {
  if (naira == null || naira === "") return null;
  const parsed = Number(naira);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
};

const toNaira = (kobo) => Number(kobo || 0) / 100;

/**
 * Computes budget allocation & auto-calculated target customer acquisitions.
 * Example: totalBudgetNaira = 50,000, perUseNaira = 250 -> targetAcquisitions = 200 customers.
 */
export const calculatePromoBudgetPlan = ({ totalBudgetNaira, perUseNaira, explicitLimit = null } = {}) => {
  const totalBudgetKobo = toKobo(totalBudgetNaira);
  const perUseKobo = toKobo(perUseNaira);

  let autoTargetUses = null;
  if (totalBudgetKobo != null && perUseKobo != null && perUseKobo > 0) {
    autoTargetUses = Math.floor(totalBudgetKobo / perUseKobo);
  }

  const parsedExplicit = explicitLimit != null && explicitLimit !== "" ? Number(explicitLimit) : null;
  const effectiveUsageLimit =
    parsedExplicit != null && Number.isFinite(parsedExplicit) && parsedExplicit > 0
      ? autoTargetUses != null
        ? Math.min(parsedExplicit, autoTargetUses)
        : parsedExplicit
      : autoTargetUses;

  return {
    totalBudgetKobo,
    perUseKobo,
    autoTargetUses,
    effectiveUsageLimit,
  };
};

/**
 * Computes remaining budget, utilization percentage, and exhaustion state.
 */
export const computeBudgetStatus = ({
  totalBudgetKobo = null,
  spentAmountKobo = 0,
  perUseKobo = null,
  isActive = true,
  exhaustedAt = null,
} = {}) => {
  const budget = totalBudgetKobo == null ? null : Math.max(0, Number(totalBudgetKobo));
  const spent = Math.max(0, Number(spentAmountKobo || 0));
  const perUse = perUseKobo == null ? null : Math.max(0, Number(perUseKobo));

  if (budget == null) {
    return {
      hasBudget: false,
      totalBudgetKobo: null,
      spentAmountKobo: spent,
      remainingBudgetKobo: null,
      utilizationPercent: null,
      isExhausted: false,
      statusLabel: isActive ? "ACTIVE" : "PAUSED",
    };
  }

  const remaining = Math.max(0, budget - spent);
  const utilizationPercent = budget > 0 ? Math.min(100, Number(((spent / budget) * 100).toFixed(1))) : 100;
  const isExhausted = Boolean(exhaustedAt) || remaining <= 0 || (perUse != null && perUse > 0 && remaining < perUse);

  return {
    hasBudget: true,
    totalBudgetKobo: budget,
    spentAmountKobo: spent,
    remainingBudgetKobo: remaining,
    utilizationPercent,
    isExhausted,
    statusLabel: isExhausted ? "EXHAUSTED" : isActive ? "ACTIVE" : "PAUSED",
  };
};

/**
 * Aggregates campaign-level acquisition & spend metrics from raw redemptions/claims.
 * Each redemption entry: { userId, phoneHash, hashedDeviceId, amountKobo, orderTotalKobo, isNewCustomer }
 */
export const aggregateCampaignMetrics = ({
  totalBudgetKobo = null,
  spentAmountKobo = null,
  perUseKobo = null,
  usageLimit = null,
  isActive = true,
  exhaustedAt = null,
  redemptions = [],
} = {}) => {
  const ledgerSpent = redemptions.reduce((sum, r) => sum + Math.max(0, Number(r.amountKobo || 0)), 0);
  const effectiveSpentKobo = spentAmountKobo != null && Number(spentAmountKobo) > 0
    ? Number(spentAmountKobo)
    : ledgerSpent;

  const budgetState = computeBudgetStatus({
    totalBudgetKobo,
    spentAmountKobo: effectiveSpentKobo,
    perUseKobo,
    isActive,
    exhaustedAt,
  });

  const uniqueKeys = new Set();
  const acquiredKeys = new Set();
  let attributedGmvKobo = 0;

  for (const r of redemptions) {
    const key = r.userId || r.phoneHash || r.hashedDeviceId || r.orderId || null;
    if (key) uniqueKeys.add(String(key));
    if (r.isNewCustomer && key) acquiredKeys.add(String(key));
    attributedGmvKobo += Math.max(0, Number(r.orderTotalKobo || 0));
  }

  const totalUses = redemptions.length;
  const uniqueCustomersCount = uniqueKeys.size;
  const newCustomersAcquiredCount = acquiredKeys.size;
  const returningCustomersCount = Math.max(0, uniqueCustomersCount - newCustomersAcquiredCount);
  const costPerAcquiredCustomerKobo = newCustomersAcquiredCount > 0
    ? Math.round(effectiveSpentKobo / newCustomersAcquiredCount)
    : 0;

  const targetAcquisitions =
    totalBudgetKobo != null && perUseKobo != null && Number(perUseKobo) > 0
      ? Math.floor(Number(totalBudgetKobo) / Number(perUseKobo))
      : usageLimit != null
        ? Number(usageLimit)
        : null;

  return {
    totalBudget: budgetState.totalBudgetKobo == null ? null : toNaira(budgetState.totalBudgetKobo),
    spentAmount: toNaira(budgetState.spentAmountKobo),
    remainingBudget: budgetState.remainingBudgetKobo == null ? null : toNaira(budgetState.remainingBudgetKobo),
    perUseAmount: perUseKobo == null ? null : toNaira(perUseKobo),
    utilizationPercent: budgetState.utilizationPercent,
    isExhausted: budgetState.isExhausted,
    statusLabel: budgetState.statusLabel,
    targetAcquisitions,
    totalUses,
    uniqueCustomersCount,
    newCustomersAcquiredCount,
    returningCustomersCount,
    costPerAcquiredCustomer: toNaira(costPerAcquiredCustomerKobo),
    attributedGmv: toNaira(attributedGmvKobo),
  };
};
