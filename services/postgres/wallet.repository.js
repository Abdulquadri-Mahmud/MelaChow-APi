import prisma from "../../config/prisma.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const legacyId = (record) => record?.legacyMongoId || record?.id || null;
const naira = (kobo) => Number(kobo || 0) / 100;

const resolveId = async (model, id) => {
  if (!id) return null;
  if (uuidPattern.test(String(id))) return String(id);
  const record = await model.findUnique({
    where: { legacyMongoId: String(id) },
    select: { id: true },
  });
  return record?.id || null;
};

const resolveOwnerId = async (ownerModel, id) => {
  const modelMap = {
    User: prisma.user,
    Vendor: prisma.vendor,
    Rider: prisma.rider,
    Admin: prisma.admin,
  };
  return resolveId(modelMap[ownerModel], id);
};

const transactionShape = (transaction) => ({
  _id: legacyId(transaction),
  type: transaction.type,
  amount: naira(transaction.amount),
  transactionType: transaction.transactionType,
  description: transaction.description,
  reportingAmount: transaction.reportingAmount == null ? null : naira(transaction.reportingAmount),
  orderId: transaction.order?.legacyMongoId || transaction.metadata?.legacyOrderId || transaction.orderId,
  orderCode: transaction.order?.orderCode || null,
  reference: transaction.metadata?.reference || null,
  source: "wallet",
  status: "success",
  date: transaction.date,
  createdAt: transaction.createdAt || transaction.date,
});

const walletShape = (wallet) => ({
  _id: legacyId(wallet),
  ownerId: wallet.owner?.legacyMongoId || wallet.ownerId,
  ownerModel: wallet.ownerModel,
  balance: naira(wallet.balance),
  totalEarned: naira(wallet.totalEarned),
  totalWithdrawn: naira(wallet.totalWithdrawn),
  transactions: (wallet.transactions || []).map(transactionShape),
  createdAt: wallet.createdAt,
  updatedAt: wallet.updatedAt,
  __v: 0,
});

const walletInclude = {
  transactions: {
    orderBy: { date: "desc" },
    include: {
      order: {
        select: {
          id: true,
          legacyMongoId: true,
          orderCode: true,
        },
      },
    },
  },
};

const normalizePaystackStatus = (attemptStatus, providerStatus = "") => {
  const status = String(attemptStatus || "").toLowerCase();
  const provider = String(providerStatus || "").toLowerCase();
  if (status === "success" || status === "recovered" || provider === "success") return "success";
  if (
    status === "failed" ||
    status === "amount_mismatch" ||
    status === "currency_mismatch" ||
    status === "provider_mismatch" ||
    provider === "failed"
  ) {
    return "failed";
  }
  if (status === "abandoned" || provider === "abandoned") return "abandoned";
  return "pending";
};

const paystackAttemptShape = (attempt) => {
  const payload =
    attempt.providerPayload && typeof attempt.providerPayload === "object"
      ? attempt.providerPayload
      : {};
  const payloadData = payload.data && typeof payload.data === "object" ? payload.data : payload;
  const auth = payloadData.authorization && typeof payloadData.authorization === "object"
    ? payloadData.authorization
    : {};
  const events = Array.isArray(attempt.events) ? attempt.events : [];
  const isWalletFunding =
    String(attempt.reference || "").startsWith("W_FUND_") ||
    payloadData?.metadata?.type === "wallet_funding" ||
    events.some((ev) => ev?.type === "wallet_funding_verified" || ev?.metadata?.type === "wallet_funding");

  const paidKobo = Number(attempt.paidAmount || attempt.paidAmountKobo || 0);
  const expectedKobo = Number(attempt.expectedAmount || attempt.expectedAmountKobo || 0);
  const amountKobo = paidKobo > 0 ? paidKobo : expectedKobo;
  const status = normalizePaystackStatus(attempt.status, attempt.providerStatus);
  const orderCode = attempt.order?.orderCode || attempt.orderCode || null;
  const orderId = attempt.order?.legacyMongoId || attempt.order?.id || attempt.orderId || null;
  const paidAt = payloadData.paid_at || payloadData.paidAt || null;
  const txDate = paidAt ? new Date(paidAt) : attempt.createdAt;

  return {
    _id: legacyId(attempt) || attempt.reference,
    id: attempt.id,
    reference: attempt.reference,
    provider: "paystack",
    source: "paystack",
    purpose: isWalletFunding ? "wallet_funding" : "order_payment",
    type: isWalletFunding ? "credit" : "debit",
    transactionType: isWalletFunding ? "top_up" : "order_payment",
    amount: naira(amountKobo),
    currency: attempt.currency || "NGN",
    status,
    rawStatus: attempt.status,
    providerStatus: attempt.providerStatus || payloadData.status || "",
    channel: payloadData.channel || auth.channel || null,
    cardBrand: auth.brand || auth.card_type || null,
    cardLast4: auth.last4 || null,
    bank: auth.bank || null,
    gatewayResponse: attempt.gatewayResponse || payloadData.gateway_response || null,
    failureReason: attempt.failureReason || null,
    orderId,
    orderCode,
    orderStatus: attempt.order?.orderStatus || null,
    description: isWalletFunding
      ? "Wallet Top-up via Paystack"
      : orderCode
        ? `Order #${orderCode} via Paystack`
        : "Order Payment via Paystack",
    date: Number.isNaN(new Date(txDate).getTime()) ? attempt.createdAt : txDate,
    createdAt: attempt.createdAt,
  };
};

