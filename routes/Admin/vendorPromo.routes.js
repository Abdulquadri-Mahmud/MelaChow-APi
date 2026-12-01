import express from "express";
import { adminAuth, financeAdminOnly } from "../../middleware/adminAuth.js";
import {
  listVendorDeliveryPromos,
  createVendorDeliveryPromo,
  deactivateVendorDeliveryPromo,
  getVendorDeliveryPromo,
} from "../../controller/Admin/vendorPromo.controller.js";

const router = express.Router();

// Read access for authenticated admins; ALL create/deactivate strictly locked to super-admin & finance-admin.
router.get("/vendor-delivery", adminAuth, listVendorDeliveryPromos);
router.post("/vendor-delivery", financeAdminOnly, createVendorDeliveryPromo);
router.get("/vendor-delivery/:promoId", adminAuth, getVendorDeliveryPromo);
router.patch("/vendor-delivery/:promoId/deactivate", financeAdminOnly, deactivateVendorDeliveryPromo);

export default router;
