import {
  adminReconcileParcelPayment,
  createParcelOrder,
  getCustomerParcelOrder,
  getCustomerParcelOrders,
  getSendPolicy,
  initializeParcelPayment,
  quoteParcel,
  verifyParcelPayment,
} from "../../services/go/parcel.service.js";
import { toGoJson, resolveGoCallbackUrl } from "../../services/go/shopping.service.js";
import { getCustomerGoVerificationCode, getCustomerSendPickupCode } from "../../services/go/verification.service.js";
import { cancelCustomerGoOrder } from "../../services/go/cancellation.service.js";

const respondError = (res, error) => res.status(error.statusCode || 500).json({
  success: false,
  message: error.message || "MelaChow Go Send request failed.",
  ...(error.reasonCode ? { reasonCode: error.reasonCode } : {}),
  ...(error.operatingStatus ? { operatingStatus: error.operatingStatus } : {}),
});

export const getPolicy = async (_req, res) => {
  try { return res.json({ success: true, policy: await getSendPolicy() }); }
  catch (error) { return respondError(res, error); }
};

export const getQuote = async (req, res) => {
  try { return res.json({ success: true, ...toGoJson(await quoteParcel({ body: req.body || {} })) }); }
  catch (error) { return respondError(res, error); }
};

export const createOrder = async (req, res) => {
  try { return res.status(201).json({ success: true, order: toGoJson(await createParcelOrder({ tokenUserId: req.userId, body: req.body || {} })) }); }
  catch (error) { return respondError(res, error); }
};

export const initializePayment = async (req, res) => {
  try { return res.json({ success: true, payment: await initializeParcelPayment({ tokenUserId: req.userId, orderId: req.params.orderId, paymentMethod: req.body?.paymentMethod || "paystack", callbackUrl: resolveGoCallbackUrl(req) }) }); }
  catch (error) { return respondError(res, error); }
};

export const verifyPayment = async (req, res) => {
  try {
    const order = await verifyParcelPayment({ tokenUserId: req.userId, reference: req.params.reference });
    if (!order) return res.status(404).json({ success: false, message: "Go payment reference was not found." });
    return res.json({ success: true, order: toGoJson(order) });
  } catch (error) { return respondError(res, error); }
};

export const verifyOrderPayment = async (req, res) => {
  try {
    await getCustomerParcelOrder(req.userId, req.params.orderId);
    const result = await adminReconcileParcelPayment(req.params.orderId);
    return res.json({ success: true, ...toGoJson(result) });
  } catch (error) { return respondError(res, error); }
};

export const listOrders = async (req, res) => {
  try { return res.json({ success: true, orders: toGoJson(await getCustomerParcelOrders(req.userId)) }); }
  catch (error) { return respondError(res, error); }
};

export const getOrder = async (req, res) => {
  try { return res.json({ success: true, order: toGoJson(await getCustomerParcelOrder(req.userId, req.params.orderId)) }); }
  catch (error) { return respondError(res, error); }
};

export const issueDeliveryCode = async (req, res) => {
  try { return res.json({ success: true, ...(await getCustomerGoVerificationCode(req.userId, req.params.orderId, "SEND")) }); }
  catch (error) { return respondError(res, error); }
};

export const issuePickupCode = async (req, res) => {
  try { return res.json({ success: true, ...(await getCustomerSendPickupCode(req.userId, req.params.orderId)) }); }
  catch (error) { return respondError(res, error); }
};

export const cancelOrder = async (req, res) => {
  try { return res.json({ success: true, ...(await cancelCustomerGoOrder(req.userId, "SEND", req.params.orderId)) }); }
  catch (error) { return respondError(res, error); }
};
