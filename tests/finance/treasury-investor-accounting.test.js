import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  PROPOSAL_DEFAULT_BUCKETS,
  MONTHLY_BILL_DEFAULTS,
  calculatePoolCashSummary,
  calculateBucketRollup,
  calculateMonthlyInvestorPayout,
  calculateMonthlyBillsSummary,
  calculateCashVsLiabilityReconciliation,
  computeOperatingMonthNumber,
  nairaToKobo,
} from "../../services/postgres/treasuryMath.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(__dirname, "../..");

describe("Phase 3 Investor Treasury, Budget Buckets & Profit-Share Math", () => {
  test("proposal default buckets sum to exact ₦3,675,800 and every bucket matches its line items", () => {
    const totalAllocated = PROPOSAL_DEFAULT_BUCKETS.reduce((s, b) => s + b.allocatedNaira, 0);
    expect(totalAllocated).toBe(3675800);

    for (const bucket of PROPOSAL_DEFAULT_BUCKETS) {
      const lineSum = bucket.lineItems.reduce((s, li) => s + li.quantity * li.unitCostNaira, 0);
      expect(lineSum).toBe(bucket.allocatedNaira);
    }

    const monthlyCapSum = MONTHLY_BILL_DEFAULTS.reduce((s, m) => s + m.capNaira, 0);
    expect(monthlyCapSum).toBe(265000);
  });

  test("tracks Collected -> Spent -> Remaining Cash and exact 1.5x Return Cap", () => {
    const summary = calculatePoolCashSummary({
      targetAmountKobo: nairaToKobo(3675800),
      collectedKobo: nairaToKobo(3675800),
      investorSpentKobo: nairaToKobo(1400000),
      investorBillsSpentKobo: nairaToKobo(265000),
      returnCapMultiplier: 1.5,
      cumulativePayoutKobo: nairaToKobo(513700),
    });

    expect(summary.collectedAmount).toBe(3675800);
    expect(summary.totalSpentFromPool).toBe(1665000);
    expect(summary.remainingPoolCash).toBe(2010800);
    expect(summary.returnCapTotal).toBe(5513700);
    expect(summary.remainingToCap).toBe(5000000);
    expect(summary.isCapReached).toBe(false);
  });

  test("enforces 3-month grace period, positive net profit check, 25% share, and 1.5x cap clipping", () => {
    const capTotalKobo = nairaToKobo(5513700);

    // Month 2 (within 3-month grace) -> ₦0 even with profit
    const m2 = calculateMonthlyInvestorPayout({
      netOrderRevenueKobo: nairaToKobo(600000),
      operatingBillsKobo: nairaToKobo(265000),
      operatingMonthNumber: 2,
      gracePeriodMonths: 3,
      profitSharePct: 25,
      returnCapTotalKobo: capTotalKobo,
      priorCumulativePaidKobo: 0,
    });
    expect(m2.status).toBe("GRACE_PERIOD");
    expect(m2.calculatedPayout).toBe(0);
    expect(m2.monthlyNetProfit).toBe(335000);

    // Month 4 with loss -> NO_PROFIT
    const m4Loss = calculateMonthlyInvestorPayout({
      netOrderRevenueKobo: nairaToKobo(200000),
      operatingBillsKobo: nairaToKobo(265000),
      operatingMonthNumber: 4,
      gracePeriodMonths: 3,
      profitSharePct: 25,
      returnCapTotalKobo: capTotalKobo,
      priorCumulativePaidKobo: 0,
    });
    expect(m4Loss.status).toBe("NO_PROFIT");
    expect(m4Loss.calculatedPayout).toBe(0);

    // Month 4 with ₦400,000 net profit -> 25% = ₦100,000
    const m4Profit = calculateMonthlyInvestorPayout({
      netOrderRevenueKobo: nairaToKobo(665000),
      operatingBillsKobo: nairaToKobo(265000),
      operatingMonthNumber: 4,
      gracePeriodMonths: 3,
      profitSharePct: 25,
      returnCapTotalKobo: capTotalKobo,
      priorCumulativePaidKobo: 0,
    });
    expect(m4Profit.status).toBe("PENDING_PAYOUT");
    expect(m4Profit.monthlyNetProfit).toBe(400000);
    expect(m4Profit.calculatedPayout).toBe(100000);
    expect(m4Profit.companyRetainedProfit).toBe(300000);

    // Final month near 1.5x cap -> clips cleanly to remaining ₦40,000 cap
    const finalClip = calculateMonthlyInvestorPayout({
      netOrderRevenueKobo: nairaToKobo(1065000),
      operatingBillsKobo: nairaToKobo(265000),
      operatingMonthNumber: 26,
      gracePeriodMonths: 3,
      profitSharePct: 25,
      returnCapTotalKobo: capTotalKobo,
      priorCumulativePaidKobo: nairaToKobo(5473700),
    });
    expect(finalClip.status).toBe("PENDING_PAYOUT");
    expect(finalClip.calculatedPayout).toBe(40000);

    // Already reached 1.5x cap -> CAP_REACHED
    const done = calculateMonthlyInvestorPayout({
      netOrderRevenueKobo: nairaToKobo(1065000),
      operatingBillsKobo: nairaToKobo(265000),
      operatingMonthNumber: 27,
      gracePeriodMonths: 3,
      profitSharePct: 25,
      returnCapTotalKobo: capTotalKobo,
      priorCumulativePaidKobo: capTotalKobo,
    });
    expect(done.status).toBe("CAP_REACHED");
    expect(done.calculatedPayout).toBe(0);
  });

  test("computes bucket & granular line item spent/remaining and over-budget alerts", () => {
    const rollup = calculateBucketRollup(
      { id: "b1", poolId: "p1", name: "Dedicated Fleet & Gear", allocatedAmount: BigInt(nairaToKobo(1365000)) },
      [
        { id: "li1", bucketId: "b1", name: "Bicycles + Boxes", quantity: 3, unitCost: BigInt(nairaToKobo(145000)), allocatedAmount: BigInt(nairaToKobo(435000)) },
        { id: "li2", bucketId: "b1", name: "Reflector Jackets", quantity: 5, unitCost: BigInt(nairaToKobo(6000)), allocatedAmount: BigInt(nairaToKobo(30000)) },
      ],
      [
        { bucketId: "b1", lineItemId: "li1", totalAmount: BigInt(nairaToKobo(290000)) },
        { bucketId: "b1", lineItemId: "li2", totalAmount: BigInt(nairaToKobo(35000)) },
      ]
    );

    expect(rollup.spentAmount).toBe(325000);
    expect(rollup.remainingAmount).toBe(1040000);
    expect(rollup.overBudget).toBe(false);
    expect(rollup.lineItems[0].remainingAmount).toBe(145000);
    expect(rollup.lineItems[1].overBudget).toBe(true);
    expect(rollup.lineItems[1].remainingAmount).toBe(-5000);
  });

  test("detects monthly bill category cap alerts and separates company cash from liabilities", () => {
    const billsSummary = calculateMonthlyBillsSummary(
      [
        { category: "CLOUD_HOSTING", label: "Cloud", budgetedCap: BigInt(nairaToKobo(60000)), actualAmount: BigInt(nairaToKobo(58000)), fundingSource: "INVESTOR_POOL", paymentStatus: "PAID" },
        { category: "GOOGLE_MAPS", label: "Maps", budgetedCap: BigInt(nairaToKobo(22000)), actualAmount: BigInt(nairaToKobo(31000)), fundingSource: "OPERATING_REVENUE", paymentStatus: "PAID" },
      ],
      265000
    );
    expect(billsSummary.actualTotal).toBe(89000);
    expect(billsSummary.overCapAlerts).toHaveLength(1);
    expect(billsSummary.overCapAlerts[0].category).toBe("GOOGLE_MAPS");
    expect(billsSummary.byFundingSource.investorPool).toBe(58000);
    expect(billsSummary.byFundingSource.operatingRevenue).toBe(31000);

    const rec = calculateCashVsLiabilityReconciliation({
      investorPoolCashRemainingKobo: nairaToKobo(2000000),
      cumulativeNetOrderRevenueKobo: nairaToKobo(500000),
      operatingFundedBillsKobo: nairaToKobo(100000),
      operatingFundedExpensesKobo: nairaToKobo(50000),
      investorPayoutsPaidKobo: nairaToKobo(50000),
      vendorWalletLiabilityKobo: nairaToKobo(800000),
      riderWalletLiabilityKobo: nairaToKobo(150000),
      unreleasedEscrowKobo: nairaToKobo(250000),
    });
    expect(rec.companyCash.operatingRetainedCash).toBe(300000);
    expect(rec.companyCash.totalCompanyOwnCash).toBe(2300000);
    expect(rec.thirdPartyLiabilities.totalLiabilities).toBe(1200000);
    expect(rec.combinedCustodialAndCompanyCash).toBe(3500000);

    expect(computeOperatingMonthNumber("2026-12-01T00:00:00.000Z", "2027-03")).toBe(4);
  });
});

describe("Strict Immutability (NO DELETE) & Finance Admin Role Guards", () => {
  test("treasury.routes.js defines ZERO DELETE routes and locks every route with financeAdminOnly", () => {
    const source = fs.readFileSync(path.join(apiRoot, "routes/Admin/treasury.routes.js"), "utf8");
    expect(source).not.toMatch(/router\.delete\s*\(/i);

    const routeLines = source
      .split(/\r?\n/)
      .filter((line) => /router\.(get|post|patch|put)\s*\(/i.test(line));
    expect(routeLines.length).toBeGreaterThanOrEqual(15);
    for (const line of routeLines) {
      expect(line).toContain("financeAdminOnly");
    }
  });

  test("treasury.repository.js contains ZERO Prisma delete/deleteMany operations", () => {
    const source = fs.readFileSync(path.join(apiRoot, "services/postgres/treasury.repository.js"), "utf8");
    expect(source).not.toMatch(/\.delete\s*\(/i);
    expect(source).not.toMatch(/\.deleteMany\s*\(/i);
  });
});
