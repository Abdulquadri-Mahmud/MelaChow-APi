import express from "express";
import {
    getRevenueSummary,
    getRevenueChart,
    getTransactionLedger,
    getVendorBreakdown,
    getUnreleasedEscrowList,
    getRefundsList,
    updateRefundReimbursement,
    getPaymentRecoveryList,
    reconcilePaymentReference,
    getDailyFinancialSnapshot,
    getReconciliationSnapshot,
    getOrderProfitBreakdown,
    getDailyFinanceReport,
    exportDailyFinanceReport,
} from "../../controller/Admin/finance/platformFinance.controller.js";
import {
    setVendorOverride,
    setRiderOverride,
    confirmRiderNotice,
    clearVendorOverride,
    clearRiderOverride,
} from "../../controller/Admin/finance/payoutFeeOverride.controller.js";
import { financeAdminOnly } from "../../middleware/adminAuth.js";
import {
    getPaystackBalanceLedgerAdmin,
    getPaystackDispute,
    getPaystackDisputes,
    getPaystackOperationsOverview,
    getPaystackRefund,
    getPaystackRefunds,
    getPaystackSettlementTransactions,
    getPaystackSettlements,
    getPaystackTransfer,
    getPaystackTransfers,
    reconcileAdminWithdrawal,
} from "../../controller/Admin/finance/paystackOperations.controller.js";
import {
    exportPaystackTransactionsAdmin,
    getPaystackTransactionAdmin,
    getPaystackTransactionTimelineAdmin,
    getPaystackTransactionTotalsAdmin,
    getPaystackTransactionsAdmin,
} from "../../controller/Admin/finance/paystackTransactions.controller.js";
import {
    getReconciliationOverviewAdmin,
    listReconciliationRunsAdmin,
    getReconciliationRunDetailAdmin,
    listReconciliationTransactionsAdmin,
    getReconciliationTransactionDetailAdmin,
    listReconciliationDiscrepanciesAdmin,
    triggerManualReconciliationAdmin,
    reconcileSingleTransactionAdmin,
    resolveDiscrepancyAdmin,
    runIntegrityChecksAdmin,
} from "../../controller/Admin/finance/reconciliation.controller.js";
import treasuryRoutes from "./treasury.routes.js";

const router = express.Router();

router.use("/treasury", treasuryRoutes);

router.get("/summary", financeAdminOnly, getRevenueSummary);
router.get("/chart", financeAdminOnly, getRevenueChart);
router.get("/transactions", financeAdminOnly, getTransactionLedger);
router.get("/vendor-breakdown", financeAdminOnly, getVendorBreakdown);
router.get("/escrow", financeAdminOnly, getUnreleasedEscrowList);
router.get("/refunds", financeAdminOnly, getRefundsList);
router.patch("/refunds/:refundId/reimbursement", financeAdminOnly, updateRefundReimbursement);
router.get("/payment-recovery", financeAdminOnly, getPaymentRecoveryList);
router.post("/payment-recovery/:reference/reconcile", financeAdminOnly, reconcilePaymentReference);
router.get("/daily-snapshot", financeAdminOnly, getDailyFinancialSnapshot);
router.get("/reconciliation", financeAdminOnly, getReconciliationSnapshot);
router.get("/reconciliation/overview", financeAdminOnly, getReconciliationOverviewAdmin);
router.get("/reconciliation/runs", financeAdminOnly, listReconciliationRunsAdmin);
router.get("/reconciliation/runs/:runId", financeAdminOnly, getReconciliationRunDetailAdmin);
router.get("/reconciliation/transactions", financeAdminOnly, listReconciliationTransactionsAdmin);
router.get("/reconciliation/transactions/:idOrRef", financeAdminOnly, getReconciliationTransactionDetailAdmin);
router.post("/reconciliation/transactions/:reference/reconcile", financeAdminOnly, reconcileSingleTransactionAdmin);
router.get("/reconciliation/discrepancies", financeAdminOnly, listReconciliationDiscrepanciesAdmin);
router.post("/reconciliation/discrepancies/:id/resolve", financeAdminOnly, resolveDiscrepancyAdmin);
router.post("/reconciliation/trigger", financeAdminOnly, triggerManualReconciliationAdmin);
router.post("/reconciliation/integrity-checks", financeAdminOnly, runIntegrityChecksAdmin);
router.get("/order-profit-breakdown", financeAdminOnly, getOrderProfitBreakdown);
router.get("/daily-report", financeAdminOnly, getDailyFinanceReport);
router.get("/daily-report/export", financeAdminOnly, exportDailyFinanceReport);

// Payout fee overrides — vendor changes activate immediately; rider changes
// that reduce take-home require manual notice confirmation first (see
// controller/Admin/finance/payoutFeeOverride.controller.js for the rationale).
router.patch("/vendors/:vendorId/payout-fee-override", financeAdminOnly, setVendorOverride);
router.delete("/vendors/:vendorId/payout-fee-override", financeAdminOnly, clearVendorOverride);
router.patch("/riders/:riderId/payout-fee-override", financeAdminOnly, setRiderOverride);
router.delete("/riders/:riderId/payout-fee-override", financeAdminOnly, clearRiderOverride);
router.patch("/riders/:riderId/payout-fee-override/confirm-notice", financeAdminOnly, confirmRiderNotice);
router.get("/paystack/overview", financeAdminOnly, getPaystackOperationsOverview);
router.get("/paystack/transfers", financeAdminOnly, getPaystackTransfers);
router.get("/paystack/transfers/:idOrCode", financeAdminOnly, getPaystackTransfer);
router.post("/paystack/withdrawals/:id/reconcile", financeAdminOnly, reconcileAdminWithdrawal);
router.get("/paystack/balance-ledger", financeAdminOnly, getPaystackBalanceLedgerAdmin);
router.get("/paystack/settlements", financeAdminOnly, getPaystackSettlements);
router.get("/paystack/settlements/:id/transactions", financeAdminOnly, getPaystackSettlementTransactions);
router.get("/paystack/disputes", financeAdminOnly, getPaystackDisputes);
router.get("/paystack/disputes/:id", financeAdminOnly, getPaystackDispute);
router.get("/paystack/refunds", financeAdminOnly, getPaystackRefunds);
router.get("/paystack/refunds/:id", financeAdminOnly, getPaystackRefund);

// Paystack Transactions Oversight Routes (financeAdminOnly)
// Specific sub-paths registered before generic :id route to avoid route matching conflicts
router.get("/paystack/transactions/totals", financeAdminOnly, getPaystackTransactionTotalsAdmin);
router.get("/paystack/transactions/export", financeAdminOnly, exportPaystackTransactionsAdmin);
router.get("/paystack/transactions/timeline/:idOrRef", financeAdminOnly, getPaystackTransactionTimelineAdmin);
router.get("/paystack/transactions/:id", financeAdminOnly, getPaystackTransactionAdmin);
router.get("/paystack/transactions", financeAdminOnly, getPaystackTransactionsAdmin);

export default router;
