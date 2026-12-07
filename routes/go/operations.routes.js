import express from "express";
import multer from "multer";
import { agentOrOperationsAuth, adminAuth } from "../../middleware/adminAuth.js";
import { requireGoPermission } from "../../middleware/goPermissions.js";
import * as controller from "../../controller/go/operations.controller.js";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req, file, cb) => {
  if (["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) return cb(null, true);
  return cb(new Error("Receipt must be a JPEG, PNG, or WebP image."));
} });

const agent = express.Router();
agent.use(agentOrOperationsAuth);
agent.get("/me", controller.agentMe);
agent.get("/orders", requireGoPermission("shopping.orders.view"), controller.agentOrders);
agent.post("/orders/batch-claim", requireGoPermission("shopping.orders.process"), controller.batchClaimOrders);
agent.post("/orders/:orderId/accept", requireGoPermission("shopping.orders.process"), controller.acceptAssignment);
agent.post("/orders/:orderId/pickup-code", requireGoPermission("shopping.pickup-code.view"), controller.pickupCode);
agent.patch("/orders/:orderId/items/:itemId", requireGoPermission("shopping.items.update"), controller.updateItem);
agent.post("/orders/:orderId/receipts", requireGoPermission("shopping.receipts.upload"), upload.single("receipt"), controller.uploadReceipt);
agent.post("/orders/:orderId/complete", requireGoPermission("shopping.orders.process"), controller.completeOrder);

const operations = express.Router();
operations.use(adminAuth);
operations.get("/orders", requireGoPermission("shopping.orders.view"), controller.operationsOrders);
operations.get("/parcels", requireGoPermission("shopping.orders.view"), controller.operationsParcels);
operations.get("/delivery-issues", requireGoPermission("shopping.orders.view"), controller.deliveryIssues);
operations.post("/delivery-issues/:service/:orderId/resolve", requireGoPermission("shopping.delivery-issues.resolve"), controller.resolveDeliveryIssue);
operations.get("/orders/:orderId/receipts", requireGoPermission("shopping.receipts.view"), controller.orderReceipts);
operations.post("/orders/:orderId/assign", requireGoPermission("shopping.orders.assign"), controller.assignOrder);
operations.post("/orders/:orderId/float", requireGoPermission("shopping.float.allocate"), controller.allocateFloat);
operations.post("/orders/:orderId/verify-payment", requireGoPermission("shopping.orders.view"), controller.verifyOrderPayment);
operations.get("/branches", requireGoPermission("shopping.orders.view"), controller.branches);
operations.post("/branches", requireGoPermission("shopping.branches.manage"), controller.createBranch);
operations.patch("/branches/:branchId", requireGoPermission("shopping.branches.manage"), controller.updateBranch);
operations.get("/categories", requireGoPermission("shopping.products.manage"), controller.categories);
operations.post("/categories", requireGoPermission("shopping.products.manage"), controller.saveCategory);
operations.patch("/categories/:categoryId", requireGoPermission("shopping.products.manage"), controller.saveCategory);
operations.get("/products", requireGoPermission("shopping.products.manage"), controller.products);
operations.post("/products", requireGoPermission("shopping.products.manage"), controller.saveProduct);
operations.patch("/products/:productId", requireGoPermission("shopping.products.manage"), controller.saveProduct);
operations.put("/branches/:branchId/products/:productId", requireGoPermission("shopping.products.manage"), controller.saveBranchProduct);
operations.get("/agents", requireGoPermission("shopping.agents.manage"), controller.agents);
operations.put("/agents", requireGoPermission("shopping.agents.manage"), controller.saveAgent);
operations.get("/pricing", requireGoPermission("shopping.branches.manage"), controller.getPricingPolicies);
operations.put("/pricing/:service", requireGoPermission("shopping.branches.manage"), controller.savePricingPolicy);
operations.get("/demand-alerts", requireGoPermission("shopping.orders.view"), controller.demandAlerts);

const router = express.Router();
router.use("/agent", agent);
router.use("/operations", operations);
export default router;
