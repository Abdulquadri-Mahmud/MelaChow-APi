import express from "express";
import {
    getAllOrders,
    getSingleOrder,
    getOrderStats,
    adminOverrideOrderStatus,
    acceptOrderOnBehalfOfRestaurant,
    getPlatformManagedOrders,
    getCommissionLedger,
    assignRiderToOrder
} from "../../controller/Admin/order_management/adminOrder.controller.js";
import { adminAuth, financeAdminOnly } from "../../middleware/adminAuth.js";

const router = express.Router();

// Specific routes first to avoid parameter collision
router.get("/stats", adminAuth, getOrderStats);
router.get("/platform-managed", adminAuth, getPlatformManagedOrders);
router.get("/commission-ledger", financeAdminOnly, getCommissionLedger);

// List and single item routes
router.get("/", adminAuth, getAllOrders);
router.get("/:orderId", adminAuth, getSingleOrder);

// Accept order on behalf of restaurant
router.post("/:orderId/accept", adminAuth, acceptOrderOnBehalfOfRestaurant);

// Status overrides
router.patch("/:orderId/status", adminAuth, adminOverrideOrderStatus);

// Rider Assignment (DISABLED: Flow is now fully automatic broadcast-based)
// router.patch("/:vendorOrderId/assign-rider", adminAuth, assignRiderToOrder);

export default router;
