import express from "express";
import {
  activateDiscount,
  createDiscount,
  deactivateDiscount,
  deleteDiscount,
  getDiscounts,
  updateDiscount,
} from "../../controller/discount/discount.controller.js";
import { adminAuth, financeAdminOnly } from "../../middleware/adminAuth.js";

const router = express.Router();

// Read access for authenticated admins; ALL create/edit/delete strictly locked to super-admin & finance-admin.
router.get("/", adminAuth, getDiscounts);
router.post("/", financeAdminOnly, createDiscount);
router.patch("/:id", financeAdminOnly, updateDiscount);
router.patch("/:id/activate", financeAdminOnly, activateDiscount);
router.patch("/:id/deactivate", financeAdminOnly, deactivateDiscount);
router.delete("/:id", financeAdminOnly, deleteDiscount);

export default router;
