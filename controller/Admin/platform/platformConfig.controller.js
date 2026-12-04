import PlatformConfig from "../../../model/platform/PlatformConfig.model.js";
import "../../../model/Admin/admin.model.js";
import logger from "../../../config/logger.js";
import { usePostgresAdminWrites, usePostgresPlatformConfigReads } from "../../../services/postgres/compat.js";
import { platformConfigRepository } from "../../../services/postgres/platformConfig.repository.js";

const DEFAULT_FALLBACK_CONFIG = Object.freeze({
  riderSplitMode: "ownership_tiers",
  companyFleetUsageSharePct: 20,
  companyFleetRiderCommissionPct: 10,
  independentRiderCommissionPct: 10,
  riderFixedPayout: 600,
  riderPayoutType: "flat",
  riderPayoutValue: 600,
  riderMinPayoutBalance: 500,
  riderAssignmentMode: "manual",
  riderTerminationPenaltyHours: 24,
  commissionEnabled: false,
  commissionRate: 5,
  serviceFeeEnabled: true,
  serviceFeeType: "fixed",
  serviceFeeValue: 150,
  serviceFeeCap: 500,
  paystackFeeBearer: "customer",
  vendorTransferFeeBearer: "vendor",
  riderTransferFeeBearer: "rider",
  monthlyFixedOpExBudget: 265000,
  targetContributionPerOrder: 530,
});

const ALLOWED_CONFIG_KEYS = [
  "riderSplitMode",
  "companyFleetUsageSharePct",
  "companyFleetRiderCommissionPct",
  "independentRiderCommissionPct",
  "riderFixedPayout",
  "riderPayoutType",
  "riderPayoutValue",
  "riderMinPayoutBalance",
  "riderAssignmentMode",
  "riderTerminationPenaltyHours",
  "commissionEnabled",
  "commissionRate",
  "serviceFeeEnabled",
  "serviceFeeType",
  "serviceFeeValue",
  "serviceFeeCap",
  "paystackFeeBearer",
  "vendorTransferFeeBearer",
  "riderTransferFeeBearer",
  "monthlyFixedOpExBudget",
  "targetContributionPerOrder",
];

/**
 * GET /api/admin/platform-config
 * Returns current platform financial configuration.
 * If never set, returns the schema defaults.
 */
