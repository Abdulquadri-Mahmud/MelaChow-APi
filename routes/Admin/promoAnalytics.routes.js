import express from "express";
import { adminAuth, financeAdminOnly } from "../../middleware/adminAuth.js";
import {
  getPromoBudgetAnalytics,
  createReferralCampaign,
} from "../../controller/Admin/promoAnalytics.controller.js";

const router = express.Router();

// Read analytics: any authenticated admin can inspect performance,
// while creation/management of ALL promos & referrals is strictly locked to super-admin & finance-admin.
router.get("/analytics", adminAuth, getPromoBudgetAnalytics);
router.post("/referrals", financeAdminOnly, createReferralCampaign);

export default router;
