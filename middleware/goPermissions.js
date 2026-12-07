const AGENT_PERMISSIONS = new Set([
  "shopping.orders.view",
  "shopping.orders.process",
  "shopping.items.update",
  "shopping.approvals.request",
  "shopping.receipts.upload",
  "shopping.pickup-code.view",
  "shopping.float.view",
  "shopping.reconciliation.view",
]);

const OPERATIONS_PERMISSIONS = new Set([
  ...AGENT_PERMISSIONS,
  "shopping.orders.assign",
  "shopping.orders.reassign",
  "shopping.receipts.view",
  "shopping.float.allocate",
  "shopping.reconciliation.manage",
  "shopping.delivery-issues.resolve",
  "shopping.branches.manage",
  "shopping.products.manage",
  "shopping.agents.manage",
]);

const FINANCE_PERMISSIONS = new Set([
  "shopping.orders.view",
  "shopping.receipts.view",
  "shopping.float.view",
  "shopping.reconciliation.view",
  "shopping.reconciliation.manage",
  "shopping.delivery-issues.resolve",
  "shopping.finance.manage",
]);

export const hasGoPermission = (role, permission) => {
  if (role === "super-admin") return true;
  if (role === "admin") return OPERATIONS_PERMISSIONS.has(permission);
  if (role === "finance-admin") return FINANCE_PERMISSIONS.has(permission);
  if (role === "agent") return AGENT_PERMISSIONS.has(permission);
  return false;
};

export const requireGoPermission = (permission) => (req, res, next) => {
  if (!req.admin || !hasGoPermission(req.admin.role, permission)) {
    return res.status(403).json({ success: false, message: "You do not have permission to perform this MelaChow Go action." });
  }
  return next();
};
