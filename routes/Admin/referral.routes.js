import express from "express";
import { financeAdminOnly } from "../../middleware/adminAuth.js";
import {
  getAdminReferralsAttributions,
  getAdminReferralsConfig,
  getAdminReferralsOverview,
  patchAdminReferralsConfig,
  patchAdminUserReferralCode,
  reviewAdminReferral,
  revokeAdminCredit,
} from "../../controller/referral.controller.js";

const router = express.Router();

// Locked strictly to super-admin & finance-admin
router.get("/config", financeAdminOnly, getAdminReferralsConfig);
router.patch("/config", financeAdminOnly, patchAdminReferralsConfig);
router.get("/overview", financeAdminOnly, getAdminReferralsOverview);
router.get("/attributions", financeAdminOnly, getAdminReferralsAttributions);
router.patch("/attributions/:id/review", financeAdminOnly, reviewAdminReferral);
router.post("/credits/:id/revoke", financeAdminOnly, revokeAdminCredit);
router.patch("/codes/:userId", financeAdminOnly, patchAdminUserReferralCode);

export default router;
