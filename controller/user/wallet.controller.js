import mongoose from "mongoose";
import Wallet from "../../model/wallet/wallet.mode.js";
import PaymentAttempt from "../../model/order/PaymentAttempt.js";
import axios from "axios";
import crypto from "crypto";
import { generateWalletFundingInvoice } from "../../services/invoice.service.js";
import { usePostgresWalletReads } from "../../services/postgres/compat.js";
import { walletRepository } from "../../services/postgres/wallet.repository.js";

// =======================
// GET USER WALLET
// =======================
export const getUserWallet = async (req, res) => {
    try {
        const userId = req.userId;

        if (usePostgresWalletReads()) {
            const response = await walletRepository.getUserWallet(userId);
            return res.status(200).json(response);
        }

        let wallet = await Wallet.findOne({ ownerId: userId, ownerModel: "User" });

        if (!wallet) {
            wallet = await Wallet.create({
                ownerId: userId,
                ownerModel: "User",
                balance: 0,
                transactions: []
            });
        }

        return res.status(200).json({
            success: true,
            wallet
        });

    } catch (error) {
        console.error("Get Wallet Error:", error);
        return res.status(500).json({ success: false, message: "Error fetching wallet" });
    }
};

// =======================
// INITIATE WALLET FUNDING
// =======================
export const initiateWalletFunding = async (req, res) => {
    try {
        const userId = req.userId;
        const { amount, email } = req.body;
        const numericAmount = Number(amount);

        if (!Number.isFinite(numericAmount) || numericAmount < 100 || numericAmount > 10000000) { // ₦100 – ₦10,000,000
            return res.status(400).json({ success: false, message: "Amount must be between ₦100 and ₦10,000,000" });
        }

        const amountKobo = Math.round(numericAmount * 100);
        const randomSuffix = crypto.randomBytes(3).toString("hex");
        const reference = `W_FUND_${userId}_${Date.now()}_${randomSuffix}`;
        const customerEmail = req.user?.email || email;
        if (!customerEmail) {
            return res.status(400).json({ success: false, message: "Authenticated customer email is required" });
        }

        // Initialize Paystack
        const response = await axios.post(
            "https://api.paystack.co/transaction/initialize",
            {
                email: customerEmail,
                amount: amountKobo, // Kobo
                reference,
                callback_url: process.env.FUND_WALLET_CALL_BACK_URL,
                metadata: {
                    userId: String(userId),
                    postgresUserId: req.postgresUserId ? String(req.postgresUserId) : undefined,
                    type: "wallet_funding",
                    expectedAmountKobo: amountKobo,
                    platform: "melachow",
                }
            },
            {
                headers: {
                    Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
                    "Content-Type": "application/json",
                },
                    timeout: 15000,
            }
        );

        const initData = response.data?.data || {};
        if (usePostgresWalletReads()) {
            await walletRepository.initializeWalletFundingAttempt({
                userId,
                reference,
                amountKobo,
                authorizationUrl: initData.authorization_url || "",
                accessCode: initData.access_code || "",
            });
        }

        return res.status(200).json({
            success: true,
            authorization_url: initData.authorization_url,
            reference,
            message: "Payment initialized"
        });

    } catch (error) {
        console.error("Fund Wallet Error:", error.response?.data || error.message);
        return res.status(500).json({ success: false, message: "Error initializing payment" });
    }
};

