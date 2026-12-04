import express from "express";
import {
    deleteAdmin,
    forgotPassword,
    getAllAdmins,
    loginAdmin,
    registerAdmin,
    resetPassword,
    logoutAdmin,
    getRecentActivities,
    getMe,
    updateAdminStatus,
    updateAdminRole
} from "../../controller/Admin/admin.controller.js";
import { adminAuth, financeAdminOnly, superAdminOnly } from '../../middleware/adminAuth.js';
import { getOperationalVelocity } from "../../controller/Admin/dashboard.controller.js";
import { getProductAnalyticsSummary } from "../../controller/Admin/productAnalytics.controller.js";
import { getVendorMetrics } from "../../controller/Admin/vendorMetrics.controller.js";
import { getUserMetrics } from "../../controller/Admin/userMetrics.controller.js";
import { debitUserWallet } from "../../controller/user/wallet.controller.js";
import { getCategoryMetrics } from "../../controller/Admin/categoryMetrics.controller.js";
import { getLocationMetrics } from "../../controller/Admin/locationMetrics.controller.js";
import {
    forceFailWithdrawal,
    getAdminWithdrawals,
    retryWithdrawal,
    approvePendingWithdrawal,
} from "../../controller/wallet/withdrawal.controller.js";
import { getPayoutHistory, getAdminWalletBreakdown } from "../../controller/finance/adminFinanceSummary.controller.js";
import {
    getAdminPlatformConfig,
    updateAdminPlatformConfig
} from "../../controller/Admin/platform/platformConfig.controller.js";
import {
    approveVendor,
    getAllVendors,
    getVendor,
    getVendorFoods,
    getVendorPerformance,
    reactivateVendor,
    rejectVendor,
    suspendVendor,
    toggleVendorStatus,
    updateCommission,
    updatePendingVendor,
    updateVendorPayoutDetails,
    updateVendorDeliveryMode,
    setVendorOpenOverride,
    sendVendorOnboardingReminder,
    updateVendorActivity,
    updateVendorMenuItemAvailability,
    getAdminPaystackBanks,
    resolveAdminBankAccount,
} from "../../controller/Admin/vendors_management/vendor.controller.js";
import vendorPromoRoutes from "./vendorPromo.routes.js";
import platformPromoRoutes from "./platformPromo.routes.js";
import promoAnalyticsRoutes from "./promoAnalytics.routes.js";
import { getDeliveryPricingConfig, updateGlobalDeliveryPricing, updateVendorDeliveryLocation } from "../../controller/Admin/platform/deliveryPricing.controller.js";
import { autocompleteDeliveryAddress, getDeliveryPlaceDetails } from "../../controller/location/googleLocation.controller.js";

const router = express.Router();

router.use("/promos", vendorPromoRoutes);
router.use("/promos", platformPromoRoutes);
router.use("/promos", promoAnalyticsRoutes);

// Category Management Routes
router.get("/categories/metrics", adminAuth, getCategoryMetrics);

// Location Management Routes
router.get("/locations/metrics", adminAuth, getLocationMetrics);

// Auth routes (legacy passwordless/non-MFA routes retired; use /api/admin/auth/*)
const retiredAdminAuth = (_req, res) =>
    res.status(410).json({
        success: false,
        message: "This legacy admin auth endpoint is retired. Use /api/admin/auth/*.",
    });
router.post('/register', superAdminOnly, registerAdmin);
router.post("/login", retiredAdminAuth);
router.post("/forgot-password", retiredAdminAuth);
router.post("/reset-password", retiredAdminAuth);
router.post("/logout", retiredAdminAuth);

// Admin management
router.get("/me", adminAuth, getMe);
router.get("/get-all", superAdminOnly, getAllAdmins);
router.patch("/status/:id", superAdminOnly, updateAdminStatus);
router.patch("/role/:id", superAdminOnly, updateAdminRole);
router.delete('/delete/:id', superAdminOnly, deleteAdmin);
router.get("/activities", adminAuth, getRecentActivities);

// Admin Dashboard Analytics
router.get("/dashboard/operational-velocity", adminAuth, getOperationalVelocity);
router.get("/analytics/product-funnel", adminAuth, getProductAnalyticsSummary);

// User Management Routes
router.get("/users/metrics", adminAuth, getUserMetrics);
router.post("/users/:userId/wallet/debit", financeAdminOnly, debitUserWallet);

