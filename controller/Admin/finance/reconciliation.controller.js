import {
  getReconciliationOverview,
  listReconciliationRuns,
  getReconciliationRunDetail,
  listReconciliationTransactions,
  getReconciliationTransactionDetail,
  listReconciliationDiscrepancies,
  runReconciliationBatch,
  reconcileSingleReference,
  resolveDiscrepancy,
  runInternalFinancialIntegrityChecks,
} from "../../../services/reconciliation/paymentReconciliation.service.js";
import { usePostgresAdminFinanceReads } from "../../../services/postgres/compat.js";

const requirePostgres = (res) => {
  if (!usePostgresAdminFinanceReads()) {
    res.status(501).json({
      success: false,
      message: "Financial reconciliation audit endpoints require PostgreSQL finance storage to be enabled.",
    });
    return false;
  }
  return true;
};

export const getReconciliationOverviewAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const data = await getReconciliationOverview();
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to load reconciliation overview",
    });
  }
};

export const listReconciliationRunsAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const { page, limit, status, runType } = req.query || {};
    const data = await listReconciliationRuns({ page, limit, status, runType });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to load reconciliation history",
    });
  }
};

export const getReconciliationRunDetailAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const data = await getReconciliationRunDetail(req.params.runId);
    if (!data) {
      return res.status(404).json({ success: false, message: "Reconciliation run not found" });
    }
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to load reconciliation run details",
    });
  }
};

export const listReconciliationTransactionsAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const {
      page,
      limit,
      reconciliationStatus,
      paymentStatus,
      transactionType,
      paymentMethod,
      discrepancyType,
      from,
      to,
      search,
    } = req.query || {};
    const data = await listReconciliationTransactions({
      page,
      limit,
      reconciliationStatus,
      paymentStatus,
      transactionType,
      paymentMethod,
      discrepancyType,
      from,
      to,
      search,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to load transaction reconciliation records",
    });
  }
};

export const getReconciliationTransactionDetailAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const data = await getReconciliationTransactionDetail(req.params.idOrRef);
    if (!data) {
      return res.status(404).json({ success: false, message: "Transaction reconciliation record not found" });
    }
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to load transaction details",
    });
  }
};

export const listReconciliationDiscrepanciesAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const { page, limit, status, severity, discrepancyType, entityType, from, to, search } = req.query || {};
    const data = await listReconciliationDiscrepancies({
      page,
      limit,
      status,
      severity,
      discrepancyType,
      entityType,
      from,
      to,
      search,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to load discrepancies",
    });
  }
};

export const triggerManualReconciliationAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const {
      from = null,
      to = null,
      references = [],
      includeIntegrityChecks = true,
      includeExternalScan = true,
      allowAutoResolve = true,
      limit = 50,
    } = req.body || {};

    if (Array.isArray(references) && references.length > 50) {
      return res.status(400).json({
        success: false,
        message: "At most 50 references can be reconciled in a single manual request.",
      });
    }

    const run = await runReconciliationBatch({
      runType: Array.isArray(references) && references.length > 0 ? "manual_selected" : "manual_batch",
      triggerSource: "admin",
      admin: req.admin,
      from,
      to,
      references,
      includeIntegrityChecks: Boolean(includeIntegrityChecks),
      includeExternalScan: Boolean(includeExternalScan),
      allowAutoResolve: Boolean(allowAutoResolve),
      limit: Math.min(Math.max(Number(limit) || 50, 1), 100),
    });

    return res.status(200).json({
      success: true,
      message: `Reconciliation run ${run.runCode} completed (${run.reconciledCount} reconciled, ${run.discrepanciesDetectedCount} discrepancies).`,
      data: run,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to execute reconciliation run",
    });
  }
};

export const reconcileSingleTransactionAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const { reference } = req.params;
    const allowAutoResolve = req.body?.allowAutoResolve !== false;
    if (!reference) {
      return res.status(400).json({ success: false, message: "Payment reference is required" });
    }

    const result = await reconcileSingleReference(reference, {
      allowAutoResolve,
      admin: req.admin,
    });

    return res.status(200).json({
      success: true,
      message: result.autoResolved
        ? "Payment verified against Paystack and reconciled automatically."
        : `Reconciliation finished with status '${result.outcome}'.`,
      data: result,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to reconcile payment reference",
    });
  }
};

export const resolveDiscrepancyAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const { id } = req.params;
    const { resolutionMethod, resolutionReason, confirmed } = req.body || {};

    if (confirmed !== true) {
      return res.status(400).json({
        success: false,
        message: "Explicit confirmation (confirmed: true) is required to resolve a financial discrepancy.",
      });
    }

    const data = await resolveDiscrepancy({
      discrepancyId: id,
      resolutionMethod,
      resolutionReason,
      admin: req.admin,
    });

    return res.status(200).json({
      success: true,
      message: "Discrepancy resolution recorded with audit trail.",
      data,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to resolve discrepancy",
    });
  }
};

export const runIntegrityChecksAdmin = async (req, res) => {
  try {
    if (!requirePostgres(res)) return;
    const run = await runReconciliationBatch({
      runType: "integrity_audit",
      triggerSource: "admin",
      admin: req.admin,
      references: [],
      includeIntegrityChecks: true,
      includeExternalScan: false,
      allowAutoResolve: false,
      limit: 1,
    });
    const standalone = await runInternalFinancialIntegrityChecks({ runId: run.id, limit: 500 });
    return res.status(200).json({
      success: true,
      message: `Financial integrity audit finished (${standalone.discrepancies.length} findings).`,
      data: {
        run,
        integrity: {
          walletsChecked: standalone.walletsChecked,
          walletMismatches: standalone.walletMismatches,
          ordersChecked: standalone.ordersChecked,
          orderPaymentMismatches: standalone.orderPaymentMismatches,
          partialPaymentMismatches: standalone.partialPaymentMismatches,
          refundsChecked: standalone.refundsChecked,
          refundMismatches: standalone.refundMismatches,
          vendorOrdersChecked: standalone.vendorOrdersChecked,
          settlementMismatches: standalone.settlementMismatches,
        },
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to execute financial integrity checks",
    });
  }
};
