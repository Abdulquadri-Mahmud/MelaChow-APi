import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import {
  calculateDeliveryRevenueSplitKobo,
  calculateRiderPayoutKobo,
  describeRiderPayout,
} from "../../services/postgres/riderPayout.js";
import {
  getEffectiveFeeConfig,
  computeActorPayout,
  calculatePaystackTransferFee,
} from "../../utils/paystackFees.js";
import { moneyResponseToNaira } from "../../utils/moneyContract.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Phase 1: Two-tier ownership revenue splits, transfer fees & money contract", () => {
  it("splits company-owned motorcycle (₦1,000) into 70% rider / 20% fleet + 10% commission", () => {
    const split = calculateDeliveryRevenueSplitKobo(100_000, {}, "platform");
    expect(split.vehicleOwnership).toBe("platform");
    expect(split.riderPayoutKobo).toBe(70_000);
    expect(split.fleetUsageShareKobo).toBe(20_000);
    expect(split.riderCommissionKobo).toBe(10_000);
    expect(split.platformDeliveryTotalKobo).toBe(30_000);
    expect(split.riderPayoutKobo + split.fleetUsageShareKobo + split.riderCommissionKobo).toBe(100_000);
  });

  it("splits company-owned bicycle (₦600) into ₦420 rider / ₦120 fleet + ₦60 commission", () => {
    const split = calculateDeliveryRevenueSplitKobo(60_000, {}, "platform");
    expect(split.riderPayoutKobo).toBe(42_000);
    expect(split.fleetUsageShareKobo).toBe(12_000);
    expect(split.riderCommissionKobo).toBe(6_000);
    expect(split.platformDeliveryTotalKobo).toBe(18_000);
  });

  it("splits independent rider (₦1,000) into 90% rider / 0% fleet + 10% commission", () => {
    const split = calculateDeliveryRevenueSplitKobo(100_000, {}, "own");
    expect(split.vehicleOwnership).toBe("own");
    expect(split.riderPayoutKobo).toBe(90_000);
    expect(split.fleetUsageShareKobo).toBe(0);
    expect(split.riderCommissionKobo).toBe(10_000);
    expect(split.platformDeliveryTotalKobo).toBe(10_000);
  });

  it("preserves exact kobo sum with zero rounding drift on odd delivery fees", () => {
    for (const fee of [33_333, 55_555, 77_777, 1, 99]) {
      const company = calculateDeliveryRevenueSplitKobo(fee, { companyFleetUsageSharePct: 20, companyFleetRiderCommissionPct: 10 }, "platform");
      expect(company.riderPayoutKobo + company.fleetUsageShareKobo + company.riderCommissionKobo).toBe(fee);

      const indep = calculateDeliveryRevenueSplitKobo(fee, { independentRiderCommissionPct: 10 }, "own");
      expect(indep.riderPayoutKobo + indep.fleetUsageShareKobo + indep.riderCommissionKobo).toBe(fee);
    }
  });

  it("respects custom admin percentages and clamps company total at 100%", () => {
    const custom = calculateDeliveryRevenueSplitKobo(
      100_000,
      { riderSplitMode: "ownership_tiers", companyFleetUsageSharePct: 25, companyFleetRiderCommissionPct: 15 },
      "platform"
    );
    expect(custom.fleetUsageShareKobo).toBe(25_000);
    expect(custom.riderCommissionKobo).toBe(15_000);
    expect(custom.riderPayoutKobo).toBe(60_000);
    expect(calculateRiderPayoutKobo(100_000, { riderSplitMode: "ownership_tiers", companyFleetUsageSharePct: 80, companyFleetRiderCommissionPct: 40 }, "platform")).toBe(0);
    expect(describeRiderPayout({})).toContain("70% Rider");
    expect(describeRiderPayout({})).toContain("90% Rider");
  });

  it("defaults both vendors and riders to absorbing their own Paystack transfer fees", () => {
    const riderCfg = getEffectiveFeeConfig("rider", {}, {});
    const vendorCfg = getEffectiveFeeConfig("vendor", {}, {});
    expect(riderCfg.feeBearer).toBe("rider");
    expect(vendorCfg.feeBearer).toBe("vendor");

    const riderPayout = computeActorPayout("rider", 4000, riderCfg);
    expect(riderPayout.feeChargedToActor).toBe(calculatePaystackTransferFee(4000));
    expect(riderPayout.net).toBe(3990);

    const platformAbsorbed = computeActorPayout("rider", 4000, getEffectiveFeeConfig("rider", {}, { riderTransferFeeBearer: "platform" }));
    expect(platformAbsorbed.feeChargedToActor).toBe(0);
    expect(platformAbsorbed.net).toBe(4000);
  });

  it("retires SAMKA_RIDER_COMMISSION_NAIRA from samkaLogistics.service.js", async () => {
    const samkaSrc = await fs.readFile(path.resolve(__dirname, "../../services/logistics/samkaLogistics.service.js"), "utf8");
    expect(samkaSrc).not.toContain("process.env.SAMKA_RIDER_COMMISSION_NAIRA");
  });

  it("converts all new Net Platform Revenue & Break-Even kobo fields to naira while preserving counts/percents", () => {
    const converted = moneyResponseToNaira({
      moneyUnit: "kobo",
      grossPlatformRevenue: 53_000,
      totalFleetUsageShareRevenue: 20_000,
      totalRiderCommissionRevenue: 10_000,
      totalPlatformPromoSubsidiesAmount: 25_000,
      totalPlatformAbsorbedTransferFeesAmount: 0,
      totalRefundReversalsAmount: 0,
      netPlatformOrderRevenue: 28_000,
      platformKept: 28_000,
      breakEven: {
        monthlyFixedOpExAmount: 26_500_000,
        effectiveContributionPerOrderAmount: 53_000,
        dailyBreakEvenOrders: 17,
        monthlyBreakEvenOrders: 500,
        todayProgressPercent: 65,
      },
    });
    expect(converted.moneyUnit).toBe("naira");
    expect(converted.grossPlatformRevenue).toBe(530);
    expect(converted.netPlatformOrderRevenue).toBe(280);
    expect(converted.platformKept).toBe(280);
    expect(converted.breakEven.monthlyFixedOpExAmount).toBe(265000);
    expect(converted.breakEven.effectiveContributionPerOrderAmount).toBe(530);
    expect(converted.breakEven.dailyBreakEvenOrders).toBe(17);
    expect(converted.breakEven.todayProgressPercent).toBe(65);
  });
});