// =======================
// VERIFY WALLET FUNDING
// =======================
export const verifyWalletFunding = async (req, res) => {
    try {
        const { reference } = req.params;
        const userId = req.userId;

        if (!reference || !/^[A-Za-z0-9_-]{6,128}$/.test(String(reference))) {
            return res.status(400).json({ success: false, message: "Valid payment reference is required" });
        }

        // 1. Verify with Paystack
        const verifyResp = await axios.get(
            `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
            {
                headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
                timeout: 15000,
            }
        );

        const data = verifyResp.data?.data;
        const pendingStatuses = new Set(["ongoing", "pending", "processing", "queued"]);

        if (!data) {
            return res.status(503).json({ success: false, message: "Paystack could not confirm the payment status. Please retry." });
        }

        if (pendingStatuses.has(String(data.status || "").toLowerCase())) {
            return res.status(202).json({
                success: false,
                paymentPending: true,
                message: "Paystack is still processing this wallet funding transaction.",
                paystack: { status: data.status },
            });
        }

        if (data.status !== "success") {
            return res.status(400).json({ success: false, message: "Payment failed or invalid", paystack: { status: data.status } });
        }

        // 2. Enforce wallet-funding purpose, owner, currency, and reference match
        if (data.reference && String(data.reference) !== String(reference)) {
            return res.status(409).json({ success: false, message: "Payment reference mismatch" });
        }
        if (String(data.currency || "").toUpperCase() !== "NGN") {
            return res.status(409).json({ success: false, message: "Invalid payment currency" });
        }
        if (data.metadata?.type !== "wallet_funding") {
            return res.status(403).json({ success: false, message: "This payment reference is not a wallet funding transaction" });
        }
        const metaUserId = String(data.metadata?.userId || "");
        const callerIds = new Set([String(userId), req.postgresUserId ? String(req.postgresUserId) : null].filter(Boolean));
        if (!metaUserId || !callerIds.has(metaUserId)) {
            return res.status(403).json({ success: false, message: "This payment reference does not belong to your account" });
        }

        const amountKobo = Math.round(Number(data.amount || 0));
        if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
            return res.status(400).json({ success: false, message: "Invalid payment amount" });
        }
        const amountPaid = Number((amountKobo / 100).toFixed(2));

        // 3. PostgreSQL path (atomic + globally unique PaymentAttempt.reference + WalletTransaction.idempotencyKey)
        if (usePostgresWalletReads()) {
            const pgResult = await walletRepository.fundUserWalletFromPaystack({
                userId,
                reference,
                amountKobo,
                feesKobo: data.fees ?? null,
                verificationSource: "wallet_verify_endpoint",
                providerPayload: {
                    id: data.id ? String(data.id) : null,
                    reference: data.reference,
                    status: data.status,
                    amount: amountKobo,
                    fees: data.fees ?? null,
                    channel: data.channel || null,
                    currency: data.currency,
                    paid_at: data.paid_at,
                },
            });
            const creditedNaira = pgResult.creditedKobo ? Number((pgResult.creditedKobo / 100).toFixed(2)) : amountPaid;
            const invoice = await generateWalletFundingInvoice({ userId, amount: creditedNaira, reference }).catch(() => null);
            return res.status(200).json({
                success: true,
                message: pgResult.alreadyCredited ? "Wallet already credited" : "Wallet funded successfully",
                wallet: pgResult.wallet,
                invoice,
            });
        }

        // 4. MongoDB path: globally unique PaymentAttempt + atomic $inc inside transaction
        const description = `Wallet funding via ${reference}`;
        const session = await mongoose.startSession();
        let wallet;
        let alreadyCredited = false;
        try {
            await session.withTransaction(async () => {
                try {
                    await PaymentAttempt.create([{
                        reference,
                        provider: "paystack",
                        userId,
                        status: "success",
                        expectedAmount: amountPaid,
                        expectedAmountKobo: amountKobo,
                        paidAmount: amountPaid,
                        paidAmountKobo: amountKobo,
                        currency: "NGN",
                        providerStatus: "success",
                        recoveryState: "recovered",
                        events: [{ type: "wallet_funding_verified", message: description, metadata: { type: "wallet_funding" }, at: new Date() }],
                    }], { session });
                } catch (dupErr) {
                    if (dupErr?.code === 11000) {
                        alreadyCredited = true;
                        return;
                    }
                    throw dupErr;
                }

                wallet = await Wallet.findOneAndUpdate(
                    { ownerId: userId, ownerModel: "User" },
                    {
                        $inc: { balance: amountPaid },
                        $push: {
                            transactions: {
                                type: "credit",
                                amount: amountPaid,
                                transactionType: "top_up",
                                description,
                                date: new Date(),
                            },
                        },
                    },
                    { upsert: true, new: true, session }
                );
            });
        } finally {
            await session.endSession();
        }

        if (alreadyCredited) {
            const existingAttempt = await PaymentAttempt.findOne({ reference }).select("userId").lean();
            if (existingAttempt?.userId && String(existingAttempt.userId) !== String(userId)) {
                return res.status(409).json({ success: false, message: "This payment reference has already been used." });
            }
            wallet = await Wallet.findOne({ ownerId: userId, ownerModel: "User" });
        }

        const invoice = await generateWalletFundingInvoice({ userId, amount: amountPaid, reference }).catch(() => null);

        return res.status(200).json({
            success: true,
            message: alreadyCredited ? "Wallet already credited" : "Wallet funded successfully",
            wallet,
            invoice
        });

    } catch (error) {
        console.error("Verify Funding Error:", error.message);
        return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Verification failed" });
    }
};

// =======================
// ADMIN REFUND / CREDIT USER
// =======================
export const creditUserWallet = async (req, res) => {
    try {
        const { userId, amount, reason, idempotencyKey } = req.body;
        const creditAmount = Number(amount);

        if (!userId || !reason || !Number.isFinite(creditAmount) || creditAmount <= 0 || creditAmount > 10000000) {
            return res.status(400).json({ success: false, message: "userId, reason, and a valid positive amount (up to ₦10,000,000) are required" });
        }

        const effectiveIdempotencyKey = idempotencyKey || req.headers["idempotency-key"] || null;
        const adminId = req.admin?._id || req.admin?.id || req.adminId || null;

        if (usePostgresWalletReads()) {
            const { wallet, idempotent } = await walletRepository.creditUserWalletAdmin({
                userId,
                amountNaira: creditAmount,
                reason: String(reason).trim(),
                adminId,
                idempotencyKey: effectiveIdempotencyKey,
            });
            return res.status(200).json({
                success: true,
                idempotent,
                message: idempotent ? "User wallet credit already applied" : "User wallet credited successfully",
                wallet,
            });
        }

        const wallet = await Wallet.findOneAndUpdate(
            { ownerId: userId, ownerModel: "User" },
            {
                $inc: { balance: Number(creditAmount.toFixed(2)) },
                $push: {
                    transactions: {
                        type: "credit",
                        amount: Number(creditAmount.toFixed(2)),
                        transactionType: "manual_credit",
                        description: `Refund/Adjustment: ${reason}`,
                        date: new Date(),
                    },
                },
            },
            { upsert: true, new: true }
        );

        return res.status(200).json({
            success: true,
            message: "User wallet credited successfully",
            wallet
        });

    } catch (error) {
        console.error("Admin Refund Error:", error);
        return res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : "Error crediting wallet" });
    }
};

// ====================================================
// ADMIN DEBIT / REVERSE CUSTOMER WALLET (FINANCE ONLY)
// ====================================================
export const debitUserWallet = async (req, res) => {
    try {
        const userId = req.params.userId || req.body?.userId;
        const {
            amount,
            reason,
            mode = "external_bank_refund",
            orderCode = null,
            refundId = null,
            bankReference = "",
            reimbursementStatus = "reimbursed",
            creditAdminWallet = false,
            idempotencyKey = null,
        } = req.body || {};

        const debitAmount = Number(amount);
        if (!userId || !String(reason || "").trim() || !Number.isFinite(debitAmount) || debitAmount <= 0 || debitAmount > 10000000) {
            return res.status(400).json({
                success: false,
                message: "userId, reason, and a valid positive amount (up to ₦10,000,000) are required",
            });
        }

        const effectiveIdempotencyKey = idempotencyKey || req.headers["idempotency-key"] || null;
        const adminId = req.admin?._id || req.admin?.id || req.adminId || null;
        const adminName = req.admin?.name || req.admin?.email || "Admin";
        const adminRole = req.admin?.role || "finance-admin";

        const result = await walletRepository.debitUserWalletAdmin({
            userId,
            amountNaira: debitAmount,
            reason: String(reason).trim(),
            mode,
            orderCode,
            refundId,
            bankReference,
            reimbursementStatus,
            creditAdminWallet: Boolean(creditAdminWallet),
            adminId,
            adminName,
            adminRole,
            idempotencyKey: effectiveIdempotencyKey,
        });

        return res.status(200).json({
            success: true,
            idempotent: result.idempotent,
            message: result.idempotent
                ? "Customer wallet reversal already applied"
                : `Cleared ₦${Number(result.debitedNaira || debitAmount).toLocaleString("en-NG")} from customer wallet`,
            data: result,
            wallet: result.wallet,
        });
    } catch (error) {
        console.error("Admin Debit User Wallet Error:", error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.statusCode ? error.message : "Error debiting customer wallet",
        });
    }
};
