import express from "express";
import auth from "../../middleware/auth.middleware.js";
import * as shopping from "../../controller/go/shopping.controller.js";
import * as parcel from "../../controller/go/parcel.controller.js";

const router = express.Router();

router.get("/shop/categories", shopping.getCategories);
router.get("/shop/markets", shopping.getMarkets);
router.get("/shop/products", shopping.getProducts);
router.post("/shop/quote", auth, shopping.quoteOrder);
router.post("/shop/orders", auth, shopping.createOrder);
router.get("/shop/orders", auth, shopping.listOrders);
router.get("/shop/orders/:orderId", auth, shopping.getOrder);
router.post("/shop/orders/:orderId/payment", auth, shopping.initializePayment);
router.post("/shop/orders/:orderId/verify-payment", auth, shopping.verifyOrderPayment);
router.post("/shop/orders/:orderId/delivery-code", auth, shopping.issueDeliveryCode);
router.post("/shop/orders/:orderId/cancel", auth, shopping.cancelOrder);
router.post("/shop/payments/:reference/verify", auth, shopping.verifyPayment);
router.post("/payments/:reference/verify", auth, shopping.verifyUnifiedPayment);
router.post("/shop/approvals/:approvalId/respond", auth, shopping.respondToApproval);

router.get("/send/policy", parcel.getPolicy);
router.post("/send/quote", parcel.getQuote);
router.post("/send/orders", auth, parcel.createOrder);
router.get("/send/orders", auth, parcel.listOrders);
router.get("/send/orders/:orderId", auth, parcel.getOrder);
router.post("/send/orders/:orderId/payment", auth, parcel.initializePayment);
router.post("/send/orders/:orderId/verify-payment", auth, parcel.verifyOrderPayment);
router.post("/send/orders/:orderId/pickup-code", auth, parcel.issuePickupCode);
router.post("/send/orders/:orderId/delivery-code", auth, parcel.issueDeliveryCode);
router.post("/send/orders/:orderId/cancel", auth, parcel.cancelOrder);
router.post("/send/payments/:reference/verify", auth, parcel.verifyPayment);

export default router;
