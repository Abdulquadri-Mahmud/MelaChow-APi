import { describe, test, expect } from "@jest/globals";
import { commissionLedgerOrderShape } from "../../services/postgres/adminOrders.repository.js";

const cfg = {
  riderSplitMode: "ownership_tiers",
  companyFleetUsageSharePct: 20,
  companyFleetRiderCommissionPct: 10,
  independentRiderCommissionPct: 10,
  paystackFeeBearer: "customer",
  targetContributionPerOrder: 530,
};

describe("Revenue Ledger Per-Order Unit Economics", () => {
  test("Normal Company Fleet order reconciles cash flow to the exact kobo", () => {
    const order = {
      id: "ord-1",
      orderCode: "MC-1001",
      createdAt: new Date("2026-12-01T12:00:00Z"),
      orderStatus: "delivered",
      paymentStatus: "paid",
      subtotal: 300000, // ₦3,000
      deliveryFee: 60000, // ₦600
      serviceFee: 15000, // ₦150
      rewardCreditKobo: 0,
      walletAmountKobo: 0,
      total: 375000, // ₦3,750
      rider: { name: "Musa", vehicleOwnership: "platform", vehicleType: "motorcycle" },
      user: { firstname: "Ada", lastname: "Obi", email: "ada@test.com" },
      vendorOrders: [{ id: "vo-1", vendorTotal: 300000, commission: 15000, escrowAmount: 285000, escrowReleased: true, restaurant: { storeName: "Mama Put" } }],
      items: [],
      walletTransactions: [],
    };

    const row = commissionLedgerOrderShape(order, cfg);
    expect(row.totalCommission).toBe(150);
    expect(row.serviceFee).toBe(150);
    expect(row.fleetUsageShare).toBe(120); // 20% of 600
    expect(row.riderCommission).toBe(60); // 10% of 600
    expect(row.deliverySpread).toBe(180);
    expect(row.riderEarnings).toBe(420); // 70% of 600
    expect(row.vendorPayout).toBe(2850);
    expect(row.corePlatformRevenue).toBe(480);
    expect(row.platformPromoCost).toBe(0);
    expect(row.netPlatformRevenue).toBe(480);
    // Cash flow identity: Customer Paid - Vendor Payout - Rider Payout === Net Platform Revenue
    expect(row.total - row.vendorPayout - row.riderEarnings).toBe(row.netPlatformRevenue);
  });

  test("Platform coupon + Refer & Earn reward credit deducts cleanly from promo pool", () => {
    const order = {
      id: "ord-2",
      orderCode: "MC-1002",
      createdAt: new Date("2026-12-01T12:00:00Z"),
      orderStatus: "completed",
      paymentStatus: "paid",
      subtotal: 250000, // ₦2,500
      deliveryFee: 60000, // ₦600
      serviceFee: 15000, // ₦150
      appliedDiscount: { code: "SAAPADE250", amount: 250, fundedBy: "PLATFORM", campaignType: "REFERRAL_CAMPAIGN" },
      rewardCreditKobo: 10000, // ₦100
      total: 290000, // 2500 + 600 + 150 - 250 - 100 = ₦2,900
      rider: { name: "Musa", vehicleOwnership: "platform", vehicleType: "motorcycle" },
      vendorOrders: [{ id: "vo-2", vendorTotal: 250000, commission: 0, escrowAmount: 250000, escrowReleased: true, restaurant: { storeName: "Buka" } }],
      items: [],
      walletTransactions: [],
    };

    const row = commissionLedgerOrderShape(order, cfg);
    expect(row.corePlatformRevenue).toBe(330); // 150 svc + 180 delivery margin
    expect(row.platformPromoCost).toBe(350); // 250 coupon + 100 referral credit
    expect(row.netPlatformRevenue).toBe(-20);
    expect(row.total - row.vendorPayout - row.riderEarnings).toBe(row.netPlatformRevenue);
  });

  test("Platform Free Delivery shows core delivery split minus full waived fee", () => {
    const order = {
      id: "ord-3",
      orderCode: "MC-1003",
      createdAt: new Date("2026-12-01T12:00:00Z"),
      orderStatus: "delivered",
      paymentStatus: "paid",
      subtotal: 250000,
      deliveryFee: 0, // waived
      serviceFee: 15000,
      freeDeliveryPromo: { eligible: true, claimed: true, originalDeliveryFee: 600 },
      total: 265000, // ₦2,650
      rider: { name: "Musa", vehicleOwnership: "platform" },
      vendorOrders: [{ id: "vo-3", vendorTotal: 250000, commission: 0, escrowAmount: 250000, escrowReleased: false, restaurant: { storeName: "Buka" } }],
      items: [],
      walletTransactions: [],
    };

    const row = commissionLedgerOrderShape(order, cfg);
    expect(row.grossDeliveryFee).toBe(600);
    expect(row.corePlatformRevenue).toBe(330); // 150 svc + 180 delivery split
    expect(row.platformPromoCost).toBe(600);
    expect(row.netPlatformRevenue).toBe(-270); // 150 svc - 420 rider payout
    expect(row.total - row.vendorPayout - row.riderEarnings).toBe(row.netPlatformRevenue);
  });

  test("Vendor-funded Free Delivery costs MelaChow ₦0 and preserves full core revenue", () => {
    const order = {
      id: "ord-4",
      orderCode: "MC-1004",
      createdAt: new Date("2026-12-01T12:00:00Z"),
      orderStatus: "delivered",
      paymentStatus: "paid",
      subtotal: 250000,
      deliveryFee: 0,
      serviceFee: 15000,
      vendorDeliveryPromo: { applied: true, claimed: true, originalDeliveryFee: 600 },
      total: 265000,
      rider: { name: "Tope", vehicleOwnership: "own" }, // independent: 90% rider (540), 10% comm (60)
      vendorOrders: [{ id: "vo-4", vendorTotal: 250000, commission: 0, escrowAmount: 190000, escrowReleased: true, restaurant: { storeName: "Chicken Hub" } }],
      items: [],
      walletTransactions: [],
    };

    const row = commissionLedgerOrderShape(order, cfg);
    expect(row.platformPromoCost).toBe(0);
    expect(row.vendorPromoCost).toBe(600);
    expect(row.riderEarnings).toBe(540);
    expect(row.deliverySpread).toBe(60);
    expect(row.vendorPayout).toBe(1900); // 2500 - 600 vendor-funded delivery
    expect(row.corePlatformRevenue).toBe(210); // 150 svc + 60 rider comm
    expect(row.netPlatformRevenue).toBe(210);
    expect(row.total - row.vendorPayout - row.riderEarnings).toBe(row.netPlatformRevenue);
  });
});
