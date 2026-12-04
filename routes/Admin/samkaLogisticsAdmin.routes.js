import express from "express";
import multer from "multer";
import { adminAuth, financeAdminOnly } from "../../middleware/adminAuth.js";
import * as controller from "../../controller/Admin/samkaLogisticsAdmin.controller.js";

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
]);

const fleetDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME_TYPES.has(file.mimetype)) return cb(null, true);
    return cb(new Error("Only JPEG, PNG, WebP, or PDF files are allowed."));
  },
});

const router = express.Router();
router.use(adminAuth);
router.get("/banks", controller.getBanks);
router.post("/bank-account/resolve", controller.resolveBankAccount);
router.post("/riders/verify-email", controller.verifyRiderEmail);
router.post("/riders/resend-verification", controller.resendRiderVerification);
router.post(
  "/upload-document",
  (req, res, next) => {
    fleetDocUpload.single("file")(req, res, (err) => {
      if (err) {
        return res.status(400).json({
          success: false,
          message: err.message || "Invalid file upload.",
        });
      }
      return next();
    });
  },
  controller.uploadFleetDocument
);
router.get("/riders", controller.listRiders);
router.post("/riders", controller.createRider);
router.get("/fleet-revenue", financeAdminOnly, controller.getFleetRevenue);
router.post("/backfill-settlements", financeAdminOnly, controller.backfillSettlements);
router.post("/businesses/sync", controller.syncBusinesses);
router.get("/riders/:riderId", controller.getRider);
router.get("/riders/:riderId/deliveries", controller.getRiderDeliveries);
router.get("/riders/:riderId/wallet", controller.getRiderWallet);
router.get("/riders/:riderId/ledger", controller.getRiderLedger);
router.get("/riders/:riderId/withdrawals", controller.getRiderWithdrawals);
router.post("/riders/:riderId/approve", controller.approveRider);
router.post("/riders/:riderId/reject", controller.rejectRider);
router.post("/riders/:riderId/suspend", controller.suspendRider);
router.get("/deliveries/:deliveryId", controller.getDelivery);
router.post("/deliveries/:deliveryId/cancel", controller.cancelDelivery);
router.post("/deliveries/:deliveryId/reassign", controller.reassignDelivery);
export default router;
