import { promoAnalyticsRepository } from "../../services/postgres/promoAnalytics.repository.js";
import { discountRepository } from "../../services/postgres/discount.repository.js";
import { calculatePromoBudgetPlan } from "../../services/postgres/promoBudget.js";
import logger from "../../config/logger.js";

/**
 * GET /api/admin/promos/analytics
 * Unified promo, coupon, delivery promo & referral spend and customer acquisition ledger.
 */
export const getPromoBudgetAnalytics = async (req, res) => {
  try {
    const { type, status, fundedBy, search } = req.query;
    const data = await promoAnalyticsRepository.getUnifiedAnalytics({
      type,
      status,
      fundedBy,
      search,
    });

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to fetch promo budget analytics");
    return res.status(500).json({
      success: false,
      message: "Failed to load promo & referral analytics",
    });
  }
};

/**
 * POST /api/admin/promos/referrals
 * Restricted to super-admin & finance-admin.
 * Creates a budget-capped Referral Campaign (e.g. ₦50,000 budget ÷ ₦250 reward = 200 new customers).
 */
export const createReferralCampaign = async (req, res) => {
  try {
    const {
      code,
      description,
      totalBudget,
      perUseAmount,
      minOrderAmount = 0,
      userUsageLimit = 1,
      startDate,
      endDate,
      isActive = true,
    } = req.body;

    const cleanCode = String(code || "").trim().toUpperCase();
    if (!cleanCode || cleanCode.length < 3) {
      return res.status(400).json({
        success: false,
        message: "Referral code must be at least 3 characters",
      });
    }

    const parsedBudget = Number(totalBudget);
    const parsedReward = Number(perUseAmount);
    if (!Number.isFinite(parsedBudget) || parsedBudget <= 0) {
      return res.status(400).json({
        success: false,
        message: "totalBudget must be greater than 0",
      });
    }
    if (!Number.isFinite(parsedReward) || parsedReward <= 0) {
      return res.status(400).json({
        success: false,
        message: "perUseAmount (reward per customer) must be greater than 0",
      });
    }
    if (parsedReward > parsedBudget) {
      return res.status(400).json({
        success: false,
        message: "Reward per customer cannot exceed totalBudget",
      });
    }

    const existing = await discountRepository.byCode(cleanCode);
    if (existing) {
      return res.status(400).json({
        success: false,
        message: "A promo or referral code with this name already exists",
      });
    }

    const plan = calculatePromoBudgetPlan({
      totalBudgetNaira: parsedBudget,
      perUseNaira: parsedReward,
    });

    const campaign = await discountRepository.create({
      code: cleanCode,
      description: String(description || `Referral campaign (${cleanCode})`).trim(),
      campaignType: "REFERRAL",
      type: "FIXED",
      value: parsedReward,
      scope: "GLOBAL_ORDER",
      fundedBy: "PLATFORM",
      minOrderAmount: Math.max(0, Number(minOrderAmount) || 0),
      totalBudget: parsedBudget,
      perUseAmount: parsedReward,
      usageLimit: plan.autoTargetUses,
      userUsageLimit: Math.max(1, Number(userUsageLimit) || 1),
      startDate: startDate ? new Date(startDate) : new Date(),
      endDate: endDate ? new Date(endDate) : null,
      isActive: Boolean(isActive),
      createdByAdminId: req.postgresAdminId || null,
    });

    return res.status(201).json({
      success: true,
      message: `Referral campaign ${cleanCode} created (targets up to ${plan.autoTargetUses} customers)`,
      data: campaign,
      campaign,
    });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to create referral campaign");
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to create referral campaign",
    });
  }
};
