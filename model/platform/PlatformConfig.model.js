import mongoose from "mongoose";

/**
 * Singleton platform configuration document.
 * Only ONE document exists (type: "singleton").
 * Admin updates propagate platform-wide immediately on next order/delivery.
 *
 * Design: all financial defaults mirror current hardcoded values so the
 * platform behaves identically if no admin has touched this yet.
 */
const platformConfigSchema = new mongoose.Schema(
  {
    // Singleton enforcement key — never expose to client
    type: {
      type: String,
      default: "singleton",
    },

    // ── Delivery Spread ───────────────────────────────────────────────────
    // Customer pays deliveryFee (set per city or per vendor override).
    // Rider receives riderFixedPayout (fixed amount).
    // Platform retains spread = deliveryFee - riderFixedPayout.
    //
    // If deliveryFee < riderFixedPayout, rider receives deliveryFee
    // and spread is ₦0. This is a business risk admin should avoid
    // by keeping riderFixedPayout ≤ the lowest city delivery fee.
    riderSplitMode: {
      type: String,
      enum: ["ownership_tiers", "legacy"],
      default: "ownership_tiers",
    },
    companyFleetUsageSharePct: {
      type: Number,
      default: 20,
      min: [0, "Fleet usage share cannot be negative"],
      max: [100, "Fleet usage share cannot exceed 100%"],
    },
    companyFleetRiderCommissionPct: {
      type: Number,
      default: 10,
      min: [0, "Company fleet rider commission cannot be negative"],
      max: [100, "Company fleet rider commission cannot exceed 100%"],
    },
    independentRiderCommissionPct: {
      type: Number,
      default: 10,
      min: [0, "Independent rider commission cannot be negative"],
      max: [100, "Independent rider commission cannot exceed 100%"],
    },
    riderFixedPayout: {
      type: Number,
      default: 600,
      min: [0, "Rider payout cannot be negative"],
    },
    riderPayoutType: {
      type: String,
      enum: ["flat", "percentage"],
      default: "flat",
    },
    riderPayoutValue: {
      type: Number,
      default: 600,
      min: [0, "Rider payout value cannot be negative"],
      max: [1000000, "Rider payout value is too large"],
    },

    // Minimum wallet balance a rider must accumulate before the nightly
    // payout sweep will initiate a transfer. Defaults to ₦500 so riders
    // are paid out quickly after even a single delivery.
    riderMinPayoutBalance: {
      type: Number,
      default: 500,
      min: [0, "Min payout balance cannot be negative"],
    },

    riderAssignmentMode: {
      type: String,
      enum: ["manual", "automatic"],
      default: "manual",
    },
    // Admin-configurable suspension for post-pickup termination strikes.
    riderTerminationPenaltyHours: {
      type: Number,
      default: 24,
      min: [1, "Termination penalty must be at least 1 hour"],
      max: [720, "Termination penalty cannot exceed 720 hours"],
    },

    // ── Commission ────────────────────────────────────────────────────────
    // Percentage of vendor food subtotal taken by platform.
    // Currently disabled (commissionEnabled: false, rate: 0).
    // Enable post-launch once vendor trust is established.
    commissionEnabled: {
      type: Boolean,
      default: false,
    },
    commissionRate: {
      type: Number,
      default: 0,
      min: [0, "Commission rate cannot be negative"],
      max: [100, "Commission rate cannot exceed 100%"],
    },

    // ── Service Fee ───────────────────────────────────────────────────────
    // Flat or percentage fee charged to customer per order.
    // NEVER applied when any delivery promo is active for the order
    // (either platform first-order promo or vendor-sponsored promo).
    //
    // Rationale: customer receiving a promo benefit should not also
    // be hit with a service fee in the same transaction.
    serviceFeeEnabled: {
      type: Boolean,
      default: false,
    },
    serviceFeeType: {
      type: String,
      enum: ["fixed", "percentage"],
      default: "fixed",
    },
    // For fixed: naira amount (e.g., 100 = ₦100)
    // For percentage: percentage value (e.g., 2.5 = 2.5%)
    serviceFeeValue: {
      type: Number,
      default: 0,
      min: [0, "Service fee value cannot be negative"],
    },
    // Hard cap prevents percentage fee from becoming unreasonable on large orders
    serviceFeeCap: {
      type: Number,
      default: 500,
      min: [0, "Service fee cap cannot be negative"],
    },

    // ── Paystack Fee Bearer ────────────────────────────────────────────────
    // Manual mirror of the Paystack Merchant Dashboard setting ("customer" | "platform").
    // Must be kept in sync with the Paystack Dashboard fee allocation toggle.
    // - "customer": Customer is charged order subtotal + Paystack processing fees.
    // - "platform": Platform absorbs processing fees; customer is charged order subtotal only.
    paystackFeeBearer: {
      type: String,
      enum: ["customer", "platform"],
      default: "customer",
    },
    vendorTransferFeeBearer: {
      type: String,
      enum: ["vendor", "platform"],
      default: "vendor",
    },
    riderTransferFeeBearer: {
      type: String,
      enum: ["rider", "platform"],
      default: "rider",
    },
    monthlyFixedOpExBudget: {
      type: Number,
      default: 265000,
      min: [0, "Monthly fixed OpEx budget cannot be negative"],
    },
    targetContributionPerOrder: {
      type: Number,
      default: 530,
      min: [1, "Target contribution per order must be positive"],
    },

    // ── Rider payout schedule ─────────────────────────────────────────────
    riderPayoutHour: {
      type: Number,
      default: 10,
      min: [0, "Payout hour cannot be negative"],
      max: [23, "Payout hour must be a valid hour"],
    },

    // ── Referral Program Configuration (Super Admin) ──────────────────────
    referralConfig: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
    },

    // ── Audit ─────────────────────────────────────────────────────────────
    lastUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
      default: null,
    },
  },
  { timestamps: true }
);

// Unique index on type enforces singleton — findOneAndUpdate with upsert is safe
platformConfigSchema.index({ type: 1 }, { unique: true });

const PlatformConfig = mongoose.model("PlatformConfig", platformConfigSchema);
export default PlatformConfig;
