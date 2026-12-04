import express from "express";
import multer from "multer";
import { financeAdminOnly } from "../../middleware/adminAuth.js";
import {
  calculateMonthlyInvestorPayout,
  createBudgetBucket,
  createBudgetLineItem,
  createCapitalExpense,
  createFundingPool,
  createInvestorTranche,
  createMonthlyBill,
  exportMonthlyInvestorReport,
  getTreasuryOverview,
  listCapitalExpenses,
  listFinanceAuditLogs,
  listMonthlyBills,
  recordInvestorPayoutPayment,
  seedProposalDefaultBuckets,
  updateBudgetBucket,
  updateBudgetLineItem,
  updateCapitalExpense,
  updateFundingPool,
  updateInvestorTranche,
  updateMonthlyBill,
  uploadTreasuryReceipt,
} from "../../controller/Admin/finance/treasury.controller.js";

const router = express.Router();

const receiptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp", "image/heic", "application/pdf"];
    if (allowed.includes(file.mimetype)) return cb(null, true);
    return cb(new Error("Only JPEG, PNG, WebP, HEIC images or PDF receipts are allowed"));
  },
});

/**
 * STRICT IMMUTABILITY & ROLE POLICY:
 * - Every route below requires `financeAdminOnly` (super-admin or finance-admin).
 * - ZERO `DELETE` routes exist anywhere in this router. All accounting records are
 *   create & edit only, with mandatory FinanceAuditLog snapshots.
 */

// Treasury Dashboard & 1-Click Investor Report Export
router.get("/overview", financeAdminOnly, getTreasuryOverview);
router.get("/investor-report/export", financeAdminOnly, exportMonthlyInvestorReport);
router.get("/audit-logs", financeAdminOnly, listFinanceAuditLogs);

// Cloudinary Receipt Upload
router.post("/receipts/upload", financeAdminOnly, receiptUpload.single("receipt"), uploadTreasuryReceipt);

// Investor Funding Pools & Tranches (Create & Edit ONLY)
router.post("/pools", financeAdminOnly, createFundingPool);
router.patch("/pools/:poolId", financeAdminOnly, updateFundingPool);
router.post("/pools/:poolId/tranches", financeAdminOnly, createInvestorTranche);
router.patch("/tranches/:trancheId", financeAdminOnly, updateInvestorTranche);

// Budget Buckets & Granular Line-Item Breakdowns (Create & Edit ONLY)
router.post("/pools/:poolId/buckets/seed-proposal", financeAdminOnly, seedProposalDefaultBuckets);
router.post("/pools/:poolId/buckets", financeAdminOnly, createBudgetBucket);
router.patch("/buckets/:bucketId", financeAdminOnly, updateBudgetBucket);
router.post("/buckets/:bucketId/line-items", financeAdminOnly, createBudgetLineItem);
router.patch("/line-items/:lineItemId", financeAdminOnly, updateBudgetLineItem);

// Physical Asset & Spend Inventory (Create & Edit ONLY)
router.get("/expenses", financeAdminOnly, listCapitalExpenses);
router.post("/expenses", financeAdminOnly, createCapitalExpense);
router.patch("/expenses/:expenseId", financeAdminOnly, updateCapitalExpense);

// Monthly Recurring Operating Bills Ledger (Create & Edit ONLY)
router.get("/monthly-bills", financeAdminOnly, listMonthlyBills);
router.post("/monthly-bills", financeAdminOnly, createMonthlyBill);
router.patch("/monthly-bills/:billId", financeAdminOnly, updateMonthlyBill);

// Automated Monthly Net Profit & 25% Investor Payout Tracker (Create & Edit ONLY)
router.post("/pools/:poolId/payouts/calculate", financeAdminOnly, calculateMonthlyInvestorPayout);
router.patch("/payouts/:payoutId/pay", financeAdminOnly, recordInvestorPayoutPayment);

export default router;
