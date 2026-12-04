import jwt from "jsonwebtoken";
import Admin from "../model/Admin/admin.model.js";
import { isTokenBlocked } from "./tokenBlocklist.js";
import { usePostgresAdminWrites } from "../services/postgres/compat.js";
import { adminAccountRepository } from "../services/postgres/adminAccount.repository.js";

const authenticateWithRoles = async (req, res, next, allowedRoles, label) => {
  try {
    const token = req.cookies?.adminToken || req.headers.authorization?.split(" ")[1];
    if (!token) return res.status(401).json({ success: false, message: `Unauthorized (${label}). Token missing or invalid.` });
    if (await isTokenBlocked(token)) return res.status(401).json({ success: false, message: "Session has been revoked. Please log in again." });

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.type !== "access") return res.status(401).json({ success: false, message: "Access token required" });
    if (!allowedRoles.includes(decoded.role)) return res.status(403).json({ success: false, message: `Access denied. ${label} role required.` });

    const postgresAdmin = usePostgresAdminWrites()
      ? await adminAccountRepository.getWithDatabaseId(decoded.id)
      : null;
    const admin = usePostgresAdminWrites() ? postgresAdmin?.admin : await Admin.findById(decoded.id);
    if (!admin) return res.status(401).json({ success: false, message: "Invalid token" });
    if (!admin.isActive) return res.status(403).json({ success: false, message: "Admin account is inactive." });

    req.admin = admin;
    req.postgresAdminId = postgresAdmin?.databaseId || null;
    return next();
  } catch (err) {
    return res.status(401).json({ success: false, message: "Authentication failed", error: err.message });
  }
};

// Agent credentials are intentionally excluded from adminAuth, which protects
// all existing administrative routes. Agents receive access only through
// routes that explicitly compose agentAuth and Go permission checks.
export const adminAuth = (req, res, next) =>
  authenticateWithRoles(req, res, next, ["admin", "super-admin", "finance-admin"], "Admin");

export const agentAuth = (req, res, next) =>
  authenticateWithRoles(req, res, next, ["agent"], "Agent");

export const agentOrOperationsAuth = (req, res, next) =>
  authenticateWithRoles(req, res, next, ["agent", "admin", "super-admin"], "Agent or Operations");

export const superAdminOnly = async (req, res, next) => {
  await adminAuth(req, res, async () => {
    if (req.admin.role !== "super-admin") return res.status(403).json({ success: false, message: "Access denied. Super-Admin role required." });
    return next();
  });
};

export const financeAdminOnly = async (req, res, next) => {
  await adminAuth(req, res, async () => {
    if (!["super-admin", "finance-admin"].includes(req.admin.role)) return res.status(403).json({ success: false, message: "Access denied. Finance-Admin or Super-Admin role required." });
    return next();
  });
};

export const standardAdminOnly = async (req, res, next) => {
  await adminAuth(req, res, async () => {
    if (!["super-admin", "admin"].includes(req.admin.role)) return res.status(403).json({ success: false, message: "Access denied. Standard Admin or Super-Admin role required." });
    return next();
  });
};