const orderFallbackPaystackShape = (order) => {
  const walletPortionKobo = Number(order.walletAmountKobo || 0);
  const totalKobo = Number(order.total || 0);
  const paystackKobo = Math.max(0, totalKobo - walletPortionKobo) || totalKobo;
  const paymentStatus = String(order.paymentStatus || "").toLowerCase();
  const status =
    paymentStatus === "paid" || paymentStatus === "refunded"
      ? "success"
      : paymentStatus === "failed"
        ? "failed"
        : "pending";

  return {
    _id: `paystack-order-${legacyId(order)}`,
    id: order.id,
    reference: order.paymentReference,
    provider: "paystack",
    source: "paystack",
    purpose: "order_payment",
    type: "debit",
    transactionType: "order_payment",
    amount: naira(paystackKobo),
    currency: "NGN",
    status,
    rawStatus: paymentStatus,
    providerStatus: paymentStatus,
    channel: null,
    cardBrand: null,
    cardLast4: null,
    bank: null,
    gatewayResponse: null,
    failureReason: null,
    orderId: legacyId(order),
    orderCode: order.orderCode || null,
    orderStatus: order.orderStatus || null,
    description: order.orderCode
      ? `Order #${order.orderCode} via Paystack`
      : "Order Payment via Paystack",
    date: order.createdAt,
    createdAt: order.createdAt,
  };
};

const buildUserWalletSummary = (walletData, paystackTransactions) => {
  const walletTxs = Array.isArray(walletData?.transactions) ? walletData.transactions : [];
  const totalWalletCredits = walletTxs
    .filter((tx) => tx.type === "credit" || tx.type === "deposit")
    .reduce((sum, tx) => sum + Number(tx.amount || 0), 0);
  const totalWalletDebits = walletTxs
    .filter((tx) => tx.type !== "credit" && tx.type !== "deposit")
    .reduce((sum, tx) => sum + Number(tx.amount || 0), 0);

  const successfulPaystack = paystackTransactions.filter((tx) => tx.status === "success");
  const totalPaystackSpent = successfulPaystack
    .filter((tx) => tx.purpose !== "wallet_funding")
    .reduce((sum, tx) => sum + Number(tx.amount || 0), 0);
  const totalPaystackTopups = successfulPaystack
    .filter((tx) => tx.purpose === "wallet_funding")
    .reduce((sum, tx) => sum + Number(tx.amount || 0), 0);

  return {
    balance: Number(walletData?.balance || 0),
    totalWalletCredits: Math.round(totalWalletCredits * 100) / 100,
    totalWalletDebits: Math.round(totalWalletDebits * 100) / 100,
    totalPaystackSpent: Math.round(totalPaystackSpent * 100) / 100,
    totalPaystackTopups: Math.round(totalPaystackTopups * 100) / 100,
    totalPaystackTransactions: paystackTransactions.length,
    successfulPaystackCount: successfulPaystack.length,
  };
};

const getWallet = async (ownerModel, ownerId) => {
  const resolvedOwnerId = await resolveOwnerId(ownerModel, ownerId);
  if (!resolvedOwnerId) return null;

  return prisma.wallet.findUnique({
    where: { ownerId_ownerModel: { ownerId: resolvedOwnerId, ownerModel } },
    include: walletInclude,
  });
};

const withdrawalShape = (withdrawal) => ({
  _id: legacyId(withdrawal),
  vendorId: withdrawal.vendor?.legacyMongoId || withdrawal.vendorId,
  riderId: withdrawal.rider?.legacyMongoId || withdrawal.riderId,
  walletId: withdrawal.wallet?.legacyMongoId || withdrawal.walletId,
  requestedAmount: naira(withdrawal.requestedAmount),
  transferFee: naira(withdrawal.transferFee),
  netAmount: naira(withdrawal.netAmount),
  status: withdrawal.status,
  paystackReference: withdrawal.paystackReference,
  paystackTransferCode: withdrawal.paystackTransferCode,
  bankName: withdrawal.bankName,
  accountNumber: withdrawal.accountNumber,
  accountName: withdrawal.accountName,
  failureReason: withdrawal.failureReason,
  initiatedAt: withdrawal.initiatedAt,
  settledAt: withdrawal.settledAt,
  createdAt: withdrawal.createdAt,
  updatedAt: withdrawal.updatedAt,
  __v: 0,
});

