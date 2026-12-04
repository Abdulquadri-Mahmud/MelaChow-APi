/**
 * Pure accounting & investor treasury math for MelaChow Phase 3.
 * All internal monetary inputs/calculations use integer kobo to prevent float drift.
 */

export const koboToNaira = (kobo) => Number(kobo || 0) / 100;
export const nairaToKobo = (naira) => {
  const num = Number(naira || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
};

export const MONTHLY_BILL_DEFAULTS = [
  { category: "CLOUD_HOSTING", label: "Cloud & Infrastructure Hosting", capNaira: 60000 },
  { category: "GOOGLE_MAPS", label: "Google Maps API Allowance", capNaira: 22000 },
  { category: "WIFI_POWER", label: "Office Wi-Fi & Power Backup", capNaira: 23000 },
  { category: "TEAM_STIPENDS", label: "Core Operations Team Stipends", capNaira: 150000 },
  { category: "AIRTIME_SMS", label: "Support Airtime, Calls & SMS", capNaira: 10000 },
];

export const PROPOSAL_DEFAULT_BUCKETS = [
  {
    code: "FLEET_GEAR",
    name: "Dedicated Fleet & Gear",
    description: "Company-owned delivery fleet, branded insulated boxes, and rider safety gear",
    allocatedNaira: 1365000,
    sortOrder: 1,
    lineItems: [
      { name: "Used Bajaj Motorcycle + Documentation", quantity: 1, unitCostNaira: 700000, description: "Primary high-speed campus & town dispatch motorcycle" },
      { name: "New Bicycles + Dedicated Branded Boxes", quantity: 3, unitCostNaira: 145000, description: "₦120k bicycle + ₦25k branded insulated box each" },
      { name: "Branded Rider Reflector Jackets", quantity: 5, unitCostNaira: 6000, description: "High-visibility branded safety jackets for riders" },
      { name: "Rider Uniforms, Maintenance & Initial Fuel Buffer", quantity: 1, unitCostNaira: 200000, description: "Branded tees/caps, spare tubes, initial service & fuel reserve" },
    ],
  },
  {
    code: "HARDWARE_APP_STORES",
    name: "Hardware & App Stores",
    description: "iOS App Store enrollment and vendor onboarding hardware/Tauri setup kit",
    allocatedNaira: 329800,
    sortOrder: 2,
    lineItems: [
      { name: "Apple Developer Account (iOS, Month 1)", quantity: 1, unitCostNaira: 143550, description: "$99/yr annual enrollment for iOS customer & vendor apps" },
      { name: "Vendor POS/Tablet & Tauri Onboarding Hardware Kit", quantity: 1, unitCostNaira: 186250, description: "Test/support devices, chargers, thermal printer & stands" },
    ],
  },
  {
    code: "LAUNCH_MARKETING",
    name: "Launch Marketing",
    description: "Campus influencers, referral pool, free-delivery subsidies, and local branding",
    allocatedNaira: 421000,
    sortOrder: 3,
    lineItems: [
      { name: "Campus Video Influencers (2 students × 2 months)", quantity: 2, unitCostNaira: 20000, description: "₦10,000/mo stipend each for 4 promotional videos per influencer" },
      { name: "Customer Referral Acquisition Pool (₦250/user)", quantity: 600, unitCostNaira: 250, description: "Budgeted ₦250 referral discount pool targeting 600 customers" },
      { name: "Launch Delivery Subsidies, Banners & Campus Flyers", quantity: 1, unitCostNaira: 231000, description: "Vendor stand decals, QR table tents, launch free-delivery subsidies" },
    ],
  },
  {
    code: "MONTHLY_BILLS_RUNWAY",
    name: "Upfront Monthly Bills Runway (4 Months)",
    description: "4 months of fixed operating bills (₦265,000/month) covering stabilization to break-even",
    allocatedNaira: 1060000,
    sortOrder: 4,
    lineItems: [
      { name: "Cloud & Infrastructure Hosting (4 months)", quantity: 4, unitCostNaira: 60000, description: "API, PostgreSQL, Redis, Admin & Web hosting" },
      { name: "Google Maps API Cap (4 months)", quantity: 4, unitCostNaira: 22000, description: "Lean $15/mo cap for live routing & distance pricing" },
      { name: "Office Wi-Fi & Power (4 months)", quantity: 4, unitCostNaira: 23000, description: "Operations internet & backup power" },
      { name: "Core Team Stipends (4 months)", quantity: 4, unitCostNaira: 150000, description: "Lean founder/ops stipends during launch phase" },
      { name: "Support Airtime & SMS (4 months)", quantity: 4, unitCostNaira: 10000, description: "Customer & rider dispatch call/SMS credit" },
    ],
  },
  {
    code: "SAFETY_CONTINGENCY",
    name: "Safety Contingency Fund",
    description: "Ring-fenced emergency reserve for bike/motorcycle repairs or unforeseen launch costs",
    allocatedNaira: 500000,
    sortOrder: 5,
    lineItems: [
      { name: "Emergency Operations & Equipment Reserve", quantity: 1, unitCostNaira: 500000, description: "Unallocated buffer requiring super/finance admin sign-off" },
    ],
  },
];

/**
 * Computes pool cash position (Collected -> Spent -> Left) and 1.5x repayment cap progress.
 */
export const calculatePoolCashSummary = ({
  targetAmountKobo = 0,
  collectedKobo = 0,
  investorSpentKobo = 0,
  investorBillsSpentKobo = 0,
  returnCapMultiplier = 1.5,
  cumulativePayoutKobo = 0,
} = {}) => {
  const target = Math.max(0, Number(targetAmountKobo || 0));
  const collected = Math.max(0, Number(collectedKobo || 0));
  const capitalSpent = Math.max(0, Number(investorSpentKobo || 0));
  const billsSpent = Math.max(0, Number(investorBillsSpentKobo || 0));
  const totalSpent = capitalSpent + billsSpent;
  const remainingCash = collected - totalSpent;
  const returnCapTotal = Math.round(collected * Number(returnCapMultiplier || 1.5));
  const cumulativeRepaid = Math.max(0, Number(cumulativePayoutKobo || 0));
  const remainingToCap = Math.max(0, returnCapTotal - cumulativeRepaid);
  const repaymentProgressPct =
    returnCapTotal > 0 ? Math.min(100, Number(((cumulativeRepaid / returnCapTotal) * 100).toFixed(1))) : 0;
  const collectionProgressPct =
    target > 0 ? Math.min(100, Number(((collected / target) * 100).toFixed(1))) : 0;
  const spendProgressPct =
    collected > 0 ? Math.min(100, Number(((totalSpent / collected) * 100).toFixed(1))) : 0;

  return {
    targetAmount: koboToNaira(target),
    collectedAmount: koboToNaira(collected),
    capitalSpentAmount: koboToNaira(capitalSpent),
    runwayBillsSpentAmount: koboToNaira(billsSpent),
    totalSpentFromPool: koboToNaira(totalSpent),
    remainingPoolCash: koboToNaira(remainingCash),
    uncollectedTarget: koboToNaira(Math.max(0, target - collected)),
    collectionProgressPct,
    spendProgressPct,
    returnCapMultiplier: Number(returnCapMultiplier || 1.5),
    returnCapTotal: koboToNaira(returnCapTotal),
    cumulativeRepaid: koboToNaira(cumulativeRepaid),
    remainingToCap: koboToNaira(remainingToCap),
    repaymentProgressPct,
    isCapReached: returnCapTotal > 0 && cumulativeRepaid >= returnCapTotal,
  };
};

/**
 * Computes bucket & granular line-item Allocated vs Spent vs Remaining rollups.
 */
export const calculateBucketRollup = (bucket, lineItems = [], expenses = []) => {
  const bucketAllocatedKobo = Math.max(0, Number(bucket.allocatedAmount || 0));

  const lineItemRollups = lineItems.map((item) => {
    const itemAllocatedKobo = Math.max(0, Number(item.allocatedAmount || 0));
    const itemSpentKobo = expenses
      .filter((e) => e.lineItemId === item.id)
      .reduce((sum, e) => sum + Math.max(0, Number(e.totalAmount || 0)), 0);
    const itemRemainingKobo = itemAllocatedKobo - itemSpentKobo;
    const utilizationPct =
      itemAllocatedKobo > 0
        ? Number(((itemSpentKobo / itemAllocatedKobo) * 100).toFixed(1))
        : itemSpentKobo > 0
          ? 100
          : 0;

    return {
      id: item.id,
      bucketId: item.bucketId,
      name: item.name,
      description: item.description || "",
      quantity: Number(item.quantity || 1),
      unitCost: koboToNaira(item.unitCost),
      allocatedAmount: koboToNaira(itemAllocatedKobo),
      spentAmount: koboToNaira(itemSpentKobo),
      remainingAmount: koboToNaira(itemRemainingKobo),
      utilizationPct,
      overBudget: itemRemainingKobo < 0,
      status: item.status || "PLANNED",
      notes: item.notes || "",
      expenseCount: expenses.filter((e) => e.lineItemId === item.id).length,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  });

  const lineItemsAllocatedTotalKobo = lineItems.reduce((sum, i) => sum + Math.max(0, Number(i.allocatedAmount || 0)), 0);
  const bucketSpentKobo = expenses
    .filter((e) => e.bucketId === bucket.id || lineItems.some((i) => i.id === e.lineItemId))
    .reduce((sum, e) => sum + Math.max(0, Number(e.totalAmount || 0)), 0);
  const bucketRemainingKobo = bucketAllocatedKobo - bucketSpentKobo;
  const utilizationPct =
    bucketAllocatedKobo > 0
      ? Number(((bucketSpentKobo / bucketAllocatedKobo) * 100).toFixed(1))
      : bucketSpentKobo > 0
        ? 100
        : 0;

  return {
    id: bucket.id,
    poolId: bucket.poolId,
    code: bucket.code || "",
    name: bucket.name,
    description: bucket.description || "",
    sortOrder: Number(bucket.sortOrder || 0),
    status: bucket.status || "ACTIVE",
    allocatedAmount: koboToNaira(bucketAllocatedKobo),
    lineItemsAllocatedTotal: koboToNaira(lineItemsAllocatedTotalKobo),
    unassignedBucketBuffer: koboToNaira(bucketAllocatedKobo - lineItemsAllocatedTotalKobo),
    spentAmount: koboToNaira(bucketSpentKobo),
    remainingAmount: koboToNaira(bucketRemainingKobo),
    utilizationPct,
    overBudget: bucketRemainingKobo < 0,
    lineItems: lineItemRollups,
    createdAt: bucket.createdAt,
    updatedAt: bucket.updatedAt,
  };
};

/**
 * Computes monthly investor profit-share payout with 3-month grace period & 1.5x return cap.
 */
export const calculateMonthlyInvestorPayout = ({
  netOrderRevenueKobo = 0,
  operatingBillsKobo = 0,
  operatingMonthNumber = 1,
  gracePeriodMonths = 3,
  profitSharePct = 25,
  returnCapTotalKobo = 0,
  priorCumulativePaidKobo = 0,
} = {}) => {
  const netRevenue = Number(netOrderRevenueKobo || 0);
  const bills = Math.max(0, Number(operatingBillsKobo || 0));
  const netProfit = netRevenue - bills;
  const monthNum = Math.max(1, Number(operatingMonthNumber || 1));
  const grace = Math.max(0, Number(gracePeriodMonths ?? 3));
  const sharePct = Math.max(0, Number(profitSharePct ?? 25));
  const capTotal = Math.max(0, Number(returnCapTotalKobo || 0));
  const priorPaid = Math.max(0, Number(priorCumulativePaidKobo || 0));
  const remainingCap = Math.max(0, capTotal - priorPaid);

  let calculatedPayoutKobo = 0;
  let status = "PENDING_PAYOUT";

  if (capTotal > 0 && remainingCap <= 0) {
    status = "CAP_REACHED";
    calculatedPayoutKobo = 0;
  } else if (monthNum <= grace) {
    status = "GRACE_PERIOD";
    calculatedPayoutKobo = 0;
  } else if (netProfit <= 0) {
    status = "NO_PROFIT";
    calculatedPayoutKobo = 0;
  } else {
    const rawShare = Math.round(netProfit * (sharePct / 100));
    calculatedPayoutKobo = capTotal > 0 ? Math.min(rawShare, remainingCap) : rawShare;
    status = calculatedPayoutKobo > 0 ? "PENDING_PAYOUT" : "CAP_REACHED";
  }

  return {
    operatingMonthNumber: monthNum,
    netOrderRevenueKobo: netRevenue,
    operatingBillsTotalKobo: bills,
    monthlyNetProfitKobo: netProfit,
    profitSharePct: sharePct,
    calculatedPayoutKobo,
    remainingCapBeforePayoutKobo: remainingCap,
    status,
    // Naira convenience
    netOrderRevenue: koboToNaira(netRevenue),
    operatingBillsTotal: koboToNaira(bills),
    monthlyNetProfit: koboToNaira(netProfit),
    calculatedPayout: koboToNaira(calculatedPayoutKobo),
    companyRetainedProfit: koboToNaira(netProfit - calculatedPayoutKobo),
  };
};

/**
 * Computes operating month index (1-based) between pool.startDate and monthKey ("YYYY-MM").
 */
export const computeOperatingMonthNumber = (startDate, monthKey) => {
  const start = new Date(startDate || Date.now());
  const [yStr, mStr] = String(monthKey || "").split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  if (!Number.isFinite(year) || !Number.isFinite(month)) return 1;
  const diffMonths = (year - start.getUTCFullYear()) * 12 + (month - 1 - start.getUTCMonth());
  return Math.max(1, diffMonths + 1);
};

/**
 * Summarizes monthly recurring operating bills against the configured monthly OpEx cap.
 */
export const calculateMonthlyBillsSummary = (bills = [], monthlyBudgetCapNaira = 265000) => {
  const capKobo = nairaToKobo(monthlyBudgetCapNaira);
  let actualTotalKobo = 0;
  let paidTotalKobo = 0;
  let unpaidTotalKobo = 0;
  let fromInvestorPoolKobo = 0;
  let fromOperatingRevenueKobo = 0;
  let fromFounderPocketKobo = 0;

  const byCategoryMap = new Map();
  for (const def of MONTHLY_BILL_DEFAULTS) {
    byCategoryMap.set(def.category, {
      category: def.category,
      label: def.label,
      capKobo: nairaToKobo(def.capNaira),
      actualKobo: 0,
      count: 0,
    });
  }

  for (const bill of bills) {
    const amt = Math.max(0, Number(bill.actualAmount || 0));
    actualTotalKobo += amt;
    if (bill.paymentStatus === "PAID") paidTotalKobo += amt;
    else unpaidTotalKobo += amt;

    if (bill.fundingSource === "INVESTOR_POOL") fromInvestorPoolKobo += amt;
    else if (bill.fundingSource === "FOUNDER_OUT_OF_POCKET") fromFounderPocketKobo += amt;
    else fromOperatingRevenueKobo += amt;

    const existing = byCategoryMap.get(bill.category) || {
      category: bill.category,
      label: bill.label || bill.category,
      capKobo: Math.max(0, Number(bill.budgetedCap || 0)),
      actualKobo: 0,
      count: 0,
    };
    if (bill.budgetedCap && Number(bill.budgetedCap) > existing.capKobo) {
      existing.capKobo = Number(bill.budgetedCap);
    }
    existing.actualKobo += amt;
    existing.count += 1;
    byCategoryMap.set(bill.category, existing);
  }

  const categoryBreakdown = [...byCategoryMap.values()].map((c) => {
    const varianceKobo = c.capKobo - c.actualKobo;
    return {
      category: c.category,
      label: c.label,
      budgetedCap: koboToNaira(c.capKobo),
      actualAmount: koboToNaira(c.actualKobo),
      remainingCap: koboToNaira(varianceKobo),
      overCap: c.capKobo > 0 && c.actualKobo > c.capKobo,
      utilizationPct: c.capKobo > 0 ? Number(((c.actualKobo / c.capKobo) * 100).toFixed(1)) : 0,
      count: c.count,
    };
  });

  const overCapAlerts = categoryBreakdown.filter((c) => c.overCap);

  return {
    monthlyBudgetCap: koboToNaira(capKobo),
    actualTotal: koboToNaira(actualTotalKobo),
    paidTotal: koboToNaira(paidTotalKobo),
    unpaidTotal: koboToNaira(unpaidTotalKobo),
    remainingCap: koboToNaira(capKobo - actualTotalKobo),
    overMonthlyBudget: capKobo > 0 && actualTotalKobo > capKobo,
    utilizationPct: capKobo > 0 ? Number(((actualTotalKobo / capKobo) * 100).toFixed(1)) : 0,
    byFundingSource: {
      investorPool: koboToNaira(fromInvestorPoolKobo),
      operatingRevenue: koboToNaira(fromOperatingRevenueKobo),
      founderOutOfPocket: koboToNaira(fromFounderPocketKobo),
    },
    categoryBreakdown,
    overCapAlerts,
  };
};

/**
 * Separates Company Treasury & Operating Cash from Third-Party Liabilities
 * (Vendor Wallets + Rider Wallets + Unreleased Escrow).
 */
export const calculateCashVsLiabilityReconciliation = ({
  investorPoolCashRemainingKobo = 0,
  cumulativeNetOrderRevenueKobo = 0,
  operatingFundedBillsKobo = 0,
  operatingFundedExpensesKobo = 0,
  investorPayoutsPaidKobo = 0,
  vendorWalletLiabilityKobo = 0,
  riderWalletLiabilityKobo = 0,
  unreleasedEscrowKobo = 0,
} = {}) => {
  const companyOperatingCashKobo =
    Number(cumulativeNetOrderRevenueKobo || 0) -
    Math.max(0, Number(operatingFundedBillsKobo || 0)) -
    Math.max(0, Number(operatingFundedExpensesKobo || 0)) -
    Math.max(0, Number(investorPayoutsPaidKobo || 0));

  const totalCompanyOwnCashKobo = Number(investorPoolCashRemainingKobo || 0) + companyOperatingCashKobo;
  const totalThirdPartyLiabilitiesKobo =
    Math.max(0, Number(vendorWalletLiabilityKobo || 0)) +
    Math.max(0, Number(riderWalletLiabilityKobo || 0)) +
    Math.max(0, Number(unreleasedEscrowKobo || 0));

  return {
    companyCash: {
      investorPoolRemaining: koboToNaira(investorPoolCashRemainingKobo),
      operatingRetainedCash: koboToNaira(companyOperatingCashKobo),
      totalCompanyOwnCash: koboToNaira(totalCompanyOwnCashKobo),
    },
    thirdPartyLiabilities: {
      vendorWalletsOwed: koboToNaira(vendorWalletLiabilityKobo),
      riderWalletsOwed: koboToNaira(riderWalletLiabilityKobo),
      unreleasedEscrow: koboToNaira(unreleasedEscrowKobo),
      totalLiabilities: koboToNaira(totalThirdPartyLiabilitiesKobo),
    },
    combinedCustodialAndCompanyCash: koboToNaira(totalCompanyOwnCashKobo + totalThirdPartyLiabilitiesKobo),
    safetyNote:
      "Vendor wallets, rider wallets, and unreleased escrow are third-party liabilities — never treat them as spendable MelaChow treasury cash.",
  };
};
