import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  calculatePromoBudgetPlan,
  computeBudgetStatus,
  aggregateCampaignMetrics,
} from "../../services/postgres/promoBudget.js";
import { computeReferralBudgetStatus } from "../../utils/referralConfig.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(__dirname, "../..");

describe("Promo, Coupon, Delivery Promo & Referral Budget Math", () => {
  test("auto-calculates target customer acquisitions from budget and per-use reward", () => {
    const plan = calculatePromoBudgetPlan({
      totalBudgetNaira: 50000,
      perUseNaira: 250,
    });
    expect(plan.totalBudgetKobo).toBe(5000000);
    expect(plan.perUseKobo).toBe(25000);
    expect(plan.autoTargetUses).toBe(200);
    expect(plan.effectiveUsageLimit).toBe(200);
  });

  test("floors uneven budgets and caps explicit usageLimit to budget capacity", () => {
    const plan = calculatePromoBudgetPlan({
      totalBudgetNaira: 10000,
      perUseNaira: 300,
      explicitLimit: 50,
    });
    expect(plan.autoTargetUses).toBe(33);
    expect(plan.effectiveUsageLimit).toBe(33);

    const tighterPlan = calculatePromoBudgetPlan({
      totalBudgetNaira: 10000,
      perUseNaira: 300,
      explicitLimit: 20,
    });
    expect(tighterPlan.effectiveUsageLimit).toBe(20);
  });

  test("marks budget exhausted when remaining drops below per-use cost or zero", () => {
    const mid = computeBudgetStatus({
      totalBudgetKobo: 5000000,
      spentAmountKobo: 2500000,
      perUseKobo: 25000,
      isActive: true,
    });
    expect(mid.remainingBudgetKobo).toBe(2500000);
    expect(mid.utilizationPercent).toBe(50);
    expect(mid.isExhausted).toBe(false);
    expect(mid.statusLabel).toBe("ACTIVE");

    const lowRemainder = computeBudgetStatus({
      totalBudgetKobo: 100000,
      spentAmountKobo: 80000,
      perUseKobo: 25000,
      isActive: true,
    });
    expect(lowRemainder.remainingBudgetKobo).toBe(20000);
    expect(lowRemainder.isExhausted).toBe(true);
    expect(lowRemainder.statusLabel).toBe("EXHAUSTED");
  });

  test("aggregates unique customers, new customers acquired, CAC, and attributed GMV accurately", () => {
    const metrics = aggregateCampaignMetrics({
      totalBudgetKobo: 5000000, // ₦50,000
      spentAmountKobo: 100000,  // ₦1,000
      perUseKobo: 25000,        // ₦250
      isActive: true,
      redemptions: [
        { userId: "u1", amountKobo: 25000, orderTotalKobo: 300000, isNewCustomer: true },
        { userId: "u2", amountKobo: 25000, orderTotalKobo: 250000, isNewCustomer: true },
        { userId: "u3", amountKobo: 25000, orderTotalKobo: 400000, isNewCustomer: false },
        { userId: "u3", amountKobo: 25000, orderTotalKobo: 350000, isNewCustomer: false },
      ],
    });

    expect(metrics.totalBudget).toBe(50000);
    expect(metrics.spentAmount).toBe(1000);
    expect(metrics.remainingBudget).toBe(49000);
    expect(metrics.targetAcquisitions).toBe(200);
    expect(metrics.totalUses).toBe(4);
    expect(metrics.uniqueCustomersCount).toBe(3);
    expect(metrics.newCustomersAcquiredCount).toBe(2);
    expect(metrics.returningCustomersCount).toBe(1);
    expect(metrics.costPerAcquiredCustomer).toBe(500); // ₦1,000 spent / 2 new customers acquired
    expect(metrics.attributedGmv).toBe(13000); // ₦13,000 total GMV
    expect(metrics.statusLabel).toBe("ACTIVE");
  });
});

describe("Refer & Earn Global Budget Cap & Auto-Pause Math", () => {
  test("calculates one-sided & two-sided referral capacity and detects budget exhaustion", () => {
    const oneSided = computeReferralBudgetStatus(
      { rewardMode: "one_sided", referrerRewardNaira: 100, totalBudgetNaira: 150000 },
      5000000 // ₦50,000 spent
    );
    expect(oneSided.hasBudget).toBe(true);
    expect(oneSided.perReferralRewardNaira).toBe(100);
    expect(oneSided.targetAcquisitions).toBe(1500);
    expect(oneSided.spentNaira).toBe(50000);
    expect(oneSided.remainingBudgetNaira).toBe(100000);
    expect(oneSided.isBudgetExhausted).toBe(false);

    const exhausted = computeReferralBudgetStatus(
      { rewardMode: "two_sided", referrerRewardNaira: 150, refereeRewardNaira: 100, totalBudgetNaira: 50000 },
      4990000 // ₦49,900 spent -> only ₦100 left, less than ₦250 needed
    );
    expect(exhausted.perReferralRewardNaira).toBe(250);
    expect(exhausted.targetAcquisitions).toBe(200);
    expect(exhausted.remainingBudgetNaira).toBe(100);
    expect(exhausted.isBudgetExhausted).toBe(true);
  });
});

describe("Strict Role Lock: Only super-admin & finance-admin can manage promos & referrals", () => {
  const routeFiles = [
    "routes/Admin/discount.routes.js",
    "routes/Admin/platformPromo.routes.js",
    "routes/Admin/vendorPromo.routes.js",
    "routes/Admin/promoAnalytics.routes.js",
    "routes/Admin/referral.routes.js",
  ];

  test.each(routeFiles)("%s locks all write routes with financeAdminOnly", (relPath) => {
    const source = fs.readFileSync(path.join(apiRoot, relPath), "utf8");
    expect(source).toContain("financeAdminOnly");

    const writeRouteLines = source
      .split(/\r?\n/)
      .filter((line) => /router\.(post|patch|put|delete)\s*\(/i.test(line));

    expect(writeRouteLines.length).toBeGreaterThan(0);
    for (const line of writeRouteLines) {
      expect(line).toContain("financeAdminOnly");
      expect(line).not.toMatch(/,\s*adminAuth\s*,/);
    }
  });
});