export const walletRepository = {
  async getUserWallet(userId) {
    const resolvedUserId = await resolveOwnerId("User", userId);
    if (!resolvedUserId) {
      const emptyWallet = {
        ownerId: userId,
        ownerModel: "User",
        balance: 0,
        transactions: [],
        paystackTransactions: [],
        summary: {
          balance: 0,
          totalWalletCredits: 0,
          totalWalletDebits: 0,
          totalPaystackSpent: 0,
          totalPaystackTopups: 0,
          totalPaystackTransactions: 0,
          successfulPaystackCount: 0,
        },
      };
      return { success: true, wallet: emptyWallet, paystackTransactions: [] };
    }

    const [wallet, attempts, paystackOrders] = await Promise.all([
      prisma.wallet.findUnique({
        where: { ownerId_ownerModel: { ownerId: resolvedUserId, ownerModel: "User" } },
        include: walletInclude,
      }),
      prisma.paymentAttempt.findMany({
        where: { userId: resolvedUserId, provider: "paystack" },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: {
          order: {
            select: {
              id: true,
              legacyMongoId: true,
              orderCode: true,
              orderStatus: true,
              paymentStatus: true,
              total: true,
            },
          },
        },
      }),
      prisma.order.findMany({
        where: {
          userId: resolvedUserId,
          paymentReference: { not: null },
        },
        orderBy: { createdAt: "desc" },
        take: 100,
        select: {
          id: true,
          legacyMongoId: true,
          orderCode: true,
          orderStatus: true,
          paymentStatus: true,
          paymentReference: true,
          total: true,
          walletAmountKobo: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    ]);

    const byRef = new Map();
    for (const attempt of attempts) {
      const shaped = paystackAttemptShape(attempt);
      if (shaped.reference) byRef.set(String(shaped.reference), shaped);
    }
    for (const order of paystackOrders) {
      const ref = String(order.paymentReference || "").trim();
      if (!ref || byRef.has(ref)) continue;
      // Ignore pure wallet-only pseudo references if any exist
      if (/^wallet[_-]/i.test(ref)) continue;
      byRef.set(ref, orderFallbackPaystackShape(order));
    }

    const paystackTransactions = [...byRef.values()].sort(
      (a, b) => new Date(b.date || b.createdAt).getTime() - new Date(a.date || a.createdAt).getTime()
    );

    const baseWallet = wallet
      ? walletShape(wallet)
      : {
          ownerId: userId,
          ownerModel: "User",
          balance: 0,
          transactions: [],
        };

    const summary = buildUserWalletSummary(baseWallet, paystackTransactions);
    const enrichedWallet = {
      ...baseWallet,
      paystackTransactions,
      summary,
    };

    return {
      success: true,
      wallet: enrichedWallet,
      paystackTransactions,
    };
  },

  async getRiderWallet(riderId) {
    const wallet = await getWallet("Rider", riderId);
    if (!wallet) {
      return {
        success: true,
        data: {
          ownerId: riderId,
          ownerModel: "Rider",
          balance: 0,
          transactions: [],
        },
      };
    }
    return { success: true, data: walletShape(wallet) };
  },

  async getVendorWallet(vendorId) {
    const resolvedVendorId = await resolveOwnerId("Vendor", vendorId);
    if (!resolvedVendorId) return { success: false, status: 404, message: "Vendor not found" };

    const wallet = await prisma.wallet.findUnique({
      where: { ownerId_ownerModel: { ownerId: resolvedVendorId, ownerModel: "Vendor" } },
      include: walletInclude,
    });

    const aggregate = await prisma.vendorOrder.aggregate({
      where: {
        restaurantId: resolvedVendorId,
        escrowReleased: false,
        orderStatus: { notIn: ["cancelled", "failed", "refunded"] },
        userOrder: { paymentStatus: "paid" },
      },
      _sum: { escrowAmount: true },
    });

    return {
      success: true,
      data: {
        ...(wallet ? walletShape(wallet) : { ownerId: vendorId, ownerModel: "Vendor", balance: 0, transactions: [] }),
        pendingBalance: naira(aggregate._sum.escrowAmount),
      },
    };
  },

  async getVendorPayoutDetails(vendorId) {
    const resolvedVendorId = await resolveOwnerId("Vendor", vendorId);
    if (!resolvedVendorId) return { success: false, status: 404, message: "Vendor not found" };

    const vendor = await prisma.vendor.findUnique({
      where: { id: resolvedVendorId },
      select: { payoutDetails: true },
    });
    const details = vendor?.payoutDetails && typeof vendor.payoutDetails === "object" ? vendor.payoutDetails : null;

    return {
      success: true,
      payoutDetails: details
        ? {
            bankName: details.bankName || "",
            bankCode: details.bankCode || "",
            accountName: details.accountName || "",
            accountNumber: details.accountNumber || "",
            payoutMethod: details.payoutMethod || "paystack",
            payoutEnabled: details.payoutEnabled || false,
          }
        : null,
    };
  },

  async getVendorWithdrawalHistory(vendorId) {
    const resolvedVendorId = await resolveOwnerId("Vendor", vendorId);
    if (!resolvedVendorId) return { withdrawals: [] };

    const withdrawals = await prisma.withdrawal.findMany({
      where: { vendorId: resolvedVendorId },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: {
        vendor: { select: { id: true, legacyMongoId: true } },
        wallet: { select: { id: true, legacyMongoId: true } },
      },
    });

    return { withdrawals: withdrawals.map(withdrawalShape) };
  },

  async getRiderWithdrawalHistory(riderId) {
    const resolvedRiderId = await resolveOwnerId("Rider", riderId);
    if (!resolvedRiderId) return { success: true, data: [] };

    const withdrawals = await prisma.riderWithdrawal.findMany({
      where: { riderId: resolvedRiderId },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: {
        rider: { select: { id: true, legacyMongoId: true } },
        wallet: { select: { id: true, legacyMongoId: true } },
      },
    });

    return { success: true, data: withdrawals.map(withdrawalShape) };
  },

  async getRiderBankAccount(riderId) {
    const resolvedRiderId = await resolveOwnerId("Rider", riderId);
    if (!resolvedRiderId) return { success: false, status: 404, message: "Rider not found" };

    const rider = await prisma.rider.findUnique({
      where: { id: resolvedRiderId },
      select: { payoutDetails: true },
    });
    const details = rider?.payoutDetails && typeof rider.payoutDetails === "object" ? rider.payoutDetails : {};
    const { bankName, accountNumber, accountName, payoutEnabled } = details;

    return {
      success: true,
      data: { bankName, accountNumber, accountName, payoutEnabled: !!payoutEnabled },
    };
  },

  async initializeWalletFundingAttempt({
    userId,
    reference,
    amountKobo,
    authorizationUrl = "",
    accessCode = "",
  }) {
    const resolvedUserId = await resolveOwnerId("User", userId);
    if (!resolvedUserId) {
      const error = new Error("User not found");
      error.statusCode = 404;
      throw error;
    }
    const expected = BigInt(Math.round(Number(amountKobo || 0)));
    return prisma.paymentAttempt.upsert({
      where: { reference },
      create: {
        reference,
        provider: "paystack",
        transactionType: "wallet_funding",
        paymentMethod: "paystack",
        userId: resolvedUserId,
        status: "pending",
        recoveryState: "awaiting_verification",
        expectedAmount: expected,
        expectedAmountKobo: expected,
        paidAmount: 0n,
        paidAmountKobo: 0n,
        currency: "NGN",
        authorizationUrl,
        accessCode,
        events: [
          {
            type: "wallet_funding_initialized",
            message: `Wallet funding initialized for ₦${Number(expected) / 100}`,
            metadata: { type: "wallet_funding", expectedAmountKobo: Number(expected) },
            at: new Date().toISOString(),
          },
        ],
      },
      update: {
        authorizationUrl,
        accessCode,
        status: "pending",
      },
    });
  },

  async fundUserWalletFromPaystack({ userId, reference, amountKobo, feesKobo = null, providerPayload = {}, verificationSource = "verify" }) {
    const resolvedUserId = await resolveOwnerId("User", userId);
    if (!resolvedUserId) {
      const error = new Error("User not found");
      error.statusCode = 404;
      throw error;
    }

    const paidIntKobo = Math.round(Number(amountKobo || 0));
    if (!Number.isFinite(paidIntKobo) || paidIntKobo <= 0) {
      const error = new Error("Invalid payment amount");
      error.statusCode = 400;
      throw error;
    }

    const topupKey = `wallet_topup:${reference}`;

    try {
      return await prisma.$transaction(async (tx) => {
        const existingTx = await tx.walletTransaction.findUnique({
          where: { idempotencyKey: topupKey },
          select: { id: true, walletId: true },
        });

        const existingAttempt = await tx.paymentAttempt.findUnique({
          where: { reference },
        });

        if (existingAttempt && existingAttempt.userId && existingAttempt.userId !== resolvedUserId) {
          const conflict = new Error("This payment reference belongs to another user.");
          conflict.code = "WALLET_REFERENCE_USER_MISMATCH";
          conflict.statusCode = 409;
          throw conflict;
        }

        if (existingTx || (existingAttempt && ["success", "recovered"].includes(existingAttempt.status))) {
          const wallet = await tx.wallet.findUnique({
            where: { ownerId_ownerModel: { ownerId: resolvedUserId, ownerModel: "User" } },
            include: walletInclude,
          });
          return { alreadyCredited: true, wallet: wallet ? walletShape(wallet) : null };
        }

        // Validate against initialized expected amount when present.
        // If Paystack passed fees to the customer, credit only the intended principal amount.
        let creditKobo = paidIntKobo;
        if (existingAttempt && Number(existingAttempt.expectedAmount || 0) > 0) {
          const expectedIntKobo = Number(existingAttempt.expectedAmount);
          const feeIntKobo = feesKobo !== null && Number.isFinite(Number(feesKobo)) ? Math.round(Number(feesKobo)) : 0;
          const matchesPrincipal = paidIntKobo === expectedIntKobo;
          const matchesPrincipalPlusFee = feeIntKobo > 0 && paidIntKobo === expectedIntKobo + feeIntKobo;
          if (!matchesPrincipal && !matchesPrincipalPlusFee) {
            await tx.paymentAttempt.update({
              where: { reference },
              data: {
                status: "amount_mismatch",
                recoveryState: "review",
                paidAmount: BigInt(paidIntKobo),
                paidAmountKobo: BigInt(paidIntKobo),
                providerStatus: String(providerPayload?.status || "success"),
                providerPayload,
                discrepancyType: "amount_mismatch",
                discrepancyNotes: `Wallet top-up expected ${expectedIntKobo} kobo, provider paid ${paidIntKobo} kobo`,
                reconciliationStatus: "requires_review",
              },
            });
            const err = new Error("Wallet funding amount mismatch. Flagged for manual review.");
            err.code = "PAYMENT_AMOUNT_MISMATCH";
            err.statusCode = 409;
            throw err;
          }
          creditKobo = expectedIntKobo;
        }

        const now = new Date();
        const prevEvents = Array.isArray(existingAttempt?.events) ? existingAttempt.events : [];
        const nextEvents = [
          ...prevEvents,
          {
            type: "wallet_funding_verified",
            message: `Wallet funded ₦${creditKobo / 100} via ${reference}`,
            metadata: { type: "wallet_funding", source: verificationSource, creditKobo, paidKobo: paidIntKobo },
            at: now.toISOString(),
          },
        ];

        await tx.paymentAttempt.upsert({
          where: { reference },
          create: {
            reference,
            provider: "paystack",
            providerReference: providerPayload?.id ? String(providerPayload.id) : null,
            transactionType: "wallet_funding",
            paymentMethod: "paystack",
            userId: resolvedUserId,
            status: "success",
            recoveryState: "recovered",
            expectedAmount: BigInt(creditKobo),
            expectedAmountKobo: BigInt(creditKobo),
            paidAmount: BigInt(paidIntKobo),
            paidAmountKobo: BigInt(paidIntKobo),
            currency: "NGN",
            providerStatus: "success",
            verifiedAt: now,
            completedAt: now,
            providerPayload,
            events: nextEvents,
          },
          update: {
            providerReference: providerPayload?.id ? String(providerPayload.id) : undefined,
            transactionType: "wallet_funding",
            paymentMethod: "paystack",
            status: "success",
            recoveryState: "recovered",
            paidAmount: BigInt(paidIntKobo),
            paidAmountKobo: BigInt(paidIntKobo),
            providerStatus: "success",
            verifiedAt: existingAttempt?.verifiedAt || now,
            completedAt: now,
            providerPayload,
            events: nextEvents,
          },
        });

        const wallet = await tx.wallet.upsert({
          where: { ownerId_ownerModel: { ownerId: resolvedUserId, ownerModel: "User" } },
          create: { ownerId: resolvedUserId, ownerModel: "User", balance: creditKobo, totalEarned: 0, totalWithdrawn: 0 },
          update: { balance: { increment: creditKobo } },
          include: walletInclude,
        });

        await tx.walletTransaction.create({
          data: {
            walletId: wallet.id,
            type: "credit",
            amount: creditKobo,
            transactionType: "top_up",
            reference,
            idempotencyKey: topupKey,
            description: `Wallet funding via ${reference}`,
            metadata: { reference, source: "paystack_wallet_funding", verificationSource, paidKobo: paidIntKobo },
          },
        });

        const updated = await tx.wallet.findUnique({
          where: { id: wallet.id },
          include: walletInclude,
        });

        return { alreadyCredited: false, creditedKobo: creditKobo, wallet: walletShape(updated) };
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      if (error?.code === "P2002") {
        const existingAttempt = await prisma.paymentAttempt.findUnique({ where: { reference }, select: { userId: true } });
        if (existingAttempt && existingAttempt.userId && existingAttempt.userId !== resolvedUserId) {
          const conflict = new Error("This payment reference has already been used.");
          conflict.statusCode = 409;
          throw conflict;
        }
        const wallet = await getWallet("User", resolvedUserId);
        return { alreadyCredited: true, wallet: wallet ? walletShape(wallet) : null };
      }
      throw error;
    }
  },

  async creditUserWalletAdmin({ userId, amountNaira, reason, adminId = null, idempotencyKey = null }) {
    const resolvedUserId = await resolveOwnerId("User", userId);
    if (!resolvedUserId) {
      const error = new Error("User not found");
      error.statusCode = 404;
      throw error;
    }
    const amountKobo = Math.round(Number(amountNaira) * 100);
    if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
      const error = new Error("Positive credit amount is required");
      error.statusCode = 400;
      throw error;
    }
    const resolvedAdminId = adminId ? await resolveOwnerId("Admin", adminId).catch(() => null) : null;
    const dedupeKey = idempotencyKey ? `admin_wallet_credit:${String(idempotencyKey).trim()}` : null;

    return prisma.$transaction(async (tx) => {
      if (dedupeKey) {
        const existing = await tx.walletTransaction.findUnique({
          where: { idempotencyKey: dedupeKey },
          select: { walletId: true },
        });
        if (existing) {
          const wallet = await tx.wallet.findUnique({ where: { id: existing.walletId }, include: walletInclude });
          return { wallet: walletShape(wallet), idempotent: true };
        }
      }

      const wallet = await tx.wallet.upsert({
        where: { ownerId_ownerModel: { ownerId: resolvedUserId, ownerModel: "User" } },
        create: { ownerId: resolvedUserId, ownerModel: "User", balance: amountKobo, totalEarned: 0, totalWithdrawn: 0 },
        update: { balance: { increment: amountKobo } },
      });
      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: "credit",
          amount: amountKobo,
          transactionType: "manual_credit",
          reference: dedupeKey || null,
          idempotencyKey: dedupeKey,
          description: `Refund/Adjustment: ${reason}`,
          metadata: { source: "admin_wallet_credit", adminId: resolvedAdminId || adminId || null, reason },
        },
      });
      await tx.activityLog.create({
        data: {
          actorId: resolvedAdminId || null,
          actorModel: "Admin",
          action: "ADMIN_WALLET_MANUAL_CREDIT",
          targetId: resolvedUserId,
          targetModel: "User",
          metadata: {
            walletId: wallet.id,
            amountKobo,
            amountNaira: amountKobo / 100,
            reason,
            idempotencyKey: dedupeKey,
          },
        },
      });
      const updated = await tx.wallet.findUnique({ where: { id: wallet.id }, include: walletInclude });
      return { wallet: walletShape(updated), idempotent: false };
    }, { isolationLevel: "Serializable" });
  },

  /**
   * Finance/Super-Admin controlled customer wallet debit / refund reversal.
   *
   * Modes:
   * - "external_bank_refund": Customer was already refunded directly via personal/company bank
   *   after the system auto-credited their MelaChow wallet. Debits the customer wallet cleanly
   *   WITHOUT crediting Admin Wallet (Admin Wallet was already reduced on cancel; real cash
   *   was paid/withdrawn externally), and updates any linked Refund record to external_bank.
   * - "mistaken_credit_reversal": Reverses an erroneous wallet credit. Optionally returns funds
   *   to Admin Wallet only when creditAdminWallet is true.
   */
  async debitUserWalletAdmin({
    userId,
    amountNaira,
    reason,
    mode = "external_bank_refund",
    orderCode = null,
    refundId = null,
    bankReference = "",
    reimbursementStatus = "reimbursed",
    creditAdminWallet = false,
    adminId = null,
    adminName = "",
    adminRole = "finance-admin",
    idempotencyKey = null,
  }) {
    const resolvedUserId = await resolveOwnerId("User", userId);
    if (!resolvedUserId) {
      const error = new Error("User not found");
      error.statusCode = 404;
      throw error;
    }

    const amountKobo = Math.round(Number(amountNaira) * 100);
    if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
      const error = new Error("A positive debit amount is required");
      error.statusCode = 400;
      throw error;
    }

    const cleanReason = String(reason || "").trim();
    if (!cleanReason) {
      const error = new Error("An audit reason is required to debit a customer wallet");
      error.statusCode = 400;
      throw error;
    }

    const normalizedMode =
      mode === "mistaken_credit_reversal" ? "mistaken_credit_reversal" : "external_bank_refund";
    const normalizedReimbStatus = ["reimbursed", "pending", "company_bank"].includes(
      String(reimbursementStatus || "")
    )
      ? String(reimbursementStatus)
      : "reimbursed";
    const cleanBankRef = String(bankReference || "").trim();
    const cleanOrderCode = String(orderCode || "").trim();
    const resolvedAdminId = adminId ? await resolveOwnerId("Admin", adminId).catch(() => null) : null;
    const dedupeKey = idempotencyKey ? `admin_wallet_debit:${String(idempotencyKey).trim()}` : null;
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    return prisma.$transaction(async (tx) => {
      if (dedupeKey) {
        const existing = await tx.walletTransaction.findUnique({
          where: { idempotencyKey: dedupeKey },
          select: { walletId: true, amount: true },
        });
        if (existing) {
          const wallet = await tx.wallet.findUnique({ where: { id: existing.walletId }, include: walletInclude });
          return {
            wallet: walletShape(wallet),
            idempotent: true,
            debitedNaira: Number(existing.amount || 0) / 100,
            refundUpdated: null,
          };
        }
      }

      const existingWallet = await tx.wallet.findUnique({
        where: { ownerId_ownerModel: { ownerId: resolvedUserId, ownerModel: "User" } },
      });
      if (!existingWallet || Number(existingWallet.balance || 0) < amountKobo) {
        const availableNaira = Number(existingWallet?.balance || 0) / 100;
        const error = new Error(
          `Insufficient customer wallet balance. Available: ₦${availableNaira.toLocaleString("en-NG", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}`
        );
        error.statusCode = 409;
        throw error;
      }

      const beforeBalanceKobo = Number(existingWallet.balance);
      const debited = await tx.wallet.updateMany({
        where: {
          id: existingWallet.id,
          balance: { gte: amountKobo },
        },
        data: { balance: { decrement: amountKobo } },
      });
      if (debited.count !== 1) {
        const error = new Error("Wallet balance changed concurrently. Please refresh and try again.");
        error.statusCode = 409;
        throw error;
      }

      const afterBalanceKobo = beforeBalanceKobo - amountKobo;

      // Keep legacy User.walletBalance mirror in sync
      await tx.user.update({
        where: { id: resolvedUserId },
        data: { walletBalance: Math.max(0, afterBalanceKobo) },
      });

      // Optionally resolve linked order / refund
      let linkedOrder = null;
      if (cleanOrderCode) {
        linkedOrder = await tx.order.findFirst({
          where: {
            OR: [
              { orderCode: cleanOrderCode },
              { legacyMongoId: cleanOrderCode },
              ...(uuidRe.test(cleanOrderCode) ? [{ id: cleanOrderCode }] : []),
            ],
          },
          select: { id: true, orderCode: true, userId: true },
        });
      }

      let linkedRefund = null;
      if (refundId) {
        const cleanRefundId = String(refundId).trim();
        linkedRefund = await tx.refund.findFirst({
          where: {
            OR: [
              ...(uuidRe.test(cleanRefundId) ? [{ id: cleanRefundId }] : []),
              { legacyMongoId: cleanRefundId },
            ],
          },
        });
      } else if (linkedOrder) {
        linkedRefund = await tx.refund.findFirst({
          where: { orderId: linkedOrder.id, userId: resolvedUserId },
          orderBy: { createdAt: "desc" },
        });
      }

      const txDescription =
        normalizedMode === "external_bank_refund"
          ? `Wallet refund reversed — paid directly via bank transfer${
              cleanOrderCode ? ` (Order #${cleanOrderCode})` : ""
            }${cleanBankRef ? ` · Ref: ${cleanBankRef}` : ""}`
          : `Admin wallet adjustment debit: ${cleanReason}`;

      await tx.walletTransaction.create({
        data: {
          walletId: existingWallet.id,
          type: "debit",
          amount: amountKobo,
          transactionType: "manual_debit",
          orderId: linkedOrder?.id || linkedRefund?.orderId || null,
          reference: cleanBankRef || linkedOrder?.orderCode || dedupeKey || null,
          idempotencyKey: dedupeKey,
          description: txDescription,
          metadata: {
            source: "admin_wallet_debit",
            mode: normalizedMode,
            reason: cleanReason,
            bankReference: cleanBankRef || null,
            orderCode: linkedOrder?.orderCode || cleanOrderCode || null,
            refundId: linkedRefund?.id || null,
            reimbursementStatus: normalizedMode === "external_bank_refund" ? normalizedReimbStatus : null,
            creditAdminWallet: Boolean(normalizedMode === "mistaken_credit_reversal" && creditAdminWallet),
            adminId: resolvedAdminId || adminId || null,
            adminName: adminName || null,
          },
        },
      });

      // Only credit Admin Wallet on mistaken credit reversals when explicitly requested.
      // NEVER credit Admin Wallet for external_bank_refund (Admin Wallet was already debited
      // when the order was cancelled and real cash was settled/withdrawn externally).
      let adminWalletCredited = false;
      if (normalizedMode === "mistaken_credit_reversal" && creditAdminWallet === true) {
        const adminWallet = await tx.wallet.findFirst({
          where: { ownerModel: "Admin" },
          orderBy: { createdAt: "asc" },
        });
        if (adminWallet) {
          await tx.wallet.update({
            where: { id: adminWallet.id },
            data: { balance: { increment: amountKobo } },
          });
          await tx.walletTransaction.create({
            data: {
              walletId: adminWallet.id,
              type: "credit",
              amount: amountKobo,
              transactionType: "manual_credit",
              orderId: linkedOrder?.id || null,
              reference: dedupeKey || cleanOrderCode || null,
              idempotencyKey: dedupeKey ? `${dedupeKey}:admin_credit` : null,
              description: `Reversal of mistaken customer wallet credit: ${cleanReason}`,
              metadata: {
                source: "admin_wallet_debit_reversal",
                customerUserId: resolvedUserId,
                adminId: resolvedAdminId || adminId || null,
              },
            },
          });
          adminWalletCredited = true;
        }
      }

      // Update linked Refund record when clearing a wallet refund settled via external bank
      let refundUpdated = null;
      if (linkedRefund && normalizedMode === "external_bank_refund") {
        const existingMeta =
          linkedRefund.metadata && typeof linkedRefund.metadata === "object" && !Array.isArray(linkedRefund.metadata)
            ? linkedRefund.metadata
            : {};
        const nextWalletKobo = Math.max(0, Number(linkedRefund.walletAmountKobo || 0) - amountKobo);
        const nextExternalKobo = Number(linkedRefund.externalAmountKobo || 0) + amountKobo;
        const nowIso = new Date().toISOString();

        const updatedRefund = await tx.refund.update({
          where: { id: linkedRefund.id },
          data: {
            refundChannel: nextWalletKobo === 0 ? "external_bank" : "split_wallet_external",
            walletAmountKobo: BigInt(nextWalletKobo),
            externalAmountKobo: BigInt(nextExternalKobo),
            externalRefundId: cleanBankRef || linkedRefund.externalRefundId || null,
            reconciliationStatus: "reconciled",
            reconciledAt: new Date(),
            metadata: {
              ...existingMeta,
              notes: `Wallet refund reversed (₦${(amountKobo / 100).toLocaleString("en-NG")}) — settled via external bank transfer`,
              externalSettlement: {
                mode: normalizedMode,
                bankReference: cleanBankRef || null,
                reimbursementStatus: normalizedReimbStatus,
                reimbursedAt: normalizedReimbStatus === "reimbursed" ? nowIso : null,
                reversedAmountKobo: amountKobo,
                reversedAt: nowIso,
                reversedBy: adminName || String(resolvedAdminId || adminId || "Admin"),
                reason: cleanReason,
              },
            },
          },
        });
        refundUpdated = {
          id: updatedRefund.legacyMongoId || updatedRefund.id,
          refundChannel: updatedRefund.refundChannel,
          reimbursementStatus: normalizedReimbStatus,
        };
      }

      await tx.activityLog.create({
        data: {
          actorId: resolvedAdminId || null,
          actorModel: "Admin",
          action:
            normalizedMode === "external_bank_refund"
              ? "ADMIN_WALLET_REFUND_REVERSAL"
              : "ADMIN_WALLET_MANUAL_DEBIT",
          targetId: resolvedUserId,
          targetModel: "User",
          metadata: {
            walletId: existingWallet.id,
            mode: normalizedMode,
            amountKobo,
            amountNaira: amountKobo / 100,
            beforeBalanceKobo,
            afterBalanceKobo,
            reason: cleanReason,
            bankReference: cleanBankRef || null,
            orderCode: linkedOrder?.orderCode || cleanOrderCode || null,
            reimbursementStatus: normalizedMode === "external_bank_refund" ? normalizedReimbStatus : null,
            adminWalletCredited,
            idempotencyKey: dedupeKey,
          },
        },
      });

      await tx.financeAuditLog
        .create({
          data: {
            entityType: "USER_WALLET",
            entityId: existingWallet.id,
            action:
              normalizedMode === "external_bank_refund"
                ? "WALLET_REFUND_REVERSAL_EXTERNAL_BANK"
                : "WALLET_MANUAL_DEBIT",
            actorAdminId: resolvedAdminId || null,
            actorName: String(adminName || "Admin"),
            actorRole: String(adminRole || "finance-admin"),
            reason: cleanReason,
            beforeSnapshot: {
              userId: resolvedUserId,
              walletBalanceKobo: beforeBalanceKobo,
              refundChannel: linkedRefund?.refundChannel || null,
            },
            afterSnapshot: {
              userId: resolvedUserId,
              walletBalanceKobo: afterBalanceKobo,
              debitedKobo: amountKobo,
              mode: normalizedMode,
              bankReference: cleanBankRef || null,
              reimbursementStatus: normalizedMode === "external_bank_refund" ? normalizedReimbStatus : null,
              adminWalletCredited,
              refundUpdated,
            },
          },
        })
        .catch(() => {});

      const updated = await tx.wallet.findUnique({ where: { id: existingWallet.id }, include: walletInclude });
      return {
        wallet: walletShape(updated),
        idempotent: false,
        debitedNaira: amountKobo / 100,
        previousBalanceNaira: beforeBalanceKobo / 100,
        newBalanceNaira: afterBalanceKobo / 100,
        adminWalletCredited,
        refundUpdated,
      };
    }, { isolationLevel: "Serializable" });
  },
};