// Vendor Management Routes (Admin Protected)
router.get("/vendors/metrics", adminAuth, getVendorMetrics);
router.patch("/vendors/approve", adminAuth, approveVendor);
router.patch("/vendors/pending/update", adminAuth, updatePendingVendor);
router.post("/vendors/onboarding-reminder", adminAuth, sendVendorOnboardingReminder);
router.patch("/vendors/reject", adminAuth, rejectVendor);
router.patch("/vendors/suspend", adminAuth, suspendVendor);
router.patch("/vendors/reactivate", adminAuth, reactivateVendor);
router.patch("/vendors/payout-details", superAdminOnly, updateVendorPayoutDetails);
router.get("/banks", adminAuth, getAdminPaystackBanks);
router.get("/banks/resolve", adminAuth, resolveAdminBankAccount);

// GET /api/admin/vendors/get-all?verified=true&suspended=false
router.get("/vendors/get-all", adminAuth, getAllVendors);

// Get one vendor details
// GET /api/admin/vendors/single?vendorId=123
router.get("/vendors/single", adminAuth, getVendor);

// Suspend or reactivate vendor
// PATCH /api/admin/vendors/status?vendorId=123&suspended=true
router.patch("/vendors/status", adminAuth, toggleVendorStatus);

// Update vendor commission
// PATCH /api/admin/vendors/commission
router.patch('/vendors/commission', superAdminOnly, updateCommission);

// Switch vendor delivery management mode
router.patch('/vendors/:vendorId/delivery-mode', superAdminOnly, updateVendorDeliveryMode);
router.patch('/vendors/:vendorId/open-status', superAdminOnly, setVendorOpenOverride);
router.patch('/vendors/:vendorId/activity', adminAuth, updateVendorActivity);
router.patch('/vendors/:vendorId/menu/:itemId/availability', adminAuth, updateVendorMenuItemAvailability);

// Vendor performance metrics
// GET /api/vendors/performance?vendorId=123
router.get("/vendors/performance", adminAuth, getVendorPerformance);

// Vendor foods
// GET /api/vendors/foods?vendorId=123
router.get("/vendors/foods", adminAuth, getVendorFoods);

// Withdrawal/Payout Oversight Routes
router.get("/finance/withdrawals", financeAdminOnly, getAdminWithdrawals);
router.post("/finance/withdrawals/:id/retry", financeAdminOnly, retryWithdrawal);
router.patch("/finance/withdrawals/:id/approve", financeAdminOnly, approvePendingWithdrawal);
router.patch('/withdrawals/:withdrawalId/force-fail', superAdminOnly, forceFailWithdrawal);

// Finance Summary Routes
router.get("/finance/wallet-breakdown", financeAdminOnly, getAdminWalletBreakdown);
router.get("/finance/payout-history", financeAdminOnly, getPayoutHistory);

// Platform Configuration
router.get("/platform-config", adminAuth, getAdminPlatformConfig);
router.put('/platform-config', superAdminOnly, updateAdminPlatformConfig);
router.get("/delivery-pricing", superAdminOnly, getDeliveryPricingConfig);
router.get("/delivery-pricing/locations/autocomplete", superAdminOnly, autocompleteDeliveryAddress);
router.get("/delivery-pricing/locations/place/:placeId", superAdminOnly, getDeliveryPlaceDetails);
router.put("/delivery-pricing/global", superAdminOnly, updateGlobalDeliveryPricing);
router.put("/delivery-pricing/vendors/:vendorId", superAdminOnly, updateVendorDeliveryLocation);

// Manual payout trigger — finance/super admin only, fires the same sweep as the nightly cron
// POST /api/admin/payouts/trigger?type=rider|vendor|all
router.post("/payouts/trigger", financeAdminOnly, async (req, res) => {
    const { type = "all" } = req.query;
    if (!["rider", "vendor", "all"].includes(type)) {
        return res.status(400).json({ success: false, message: "type must be rider, vendor, or all" });
    }
    const { triggerScheduledPayouts } = await import("../../jobs/scheduledPayout.job.js");
    const result = await triggerScheduledPayouts(type);
    if (!result) return res.status(500).json({ success: false, message: "Payout sweep failed before wallets could be queued" });
    return res.json({
        success: true,
        data: result,
        message: result.totalEnqueued
            ? `${result.totalEnqueued} eligible payout(s) queued (${result.vendorCount} vendor, ${result.riderCount} rider).`
            : `No eligible ${type} wallets were queued. Check thresholds, payout details, or existing in-flight payouts.`,
    });
});

export default router;