export const getAdminPlatformConfig = async (req, res) => {
  try {
    if (usePostgresPlatformConfigReads()) {
      const response = await platformConfigRepository.getAdminConfig();
      return res.json(response);
    }

    const config = await PlatformConfig.findOne({ type: "singleton" })
      .populate("lastUpdatedBy", "email name")
      .lean();

    if (!config) {
      return res.json({
        success: true,
        data: {
          ...DEFAULT_FALLBACK_CONFIG,
          lastUpdatedBy: null,
          updatedAt: null,
          _isDefault: true,
        },
      });
    }

    return res.json({
      success: true,
      data: {
        ...DEFAULT_FALLBACK_CONFIG,
        ...config,
        paystackFeeBearer: config.paystackFeeBearer || "customer",
        vendorTransferFeeBearer: config.vendorTransferFeeBearer || "vendor",
        riderTransferFeeBearer: config.riderTransferFeeBearer || "rider",
      },
    });
  } catch (error) {
    logger.error({ error: error.message }, "❌ Failed to fetch platform config");
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/admin/platform-config
 * Upserts the singleton config document.
 * Partial update safe. Validates all percentages, bearers, and guardrails before saving.
 */
export const updateAdminPlatformConfig = async (req, res) => {
  try {
    const adminId = req.admin?._id;
    const {
      riderSplitMode,
      companyFleetUsageSharePct,
      companyFleetRiderCommissionPct,
      independentRiderCommissionPct,
      riderFixedPayout,
      riderPayoutType,
      riderPayoutValue,
      riderMinPayoutBalance,
      riderAssignmentMode,
      riderTerminationPenaltyHours,
      commissionEnabled,
      commissionRate,
      serviceFeeEnabled,
      serviceFeeType,
      serviceFeeValue,
      serviceFeeCap,
      paystackFeeBearer,
      vendorTransferFeeBearer,
      riderTransferFeeBearer,
      monthlyFixedOpExBudget,
      targetContributionPerOrder,
    } = req.body;

    // ── Input validation ───────────────────────────────────────────────────
    const errors = [];

    if (riderSplitMode !== undefined && !["ownership_tiers", "legacy"].includes(riderSplitMode)) {
      errors.push("riderSplitMode must be 'ownership_tiers' or 'legacy'");
    }
    if (companyFleetUsageSharePct !== undefined && (typeof companyFleetUsageSharePct !== "number" || companyFleetUsageSharePct < 0 || companyFleetUsageSharePct > 100)) {
      errors.push("companyFleetUsageSharePct must be a number between 0 and 100");
    }
    if (companyFleetRiderCommissionPct !== undefined && (typeof companyFleetRiderCommissionPct !== "number" || companyFleetRiderCommissionPct < 0 || companyFleetRiderCommissionPct > 100)) {
      errors.push("companyFleetRiderCommissionPct must be a number between 0 and 100");
    }
    if (
      typeof companyFleetUsageSharePct === "number" &&
      typeof companyFleetRiderCommissionPct === "number" &&
      companyFleetUsageSharePct + companyFleetRiderCommissionPct > 100
    ) {
      errors.push("companyFleetUsageSharePct + companyFleetRiderCommissionPct cannot exceed 100%");
    }
    if (independentRiderCommissionPct !== undefined && (typeof independentRiderCommissionPct !== "number" || independentRiderCommissionPct < 0 || independentRiderCommissionPct > 100)) {
      errors.push("independentRiderCommissionPct must be a number between 0 and 100");
    }

    if (riderFixedPayout !== undefined && (typeof riderFixedPayout !== "number" || riderFixedPayout < 0)) {
      errors.push("riderFixedPayout must be a non-negative number");
    }
    if (riderPayoutType !== undefined && !["flat", "percentage"].includes(riderPayoutType)) {
      errors.push("riderPayoutType must be 'flat' or 'percentage'");
    }
    if (riderPayoutValue !== undefined && (typeof riderPayoutValue !== "number" || riderPayoutValue < 0)) {
      errors.push("riderPayoutValue must be a non-negative number");
    }
    if (riderPayoutType === "percentage" && typeof riderPayoutValue === "number" && riderPayoutValue > 100) {
      errors.push("Percentage rider payout cannot exceed 100%");
    }

    if (riderMinPayoutBalance !== undefined && (typeof riderMinPayoutBalance !== "number" || riderMinPayoutBalance < 0)) {
      errors.push("riderMinPayoutBalance must be a non-negative number");
    }
    if (riderAssignmentMode !== undefined && !["manual", "automatic"].includes(riderAssignmentMode)) {
      errors.push("riderAssignmentMode must be 'manual' or 'automatic'");
    }
    if (
      riderTerminationPenaltyHours !== undefined &&
      (!Number.isInteger(riderTerminationPenaltyHours) || riderTerminationPenaltyHours < 1 || riderTerminationPenaltyHours > 720)
    ) {
      errors.push("riderTerminationPenaltyHours must be a whole number between 1 and 720");
    }

    if (commissionRate !== undefined && (typeof commissionRate !== "number" || commissionRate < 0 || commissionRate > 100)) {
      errors.push("commissionRate must be a number between 0 and 100");
    }

    if (serviceFeeType !== undefined && !["fixed", "percentage"].includes(serviceFeeType)) {
      errors.push("serviceFeeType must be 'fixed' or 'percentage'");
    }
    if (serviceFeeValue !== undefined && typeof serviceFeeValue !== "number") {
      errors.push("serviceFeeValue must be a number");
    }
    if (serviceFeeValue !== undefined && serviceFeeType === "percentage" && serviceFeeValue > 20) {
      errors.push("Percentage service fee cannot exceed 20%");
    }
    if (serviceFeeCap !== undefined && (typeof serviceFeeCap !== "number" || serviceFeeCap < 0)) {
      errors.push("serviceFeeCap must be a non-negative number");
    }

    if (paystackFeeBearer !== undefined && !["customer", "platform"].includes(paystackFeeBearer)) {
      errors.push("paystackFeeBearer must be 'customer' or 'platform'");
    }
    if (vendorTransferFeeBearer !== undefined && !["vendor", "platform"].includes(vendorTransferFeeBearer)) {
      errors.push("vendorTransferFeeBearer must be 'vendor' or 'platform'");
    }
    if (riderTransferFeeBearer !== undefined && !["rider", "platform"].includes(riderTransferFeeBearer)) {
      errors.push("riderTransferFeeBearer must be 'rider' or 'platform'");
    }

    if (monthlyFixedOpExBudget !== undefined && (typeof monthlyFixedOpExBudget !== "number" || monthlyFixedOpExBudget < 0)) {
      errors.push("monthlyFixedOpExBudget must be a non-negative number");
    }
    if (targetContributionPerOrder !== undefined && (typeof targetContributionPerOrder !== "number" || targetContributionPerOrder <= 0)) {
      errors.push("targetContributionPerOrder must be a positive number");
    }

    if (errors.length > 0) {
      return res.status(400).json({ success: false, errors });
    }

    if (usePostgresAdminWrites()) {
      const changes = {};
      for (const key of ALLOWED_CONFIG_KEYS) {
        if (req.body[key] !== undefined) changes[key] = req.body[key];
      }
      // Guardrail: verify combined company fleet percentage against stored values on partial updates
      const current = await platformConfigRepository.getRuntimeConfig();
      const nextFleetShare = changes.companyFleetUsageSharePct ?? current.companyFleetUsageSharePct ?? 20;
      const nextFleetComm = changes.companyFleetRiderCommissionPct ?? current.companyFleetRiderCommissionPct ?? 10;
      if (nextFleetShare + nextFleetComm > 100) {
        return res.status(400).json({
          success: false,
          errors: ["companyFleetUsageSharePct + companyFleetRiderCommissionPct cannot exceed 100%"],
        });
      }
      return res.json(await platformConfigRepository.updateAdminConfig(adminId, changes));
    }

    const update = { lastUpdatedBy: adminId };
    for (const key of ALLOWED_CONFIG_KEYS) {
      if (req.body[key] !== undefined) update[key] = req.body[key];
    }

    const config = await PlatformConfig.findOneAndUpdate(
      { type: "singleton" },
      { $set: update },
      { new: true, upsert: true, runValidators: true }
    ).populate("lastUpdatedBy", "email name");

    logger.info(
      { adminId, changes: Object.keys(update).filter((k) => k !== "lastUpdatedBy") },
      "✅ Platform config updated"
    );

    return res.json({
      success: true,
      message: "Platform configuration updated. Changes take effect on the next order.",
      data: config,
    });
  } catch (error) {
    logger.error({ error: error.message }, "❌ Failed to update platform config");
    return res.status(500).json({ success: false, message: error.message });
  }
};
