import ExcelJS from "exceljs";
import cloudinary from "../../../config/cloudinary.js";
import { treasuryRepository } from "../../../services/postgres/treasury.repository.js";
import logger from "../../../config/logger.js";

const actorFromReq = (req) => ({
  adminId: req.postgresAdminId || req.admin?._id || null,
  name: req.admin?.name || req.admin?.fullname || req.admin?.email || "Admin",
  email: req.admin?.email || "",
  role: req.admin?.role || "finance-admin",
});

// ── 1. OVERVIEW ──────────────────────────────────────────────────────────────
export const getTreasuryOverview = async (req, res) => {
  try {
    const { poolId, monthKey } = req.query;
    const data = await treasuryRepository.getTreasuryOverview({
      poolId: poolId || null,
      monthKey: monthKey || null,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to fetch treasury overview");
    return res.status(500).json({ success: false, message: error.message || "Failed to load treasury overview" });
  }
};

// ── 2. FUNDING POOLS & TRANCHES (NO DELETE) ──────────────────────────────────
export const createFundingPool = async (req, res) => {
  try {
    if (!req.body?.name?.trim()) {
      return res.status(400).json({ success: false, message: "Funding pool name is required" });
    }
    const pool = await treasuryRepository.createFundingPool(req.body, actorFromReq(req));
    return res.status(201).json({ success: true, message: "Funding pool created", data: pool });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to create funding pool");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const updateFundingPool = async (req, res) => {
  try {
    const pool = await treasuryRepository.updateFundingPool(req.params.poolId, req.body, actorFromReq(req));
    if (!pool) return res.status(404).json({ success: false, message: "Funding pool not found" });
    return res.status(200).json({ success: true, message: "Funding pool updated", data: pool });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to update funding pool");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const createInvestorTranche = async (req, res) => {
  try {
    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: "Tranche amount must be greater than 0" });
    }
    const tranche = await treasuryRepository.createTranche(req.params.poolId, req.body, actorFromReq(req));
    if (!tranche) return res.status(404).json({ success: false, message: "Funding pool not found" });
    return res.status(201).json({ success: true, message: "Investor tranche recorded", data: tranche });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to record investor tranche");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const updateInvestorTranche = async (req, res) => {
  try {
    if (req.body?.amount !== undefined && (!Number.isFinite(Number(req.body.amount)) || Number(req.body.amount) <= 0)) {
      return res.status(400).json({ success: false, message: "Tranche amount must be greater than 0" });
    }
    const tranche = await treasuryRepository.updateTranche(req.params.trancheId, req.body, actorFromReq(req));
    if (!tranche) return res.status(404).json({ success: false, message: "Investor tranche not found" });
    return res.status(200).json({ success: true, message: "Investor tranche updated", data: tranche });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to update investor tranche");
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── 3. BUDGET BUCKETS & GRANULAR LINE ITEMS (NO DELETE) ──────────────────────
export const seedProposalDefaultBuckets = async (req, res) => {
  try {
    const result = await treasuryRepository.seedProposalDefaultBuckets(req.params.poolId, actorFromReq(req));
    if (!result) return res.status(404).json({ success: false, message: "Funding pool not found" });
    return res.status(201).json({
      success: true,
      message: result.createdCount
        ? `Seeded ${result.createdCount} proposal budget buckets & line items`
        : "Proposal default buckets are already present on this pool",
      data: result,
    });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to seed proposal buckets");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const createBudgetBucket = async (req, res) => {
  try {
    if (!req.body?.name?.trim()) {
      return res.status(400).json({ success: false, message: "Bucket name is required" });
    }
    const bucket = await treasuryRepository.createBudgetBucket(req.params.poolId, req.body, actorFromReq(req));
    if (!bucket) return res.status(404).json({ success: false, message: "Funding pool not found" });
    return res.status(201).json({ success: true, message: "Budget bucket created", data: bucket });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to create budget bucket");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const updateBudgetBucket = async (req, res) => {
  try {
    const bucket = await treasuryRepository.updateBudgetBucket(req.params.bucketId, req.body, actorFromReq(req));
    if (!bucket) return res.status(404).json({ success: false, message: "Budget bucket not found" });
    return res.status(200).json({ success: true, message: "Budget bucket updated", data: bucket });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to update budget bucket");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const createBudgetLineItem = async (req, res) => {
  try {
    if (!req.body?.name?.trim()) {
      return res.status(400).json({ success: false, message: "Line item name is required" });
    }
    const item = await treasuryRepository.createBudgetLineItem(req.params.bucketId, req.body, actorFromReq(req));
    if (!item) return res.status(404).json({ success: false, message: "Budget bucket not found" });
    return res.status(201).json({ success: true, message: "Budget line item created", data: item });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to create budget line item");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const updateBudgetLineItem = async (req, res) => {
  try {
    const item = await treasuryRepository.updateBudgetLineItem(req.params.lineItemId, req.body, actorFromReq(req));
    if (!item) return res.status(404).json({ success: false, message: "Budget line item not found" });
    return res.status(200).json({ success: true, message: "Budget line item updated", data: item });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to update budget line item");
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── 4. SPEND & PHYSICAL ASSET INVENTORY (NO DELETE) ──────────────────────────
export const listCapitalExpenses = async (req, res) => {
  try {
    const data = await treasuryRepository.listExpenses(req.query);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to list capital expenses");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const createCapitalExpense = async (req, res) => {
  try {
    if (!req.body?.title?.trim()) {
      return res.status(400).json({ success: false, message: "Expense / asset title is required" });
    }
    const total = Number(req.body.totalAmount ?? Number(req.body.unitCost || 0) * Number(req.body.quantity || 1));
    if (!Number.isFinite(total) || total <= 0) {
      return res.status(400).json({ success: false, message: "Expense amount must be greater than 0" });
    }
    const expense = await treasuryRepository.createExpense(req.body, actorFromReq(req));
    return res.status(201).json({ success: true, message: "Spend / asset item recorded", data: expense });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to record capital expense");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const updateCapitalExpense = async (req, res) => {
  try {
    const expense = await treasuryRepository.updateExpense(req.params.expenseId, req.body, actorFromReq(req));
    if (!expense) return res.status(404).json({ success: false, message: "Expense record not found" });
    return res.status(200).json({ success: true, message: "Spend / asset record updated", data: expense });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to update capital expense");
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── 5. CLOUDINARY RECEIPT UPLOAD ─────────────────────────────────────────────
export const uploadTreasuryReceipt = async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ success: false, message: "Please attach a receipt image or PDF file" });
    }

    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: "melachow/finance/receipts",
          resource_type: "auto",
        },
        (error, uploaded) => {
          if (error) return reject(error);
          return resolve(uploaded);
        }
      );
      stream.end(req.file.buffer);
    });

    return res.status(200).json({
      success: true,
      message: "Receipt uploaded",
      data: {
        receiptUrl: result.secure_url,
        receiptPublicId: result.public_id,
        format: result.format,
        bytes: result.bytes,
      },
    });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to upload receipt to Cloudinary");
    return res.status(500).json({ success: false, message: error.message || "Receipt upload failed" });
  }
};

// ── 6. MONTHLY OPERATING BILLS (NO DELETE) ───────────────────────────────────
export const listMonthlyBills = async (req, res) => {
  try {
    const data = await treasuryRepository.listMonthlyBills(req.query.monthKey);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to list monthly bills");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const createMonthlyBill = async (req, res) => {
  try {
    if (!req.body?.label?.trim() && !req.body?.category) {
      return res.status(400).json({ success: false, message: "Bill label or category is required" });
    }
    const bill = await treasuryRepository.createMonthlyBill(req.body, actorFromReq(req));
    return res.status(201).json({ success: true, message: "Monthly operating bill recorded", data: bill });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to record monthly bill");
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const updateMonthlyBill = async (req, res) => {
  try {
    const bill = await treasuryRepository.updateMonthlyBill(req.params.billId, req.body, actorFromReq(req));
    if (!bill) return res.status(404).json({ success: false, message: "Monthly bill not found" });
    return res.status(200).json({ success: true, message: "Monthly operating bill updated", data: bill });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to update monthly bill");
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── 7. MONTHLY P&L & 25% INVESTOR PAYOUT TRACKER (NO DELETE) ─────────────────
export const calculateMonthlyInvestorPayout = async (req, res) => {
  try {
    const monthKey = req.body?.monthKey || new Date().toISOString().slice(0, 7);
    const payout = await treasuryRepository.calculateAndUpsertMonthlyPayout(
      { poolId: req.params.poolId, monthKey, notes: req.body?.notes || "" },
      actorFromReq(req)
    );
    if (!payout) return res.status(404).json({ success: false, message: "Funding pool not found" });
    return res.status(200).json({
      success: true,
      message: `Computed ${monthKey} P&L & investor payout (${payout.status})`,
      data: payout,
    });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to compute monthly investor payout");
    return res.status(400).json({ success: false, message: error.message });
  }
};

export const recordInvestorPayoutPayment = async (req, res) => {
  try {
    const payout = await treasuryRepository.recordInvestorPayoutPayment(
      req.params.payoutId,
      req.body,
      actorFromReq(req)
    );
    if (!payout) return res.status(404).json({ success: false, message: "Investor payout record not found" });
    return res.status(200).json({ success: true, message: "Investor payout recorded", data: payout });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to record investor payout payment");
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── 8. AUDIT LOGS ────────────────────────────────────────────────────────────
export const listFinanceAuditLogs = async (req, res) => {
  try {
    const logs = await treasuryRepository.listAuditLogs({
      entityType: req.query.entityType || "ALL",
      limit: req.query.limit || 100,
    });
    return res.status(200).json({ success: true, data: logs });
  } catch (error) {
    logger.error({ error: error.message }, "Failed to fetch finance audit logs");
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── 9. 1-CLICK MONTHLY INVESTOR REPORT (.XLSX) ───────────────────────────────
export const exportMonthlyInvestorReport = async (req, res) => {
  try {
    const monthKey = req.query.monthKey || new Date().toISOString().slice(0, 7);
    const poolId = req.query.poolId || null;

    const [overview, allExpenses, auditLogs] = await Promise.all([
      treasuryRepository.getTreasuryOverview({ poolId, monthKey }),
      treasuryRepository.listExpenses({}),
      treasuryRepository.listAuditLogs({ limit: 150 }),
    ]);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "MelaChow Finance Admin";
    workbook.created = new Date();

    const styleHeader = (sheet) => {
      const row = sheet.getRow(1);
      row.font = { bold: true, color: { argb: "FFFFFFFF" } };
      row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E293B" } };
      row.alignment = { vertical: "middle", horizontal: "left" };
      row.height = 24;
    };

    // Sheet 1: Executive Summary
    const summarySheet = workbook.addWorksheet("Executive Summary");
    summarySheet.columns = [
      { header: "Metric", key: "metric", width: 38 },
      { header: "Value (NGN / Info)", key: "value", width: 28 },
      { header: "Notes", key: "notes", width: 48 },
    ];
    styleHeader(summarySheet);

    const pool = overview.selectedPool;
    const poolSum = pool?.summary;
    const rec = overview.reconciliation;
    const spend = overview.spendByFundingSource;
    const billsSum = overview.monthlyBills.summary;

    const summaryRows = [
      { metric: "Report Period", value: monthKey, notes: `Generated ${new Date().toISOString()}` },
      { metric: "Funding Pool", value: pool?.name || "None Created", notes: pool?.investorName || "" },
      { metric: "Target Raise", value: poolSum?.targetAmount || 0, notes: "Proposal target amount" },
      { metric: "Total Collected from Investor", value: poolSum?.collectedAmount || 0, notes: `${poolSum?.collectionProgressPct || 0}% of target` },
      { metric: "Total Spent from Investor Pool", value: poolSum?.totalSpentFromPool || 0, notes: `Capital: ₦${(poolSum?.capitalSpentAmount || 0).toLocaleString()} | Runway Bills: ₦${(poolSum?.runwayBillsSpentAmount || 0).toLocaleString()}` },
      { metric: "Investor Pool Cash Remaining", value: poolSum?.remainingPoolCash || 0, notes: "Unspent ring-fenced funding cash" },
      { metric: "Founder Out-of-Pocket Spend (Tracked)", value: spend.founderOutOfPocket, notes: "Pre-funding / founder-covered spend separated from investor pool" },
      { metric: "Operating Revenue Spend", value: spend.operatingRevenue, notes: "Expenses/bills paid from MelaChow order revenue" },
      { metric: `Investor Return Cap (${poolSum?.returnCapMultiplier || 1.5}x)`, value: poolSum?.returnCapTotal || 0, notes: `${pool?.profitSharePct || 25}% monthly Net Profit after ${pool?.gracePeriodMonths || 3}-month grace period` },
      { metric: "Cumulative Investor Repaid", value: poolSum?.cumulativeRepaid || 0, notes: `${poolSum?.repaymentProgressPct || 0}% of cap repaid` },
      { metric: "Remaining to Return Cap", value: poolSum?.remainingToCap || 0, notes: poolSum?.isCapReached ? "CAP REACHED" : "Active repayment balance" },
      { metric: `${monthKey} Operating Bills Actual`, value: billsSum.actualTotal, notes: `Monthly cap: ₦${billsSum.monthlyBudgetCap.toLocaleString()}` },
      { metric: "Company Own Cash (Pool + Operating)", value: rec.companyCash.totalCompanyOwnCash, notes: "MelaChow spendable cash" },
      { metric: "Third-Party Liabilities (Vendors + Riders + Escrow)", value: rec.thirdPartyLiabilities.totalLiabilities, notes: "NOT company cash — owed to vendors & riders" },
    ];
    summarySheet.addRows(summaryRows);

    // Sheet 2: Budget Buckets & Granular Line Items
    const budgetSheet = workbook.addWorksheet("Budget & Line Items");
    budgetSheet.columns = [
      { header: "Bucket", key: "bucket", width: 28 },
      { header: "Line Item", key: "lineItem", width: 36 },
      { header: "Qty", key: "qty", width: 8 },
      { header: "Unit Cost (₦)", key: "unitCost", width: 16 },
      { header: "Allocated (₦)", key: "allocated", width: 16 },
      { header: "Spent (₦)", key: "spent", width: 16 },
      { header: "Remaining (₦)", key: "remaining", width: 16 },
      { header: "Status", key: "status", width: 14 },
    ];
    styleHeader(budgetSheet);
    for (const bucket of pool?.buckets || []) {
      budgetSheet.addRow({
        bucket: bucket.name,
        lineItem: "[BUCKET TOTAL]",
        qty: "",
        unitCost: "",
        allocated: bucket.allocatedAmount,
        spent: bucket.spentAmount,
        remaining: bucket.remainingAmount,
        status: bucket.overBudget ? "OVER BUDGET" : bucket.status,
      });
      for (const li of bucket.lineItems || []) {
        budgetSheet.addRow({
          bucket: bucket.name,
          lineItem: li.name,
          qty: li.quantity,
          unitCost: li.unitCost,
          allocated: li.allocatedAmount,
          spent: li.spentAmount,
          remaining: li.remainingAmount,
          status: li.overBudget ? "OVER BUDGET" : li.status,
        });
      }
    }

    // Sheet 3: Spend & Physical Asset Inventory
    const expenseSheet = workbook.addWorksheet("Spend & Asset Inventory");
    expenseSheet.columns = [
      { header: "Date", key: "date", width: 14 },
      { header: "Funding Source", key: "source", width: 22 },
      { header: "Category", key: "category", width: 16 },
      { header: "Bucket / Line Item", key: "allocation", width: 30 },
      { header: "Title", key: "title", width: 32 },
      { header: "Payee / Vendor", key: "payee", width: 22 },
      { header: "Qty", key: "qty", width: 8 },
      { header: "Total (₦)", key: "total", width: 16 },
      { header: "Asset Tag", key: "assetTag", width: 14 },
      { header: "Asset Status", key: "assetStatus", width: 14 },
      { header: "Assigned To", key: "assignedTo", width: 18 },
      { header: "Receipt URL", key: "receiptUrl", width: 42 },
    ];
    styleHeader(expenseSheet);
    for (const e of allExpenses.items) {
      expenseSheet.addRow({
        date: new Date(e.spentAt).toISOString().slice(0, 10),
        source: e.fundingSource,
        category: e.category,
        allocation: [e.bucketName, e.lineItemName].filter(Boolean).join(" -> ") || "Unassigned",
        title: e.title,
        payee: e.vendorPayee,
        qty: e.quantity,
        total: e.totalAmount,
        assetTag: e.assetTag,
        assetStatus: e.assetStatus,
        assignedTo: e.assignedTo,
        receiptUrl: e.receiptUrl || "",
      });
    }

    // Sheet 4: Monthly Operating Bills
    const billsSheet = workbook.addWorksheet("Monthly Bills");
    billsSheet.columns = [
      { header: "Month", key: "month", width: 12 },
      { header: "Category", key: "category", width: 18 },
      { header: "Label", key: "label", width: 30 },
      { header: "Cap (₦)", key: "cap", width: 15 },
      { header: "Actual (₦)", key: "actual", width: 15 },
      { header: "Funding Source", key: "source", width: 22 },
      { header: "Status", key: "status", width: 12 },
      { header: "Receipt URL", key: "receiptUrl", width: 40 },
    ];
    styleHeader(billsSheet);
    for (const b of overview.monthlyBills.items) {
      billsSheet.addRow({
        month: b.monthKey,
        category: b.category,
        label: b.label,
        cap: b.budgetedCap,
        actual: b.actualAmount,
        source: b.fundingSource,
        status: b.paymentStatus,
        receiptUrl: b.receiptUrl || "",
      });
    }

    // Sheet 5: Investor Payout Schedule
    const payoutSheet = workbook.addWorksheet("Investor Payouts");
    payoutSheet.columns = [
      { header: "Month", key: "month", width: 12 },
      { header: "Operating Month #", key: "monthNum", width: 18 },
      { header: "Net Order Revenue (₦)", key: "netRev", width: 22 },
      { header: "Operating Bills (₦)", key: "bills", width: 20 },
      { header: "Monthly Net Profit (₦)", key: "netProfit", width: 22 },
      { header: "Share %", key: "sharePct", width: 10 },
      { header: "Calculated Payout (₦)", key: "calcPayout", width: 22 },
      { header: "Actual Paid (₦)", key: "paid", width: 18 },
      { header: "Status", key: "status", width: 18 },
      { header: "Reference", key: "ref", width: 24 },
    ];
    styleHeader(payoutSheet);
    for (const p of pool?.payouts || []) {
      payoutSheet.addRow({
        month: p.monthKey,
        monthNum: p.operatingMonthNumber,
        netRev: p.netOrderRevenue,
        bills: p.operatingBillsTotal,
        netProfit: p.monthlyNetProfit,
        sharePct: p.profitSharePct,
        calcPayout: p.calculatedPayout,
        paid: p.actualPaidAmount,
        status: p.status,
        ref: p.paymentReference || "",
      });
    }

    // Sheet 6: Immutable Audit Log
    const auditSheet = workbook.addWorksheet("Finance Audit Log");
    auditSheet.columns = [
      { header: "Timestamp", key: "at", width: 24 },
      { header: "Action", key: "action", width: 10 },
      { header: "Entity", key: "entity", width: 20 },
      { header: "Actor", key: "actor", width: 24 },
      { header: "Role", key: "role", width: 16 },
      { header: "Reason", key: "reason", width: 42 },
    ];
    styleHeader(auditSheet);
    for (const log of auditLogs) {
      auditSheet.addRow({
        at: new Date(log.createdAt).toISOString(),
        action: log.action,
        entity: log.entityType,
        actor: log.actorName,
        role: log.actorRole,
        reason: log.reason,
      });
    }

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="MelaChow-Investor-Report-${monthKey}.xlsx"`
    );
    await workbook.xlsx.write(res);
    return res.end();
  } catch (error) {
    logger.error({ error: error.message }, "Failed to export monthly investor report");
    return res.status(500).json({ success: false, message: "Failed to export investor report" });
  }
};
