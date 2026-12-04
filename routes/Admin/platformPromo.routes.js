import express from "express";
import { adminAuth, financeAdminOnly } from "../../middleware/adminAuth.js";
import {
  listPlatformDeliveryPromos,
  createPlatformDeliveryPromo,
  deactivatePlatformDeliveryPromo,
  updatePlatformDeliveryPromo,
  reactivatePlatformDeliveryPromo,
  getPlatformPromoStats,
} from "../../controller/Admin/platformPromo.controller.js";

const router = express.Router();

// Read access for authenticated admins; ALL create/edit/activate/deactivate strictly locked to super-admin & finance-admin.
router.get("/platform-delivery", adminAuth, listPlatformDeliveryPromos);
router.post("/platform-delivery", financeAdminOnly, createPlatformDeliveryPromo);
router.patch("/platform-delivery/:promoId/deactivate", financeAdminOnly, deactivatePlatformDeliveryPromo);
router.get("/platform-delivery/:promoId/stats", adminAuth, getPlatformPromoStats);
router.patch("/platform-delivery/:promoId", financeAdminOnly, updatePlatformDeliveryPromo);
router.patch("/platform-delivery/:promoId/reactivate", financeAdminOnly, reactivatePlatformDeliveryPromo);

export default router;
