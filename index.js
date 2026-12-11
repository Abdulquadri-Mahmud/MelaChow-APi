import './config/env.js';   // Ã¢â€ Â MUST BE FIRST IMPORT
import express from 'express';
import compression from 'compression';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import mongoSanitize from 'express-mongo-sanitize';
import connectDB from './config/db.js';
import prisma from './config/prisma.js';
import mongoose from 'mongoose';
import userRoutes from './routes/user.routes.js';
import userPublicRoutes from './routes/user/public.routes.js';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import * as Sentry from '@sentry/node';
import pinoHttp from 'pino-http';
import logger from './config/logger.js';
import transactionRoutes from './routes/transaction/transaction.routes.js';
import vendorRoutes from './routes/vendor/vendor.routes.js';
import foodRoutes from './routes/vendor/food.routes.js';
import vendorAuthRoutes from './routes/vendor/vendor.auth.routes.js';
import adminRoutes from './routes/Admin/admin.routes.js';
import adminAuthRoutes from './routes/Admin/admin.auth.routes.js'; // Ã¢Å“â€¦ NEW: Admin Auth Routes
import userManagementRoutes from './routes/Admin/user_management_route/user.management.routes.js';
import ReviewsRoutes from './routes/user/user.reviews.routes.js';
import publicReviewsRoutes from './routes/user/public.reviews.routes.js';
import searchFoodRoutes from './routes/vendor/food.search.routes.js';
import orderRoutes from './routes/order/orderRoutes.js';
import vendorOrderRoutes from './routes/vendor/vendorOrder.routes.js';
import recommendationRoutes from './routes/user/recommendation.routes.js';
import categoryRoutes from './routes/category.routes.js';
import walletRoutes from './routes/wallet/wallet.routes.js';
import adminLocationRoutes from './routes/Admin/location.routes.js';
import publicLocationRoutes from './routes/location/location.routes.js';
import { seedCategories } from './config/categorySeed.js';
import discountRoutes from './routes/user/discount.routes.js';
import adminDiscountRoutes from './routes/Admin/discount.routes.js';
import notificationRoutes from './routes/notification.routes.js';
import vendorNotificationRoutes from './routes/vendor/vendor.notification.routes.js';
import adminNotificationRoutes from './routes/Admin/admin.notification.routes.js';
import riderRoutes from "./routes/rider.routes.js";
import riderAuthRoutes from "./routes/riderAuth.routes.js";
import adminOrderRoutes from './routes/Admin/adminOrder.routes.js';
import platformFinanceRouter from './routes/Admin/platformFinance.routes.js';
import vendorMenuRoutes from "./routes/menu/vendorMenu.routes.js";
import customerMenuRoutes from "./routes/menu/customerMenu.routes.js";
import cartRoutes from "./routes/menu/cart.routes.js";
import comboRoutes from "./routes/menu/comboRoutes.js";
import socketHealthRoutes from './routes/socket.routes.js';
import riderNotificationRoutes from './routes/riderNotification.routes.js';
import publicPromoRoutes from "./routes/promo/publicPromo.routes.js";
import bannerRoutes from "./routes/Admin/banner.routes.js";
import platformConfigPublicRoutes from "./routes/public/platformConfig.public.routes.js";
import samkaLogisticsRoutes from "./routes/integrations/samkaLogistics.routes.js";
import samkaLogisticsAdminRoutes from "./routes/Admin/samkaLogisticsAdmin.routes.js";
import goCustomerRoutes from "./routes/go/customer.routes.js";
import goOperationsRoutes from "./routes/go/operations.routes.js";
import callRoutes from "./routes/call.routes.js";
import supportTicketRoutes from "./routes/supportTicket.routes.js";
import qrRoutes from "./routes/qr.routes.js";
import adminSupportTicketRoutes from "./routes/Admin/supportTicket.routes.js";
import adminSupportKnowledgeRoutes from "./routes/Admin/supportKnowledge.routes.js";
import referralRoutes from "./routes/referral.routes.js";
import adminReferralRoutes from "./routes/Admin/referral.routes.js";
import { expireStaleReferralsAndCredits } from "./services/referral.service.js";
import http from 'http';
import redisClient from './config/redis.js';
import './config/queue.js';
import './workers/index.js';
import { initializeSocket } from './socket/socketServer.js';
import { scheduledPayoutWorker, triggerScheduledPayouts } from "./jobs/scheduledPayout.job.js";
import { expireStaleRiderAssignments } from "./jobs/riderAssignmentTimeout.job.js";
import { retryPendingRiderAssignments } from "./jobs/riderAssignmentRetry.job.js";
import cron from "node-cron";
import { assertSamkaSchemaReady, processSamkaLogistics, usesSamkaLogistics } from "./services/logistics/samkaLogistics.service.js";
import { reconcileStaleWithdrawals } from "./services/transferReconciliation.service.js";
import { RIDER_SWEEP_CRON, VENDOR_SWEEP_CRON, MARKETER_SWEEP_CRON } from "./config/payouts.js";
import { releaseExpiredOptionStockReservations, releaseExpiredPortionStockReservations } from "./services/optionStock.service.js";
import { cancelStalePostgresOrders } from "./jobs/postgresOrderTimeout.job.js";
import { shutdownPostHog } from "./services/analytics/posthog.service.js";
import { runKitchenShiftAutoScheduler } from "./services/kitchenShiftScheduler.service.js";

// Environment loaded via ./config/env.js import above

// ----------------------------------------
// Sentry Ã¢â‚¬â€ Must initialize before Express app
// ----------------------------------------
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV || 'development',
  enabled: !!process.env.SENTRY_DSN, // Only active when DSN is set
  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.2 : 1.0,
  integrations: [
    Sentry.httpIntegration(),
    Sentry.expressIntegration(),
    Sentry.mongoIntegration(),
  ],
});

// -----------------------------
// Initialize Express App
// -----------------------------
const app = express();
app.set('trust proxy', 1); // Trust first proxy (Render/Cloudflare) for real client IPs in rate limiting

// -----------------------------
// CORS Configuration
// -----------------------------
const allowedOrigins = [
  'https://grub-dash-frontend-xi.vercel.app',
  'https://www.melachow.com',
  'https://melachow.com',
  'http://localhost:3000',
  'http://localhost:3001',
  ...(process.env.NODE_ENV !== 'production'
    ? ['http://localhost:3100', 'http://localhost:3101', 'http://localhost:3102']
    : []),
  'http://localhost:3002',
  'http://localhost:3003',
  'http://localhost:3004',
  'http://localhost:3100',
  'http://localhost:3101',
  'http://localhost:3102',
  'http://localhost:3103',
  'http://127.0.0.1:3100',
  'http://127.0.0.1:3101',
  'http://127.0.0.1:3102',
  'http://127.0.0.1:3103',
  'https://melachow-admin.vercel.app',
  'https://admin.melachow.com',
  'https://vendor.melachow.com',
  'https://vendors.melachow.com',
  'https://rider.melachow.com',
  'http://localhost:8081',
  'http://localhost',
  'https://localhost',
  'capacitor://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
  process.env.CLIENT_URL, // Dynamic from env
].filter(Boolean);

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (like mobile apps or curl requests)
    if (!origin) return callback(null, true);

    if (allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      console.log('Blocked by CORS:', origin);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,               // Ã¢Å“â€¦ CRITICAL: Allow cookies
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-MelaChow-Client", "X-MelaChow-Device-Id"],
  optionsSuccessStatus: 200,
  maxAge: 86400,                   // 24 hours preflight cache
  // Ã¢ÂÅ’ NO exposedHeaders - Set-Cookie is automatically handled
};

app.use(cors(corsOptions));
app.use(compression({ threshold: 1024 }));

// Reject browser cross-site writes while allowing packaged Capacitor & Tauri WebViews.
// Android uses http(s)://localhost, iOS uses capacitor://localhost, Windows Tauri uses
// http(s)://tauri.localhost, and macOS/Linux Tauri uses tauri://localhost. These
// origins are local to the installed application and still pass the CORS allowlist.
const nativeAppOrigins = new Set([
  'http://localhost',
  'https://localhost',
  'capacitor://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
]);
app.use((req, res, next) => {
  const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  const origin = req.get('Origin');
  const isTrustedNativeApp = origin && nativeAppOrigins.has(origin);
  const hasBearerAuth = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ');
  const isAllowlistedBearer = Boolean(origin && allowedOrigins.includes(origin) && hasBearerAuth);
  if (unsafe && req.get('Sec-Fetch-Site') === 'cross-site' && !isTrustedNativeApp && !isAllowlistedBearer) {
    return res.status(403).json({ success: false, message: 'Cross-site request blocked' });
  }
  return next();
});

// -----------------------------
// Security & System Middlewares
// -----------------------------
// Configure Helmet for iOS Safari compatibility & Security Hardening
// 1. Enable CSP with targeted allowlist (Secure Hybrid Approach)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://grub-dash-frontend-xi.vercel.app", "https://www.melachow.com", "https://melachow.com"],
      styleSrc: ["'self'", "'unsafe-inline'"], // Required for inline styles
      imgSrc: ["'self'", "data:", "https:"], // Allow external images
      connectSrc: [
        "'self'",
        "https://grub-dash-frontend-xi.vercel.app",
        "https://www.melachow.com",
        "https://melachow.com",
        process.env.CLIENT_URL,
      ].filter(Boolean),
      fontSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: [],
    },
  },
  crossOriginEmbedderPolicy: false, // Allow cross-origin cookies (Required for iOS)
}));

// 2. Additive Security Headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});
// Order payloads are legitimately large Ã¢â‚¬â€ multiple items with
// portions, selected options, and metadata can exceed 10kb.
// All other routes keep the strict 10kb limit.
app.use((req, res, next) => {
    if (req.path === '/api/orders/webhook' || req.path.startsWith('/api/integrations/logistics/')) return next();
    const isGoRoute = req.path.startsWith('/api/go');
    const isOrderRoute =
        req.path.startsWith('/api/orders') ||
        req.path.startsWith('/v1/cart');
    const limit = isGoRoute ? '12mb' : isOrderRoute ? '100kb' : '10kb';
    express.json({ limit })(req, res, next);
});
app.use((req, res, next) => {
    if (req.path === '/api/orders/webhook' || req.path.startsWith('/api/integrations/logistics/')) return next();
    const isGoRoute = req.path.startsWith('/api/go');
    const isOrderRoute =
        req.path.startsWith('/api/orders') ||
        req.path.startsWith('/v1/cart');
    const limit = isGoRoute ? '12mb' : isOrderRoute ? '100kb' : '10kb';
    express.urlencoded({ extended: true, limit })(req, res, next);
});
app.use(cookieParser()); // Parse cookies
// Manual sanitization Ã¢â‚¬â€ avoids express-mongo-sanitize's req.query getter conflict
// with newer router versions. Sanitizes req.body and req.params only.
// req.query injection risk is minimal for Mongoose since queries are constructed
// server-side, not passed raw from query strings.
app.use((req, res, next) => {
  if (req.path === '/api/orders/webhook' || req.path.startsWith('/api/integrations/logistics/')) return next();
  if (req.body) {
    req.body = mongoSanitize.sanitize(req.body);
  }
  if (req.params) {
    req.params = mongoSanitize.sanitize(req.params);
  }
  next();
});

app.use(pinoHttp({
  logger,
  customLogLevel: (req, res, err) => {
    if (res.statusCode >= 500 || err) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
  customSuccessMessage: (req, res) => {
    return `${req.method} ${req.url} ${res.statusCode}`;
  },
  // Redact sensitive fields from logs
  redact: {
    paths: ['req.headers.cookie', 'req.headers.authorization', 'req.body.password', 'req.body.pin'],
    censor: '[REDACTED]',
  },
  // Skip health check spam
  autoLogging: {
    ignore: (req) => req.url === '/' || req.url === '/health',
  },
}));

// -----------------------------
// Cookie & Auth Debug Middleware (Development Only)
// -----------------------------
if (process.env.NODE_ENV !== 'production') {
  app.use((req, res, next) => {
    // Only log auth-related requests to reduce noise
    if (req.path.includes('/auth/') || req.path.includes('/profile') || req.path.includes('notifications')) {
      console.log('\n[Request Debug]', {
        method: req.method,
        path: req.path,
        origin: req.headers.origin,
        hasCookies: !!req.cookies && Object.keys(req.cookies).length > 0,
        cookies: req.cookies,
        hasAuthHeader: !!req.headers.authorization,
      });
    }
    next();
  });
}

// ----------------------------------------
// Rate Limiting Ã¢â‚¬â€ Tiered by sensitivity
// ----------------------------------------
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.' },
  skip: (req) => {
    // Paystack webhooks arrive from static IPs and are authenticated via HMAC-SHA512 signature
    if (req.path === '/api/orders/webhook') return true;
    // Rider assignment checks are critical and run on intervals, bypass global rate limit
    if (req.path.includes('/riders/') && (req.path.includes('/active-order') || req.path.includes('/status'))) {
        return true;
    }
    return false;
  }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50, // Increased from 10 to allow for profile refreshes and status checks
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts, please try again in 15 minutes.' },
  skip: (req) => {
    // Don't limit the 'me' endpoint as it's used for frequent state polling by the app
    if (req.path.endsWith('/me')) {
        return true;
    }
    return false;
  }
});

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many verification attempts. Try again later.' },
});

const walletLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many wallet requests, please slow down.' },
  // The bank directory is read-only reference data needed to render onboarding.
  // Account-resolution attempts remain limited, but they must not prevent the
  // vendor from loading the bank selector and correcting their details.
  skip: (req) => req.path === '/public/banks' || req.path.endsWith('/public/banks'),
});

const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many order requests, please slow down.' },
  skip: (req) => req.path === '/webhook' || req.originalUrl?.startsWith('/api/orders/webhook'),
});

const supportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: (req) => (req.path === '/chat' || req.originalUrl?.includes('/api/support/chat') ? 40 : 8),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many support requests, please wait before submitting again.' },
});

const discountLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many coupon checks, please try again shortly.' },
});

const transactionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many payment requests, please try again shortly.' },
});

const notificationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100, // Increased from 40 to support polling fallbacks (10s poll = 90 req/15min)
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many notification requests, please slow down.' },
});

const adminRecoveryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many payment recovery requests, please slow down.' },
});

// Apply global limiter to all routes
app.use(globalLimiter);

// Apply strict limiters to sensitive route groups
app.use('/api/auth', authLimiter);
app.use('/api/user/auth', authLimiter);
app.use('/api/vendor/auth', authLimiter);
app.use('/api/admin/auth', authLimiter);
app.use('/api/auth/rider', authLimiter);
app.use([
  '/api/user/auth/verify-registration',
  '/api/user/auth/verify-reset-code',
  '/api/vendor/auth/verify-registration',
  '/api/vendor/auth/verify-otp',
  '/api/vendor/auth/resend-otp',
  '/api/vendor/auth/verify-reset-code',
  '/api/user/auth/verify-account',
  '/api/vendor/auth/verify-reset',
  '/api/admin/auth/verify-reset-code',
  '/api/admin/auth/login/verify',
  '/api/auth/rider/verify-reset-code',
], otpLimiter);
app.use('/api/wallet', walletLimiter);
app.use('/api/order', orderLimiter);
app.use('/api/orders', orderLimiter);
app.use('/api/transactions', transactionLimiter);
app.use('/api/discounts', discountLimiter);
app.use('/api/support', supportLimiter);
app.use('/api/notifications', notificationLimiter);
app.use('/api/vendors/notifications', notificationLimiter);
app.use('/api/admin/notifications', notificationLimiter);
app.use('/api/riders/notifications', notificationLimiter);
app.use('/api/admin/finance/payment-recovery', adminRecoveryLimiter);
app.use('/api/admin/finance/reconciliation/trigger', adminRecoveryLimiter);
app.use('/api/admin/finance/reconciliation/integrity-checks', adminRecoveryLimiter);


// console.log(cors(corsOptions))


// -----------------------------
// Root & Health Endpoints
// -----------------------------
app.get("/", (req, res) => {
  res.send('Hello World');
});

app.get("/health", async (_req, res) => {
  const dbProvider = (process.env.DB_PRIMARY_PROVIDER || "mongo").toLowerCase();
  let dbOk = false;
  try {
    if (dbProvider === "postgres") {
      await prisma.$queryRaw`SELECT 1`;
      dbOk = true;
    } else {
      dbOk = mongoose.connection.readyState === 1;
    }
  } catch {
    dbOk = false;
  }
  const redisOk = redisClient?.status === "ready";
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    db: { provider: dbProvider, connected: dbOk },
    redis: { connected: redisOk },
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

// -----------------------------
// API ROUTES
// -----------------------------
app.use('/api/user/auth', userRoutes);
app.use('/api/user', userPublicRoutes); // Public user routes (e.g. location search)
app.use('/api/discounts', discountRoutes); // Discount Verification
app.use('/api/recommendations', recommendationRoutes); // NEW: Recommendations
app.use('/api/public/reviews', publicReviewsRoutes); // Public reviews routes
app.use('/api/search/food', searchFoodRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/locations', publicLocationRoutes);
app.use('/api/notifications', notificationRoutes);
const callLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many call requests, please try again shortly.' },
});

app.use('/api/calls', callLimiter, callRoutes);
app.use('/api/socket', socketHealthRoutes);
app.use("/api/promos", publicPromoRoutes);
app.use("/api/banners", bannerRoutes);
app.use("/api/public", platformConfigPublicRoutes);
app.use("/api/integrations/logistics", samkaLogisticsRoutes);
app.use("/api/go", goCustomerRoutes);
app.use("/api/go", goOperationsRoutes);
app.use("/api/support", supportTicketRoutes);
app.use("/api/qr", qrRoutes);
app.use("/api/referrals", referralRoutes);

// Vendors routes
app.use("/api/vendors", vendorRoutes);
app.use("/api/vendor/auth", vendorAuthRoutes);
app.use("/api/vendors/foods", foodRoutes);
app.use("/api/vendors/notifications", vendorNotificationRoutes);
app.use("/api/orders", vendorOrderRoutes);

// Riders routes
app.use("/api", riderRoutes);
app.use("/api", riderAuthRoutes);
app.use("/api/riders/notifications", riderNotificationRoutes);

// Admin routes
app.use('/api/admin', adminRoutes);
app.use('/api/admin/auth', adminAuthRoutes); // Ã¢Å“â€¦ NEW: Admin Auth
app.use('/api/admin/notifications', adminNotificationRoutes);
app.use('/api/admin/discounts', adminDiscountRoutes); // Discount Management
app.use('/api/admin/user', userManagementRoutes);
app.use('/api/admin/user/reviews', ReviewsRoutes);
app.use('/api/admin/locations', adminLocationRoutes);
app.use('/api/admin/orders', adminOrderRoutes);
app.use('/api/admin/finance', platformFinanceRouter);
app.use('/api/admin/support', adminSupportTicketRoutes);
app.use('/api/admin/support', adminSupportKnowledgeRoutes);
app.use('/api/admin/logistics', samkaLogisticsAdminRoutes);
app.use('/api/admin/referrals', adminReferralRoutes);

// Transactions
app.use("/api/transactions", transactionRoutes);

// Orders
app.use("/api/orders", orderRoutes);

// --- V1 MENU SYSTEM ---
// Combos: /v1/menu/combos/... (MUST come before broader /v1/menu route)
app.use("/v1/menu/combos", comboRoutes);
// Vendor-facing: /v1/menu/:vendorId/... (sections, items, portions, variants, choice-groups)
app.use("/v1/menu", vendorMenuRoutes);
// Customer-facing: /v1/vendors/:vendorId/menu and /v1/vendors/marketplace/...
app.use("/v1/vendors", customerMenuRoutes);
// Cart: /v1/cart/...
app.use("/v1/cart", cartRoutes);

// Ã¢Å“â€¦ DEBUG: Log registered auth routes (dev only)
if (process.env.NODE_ENV !== 'production') {
  console.log('\nRegistered User Auth Routes (/api/user/auth):');
  // Note: userRoutes is a router, so we can inspect its stack
  // Since it's mounted, we can only see paths relative to mount point
  userRoutes.stack.forEach(layer => {
    if (layer.route) {
      Object.keys(layer.route.methods).forEach(method => {
        console.log(`   ${method.toUpperCase()} ${layer.route.path}`);
      });
    } else if (layer.name === 'router') { // Sub-router (userAuthRoutes)
      console.log('   (Sub-router mounted)');
      // We can't easily iterate sub-router stack here without direct reference, 
      // but basic routes show up.
    }
  });
}

// ----------------------------------------
// Global Error Handler
// ----------------------------------------
app.use((err, req, res, next) => {
  const statusCode = err.statusCode || 500;
  const message = err.message || 'Internal Server Error!';

  // Report to Sentry Ã¢â‚¬â€ only real 5xx errors, not client mistakes
  if (statusCode >= 500) {
    Sentry.captureException(err, {
      extra: {
        method: req.method,
        url: req.url,
        userId: req.user?.id || req.user?._id || 'unauthenticated',
      },
    });
    logger.error({ err, method: req.method, url: req.url }, 'Unhandled server error');
  } else {
    logger.warn({ statusCode, message, url: req.url }, 'Client error');
  }

  // Special handling for CORS errors
  if (message === 'Not allowed by CORS') {
    return res.status(403).json({
      success: false,
      statusCode: 403,
      message: 'CORS policy restriction',
    });
  }

  return res.status(statusCode).json({
    success: false,
    statusCode,
    message: process.env.NODE_ENV === 'production' && statusCode === 500
      ? 'Internal Server Error'  // Never expose stack traces in production
      : message,
  });
});

// Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
// SERVER STARTUP
// Render runs node index.js directly as a persistent
// process. Vercel serverless export removed Ã¢â‚¬â€
// incompatible with persistent WebSocket connections.
// Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
const withStartupTimeout = (promise, ms, label) => {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]);
};

const startServer = async () => {
  try {
    // Connect only to the selected primary database. This prevents local
    // PostgreSQL testing from reading or mutating the production MongoDB.
    const dbProvider = (process.env.DB_PRIMARY_PROVIDER || "mongo").toLowerCase();
    console.log(`[BOOT] startServer() dbProvider=${dbProvider} PORT=${process.env.PORT || 5000}`);
    if (dbProvider === "postgres") {
      // Fail any legacy migration mirror call immediately instead of buffering
      // it for an absent MongoDB connection.
      mongoose.set("bufferCommands", false);
      if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
      await withStartupTimeout(prisma.$queryRaw`SELECT 1`, 15000, "PostgreSQL health query");
      await withStartupTimeout(assertSamkaSchemaReady(), 15000, "Samka schema verification");
      try {
        const { ensureReferralSchemaReady } = await import("./services/referral.service.js");
        await withStartupTimeout(ensureReferralSchemaReady(), 10000, "Referral schema ensure");
      } catch (refSchemaErr) {
        logger.warn({ err: refSchemaErr.message }, "Referral schema startup ensure failed (will retry lazily)");
      }
      try {
        const { ensurePaymentIntegritySchemaReady } = await import("./services/postgres/paymentIntegritySchema.js");
        await withStartupTimeout(ensurePaymentIntegritySchemaReady(), 10000, "Payment integrity schema ensure");
      } catch (paySchemaErr) {
        logger.warn({ err: paySchemaErr.message }, "Payment integrity schema startup ensure failed (will retry lazily)");
      }
      try {
        const { ensureTreasuryAndPromoSchemaReady } = await import("./services/postgres/treasuryAndPromoSchema.js");
        await withStartupTimeout(ensureTreasuryAndPromoSchemaReady(), 10000, "Treasury & promo schema ensure");
      } catch (treasurySchemaErr) {
        logger.warn({ err: treasurySchemaErr.message }, "Treasury & promo budget schema startup ensure failed (will retry lazily)");
      }
      logger.info("PostgreSQL connected as primary database; logistics schema verified");
    } else {
      await connectDB();
    }

    const PORT = Number(process.env.PORT || 5000);

    // 2. Run category seeder
    // Wrapped so a seed failure never blocks startup
    if (dbProvider === "mongo") {
      try {
        await seedCategories();
      } catch (seedErr) {
        logger.warn({ err: seedErr.message }, "Category seed skipped");
      }
    }

    // 2b. Connect Redis main client
    // pubClient and subClient connect inside initializeSocket via socketServer.js
    // redisClient (used for caching in notification.service and vendor.controller)
    // requires its own explicit connect call because lazyConnect: true is set
    try {
      await Promise.race([
        redisClient.connect(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Redis connection timed out")), 3000)),
      ]);
      logger.info('Ã¢Å“â€¦ Redis main client connected and ready');
    } catch (redisErr) {
      logger.warn({ err: redisErr.message }, 'Redis unavailable Ã¢â‚¬â€ caching disabled, falling back to MongoDB');
      // Non-fatal: platform continues without caching
    }

    // 3. Create HTTP server and attach Socket.IO
    // Must use http.createServer Ã¢â‚¬â€ app.listen does not
    // expose the underlying server to Socket.IO
    const server = http.createServer(app);
    const io     = await initializeSocket(server);
    app.set("io", io);

    // 4. Start listening (bind explicitly to 0.0.0.0 for Render port scanner)
    server.listen(PORT, "0.0.0.0", () => {
      console.log(`[BOOT] HTTP server listening on 0.0.0.0:${PORT}`);
      logger.info({ port: PORT, env: process.env.NODE_ENV || "development" }, 'Server running');
      logger.info('Socket.IO ready for connections');
    });
    // Ã¢â€â‚¬Ã¢â€â‚¬ Scheduled Payouts: T+1 settlement timing Ã¢â‚¬â€ both sweeps run the next
    // morning at 7:30 AM WAT (06:30 UTC), after Paystack has settled the
    // previous day's collected payments into the platform balance Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬
    cron.schedule(
        RIDER_SWEEP_CRON,
        async () => {
            console.log("[CRON] Rider payout sweep triggered (06:30 UTC / 7:30 AM WAT)...");
            await triggerScheduledPayouts("rider");
        },
        { scheduled: true }
    );

    cron.schedule(
        VENDOR_SWEEP_CRON,
        async () => {
            console.log("[CRON] Vendor payout sweep triggered (06:30 UTC / 7:30 AM WAT)...");
            await triggerScheduledPayouts("vendor");
        },
        { scheduled: true }
    );

    cron.schedule(
        MARKETER_SWEEP_CRON,
        async () => {
            console.log("[CRON] Partnered marketer payout sweep triggered (06:30 UTC / 7:30 AM WAT)...");
            await triggerScheduledPayouts("marketer");
        },
        { scheduled: true }
    );

    console.log(`Scheduled payout crons registered (RIDER_SWEEP_CRON: ${RIDER_SWEEP_CRON}, VENDOR_SWEEP_CRON: ${VENDOR_SWEEP_CRON}, MARKETER_SWEEP_CRON: ${MARKETER_SWEEP_CRON})`);

    cron.schedule(
        "*/5 * * * *",
        async () => {
            try {
                const summary = await reconcileStaleWithdrawals({ olderThanMinutes: 10, limit: 100 });
                if (summary.checked > 0) logger.info(summary, "Paystack transfer reconciliation sweep completed");
                if (summary.errors.length > 0) logger.warn({ errors: summary.errors }, "Some Paystack transfers could not be reconciled");
            } catch (err) {
                logger.error({ err: err.message }, "Paystack transfer reconciliation sweep failed");
            }
        },
        { timezone: "Africa/Lagos" }
    );

    if (dbProvider === "mongo") {
      cron.schedule(
          "* * * * *",
          async () => {
              try {
                  await expireStaleRiderAssignments();
              } catch (err) {
                  logger.warn({ err: err.message }, "Rider assignment timeout sweep failed");
              }
          },
          { timezone: "Africa/Lagos" }
      );
      console.log("Rider assignment timeout sweep registered (every minute)");
    }

    cron.schedule(
        "* * * * *",
        async () => {
            try {
                await cancelStalePostgresOrders();
            } catch (err) {
                logger.error({ err: err.message }, "PostgreSQL order timeout sweep failed");
            }
        },
        { timezone: "Africa/Lagos" }
    );

    cancelStalePostgresOrders().catch((err) =>
      logger.error({ err: err.message }, "Initial PostgreSQL order timeout sweep failed")
    );
    console.log("PostgreSQL order timeout sweep registered (every minute)");

    if (dbProvider === "postgres") {
      const reconciliationCron = process.env.PAYMENT_RECONCILIATION_CRON || "*/15 * * * *";
      cron.schedule(
        reconciliationCron,
        async () => {
          const lockKey = "melachow:cron:payment_reconciliation_lock";
          let lockAcquired = true;
          try {
            if (redisClient?.status === "ready") {
              const ok = await redisClient.set(lockKey, String(process.pid), "EX", 600, "NX");
              lockAcquired = ok === "OK";
            }
          } catch {
            lockAcquired = true;
          }
          if (!lockAcquired) return;

          try {
            const { runReconciliationBatch } = await import("./services/reconciliation/paymentReconciliation.service.js");
            const run = await runReconciliationBatch({
              runType: "scheduled",
              triggerSource: "cron",
              includeIntegrityChecks: true,
              includeExternalScan: Boolean(process.env.PAYSTACK_SECRET_KEY),
              allowAutoResolve: true,
              limit: 50,
            });
            logger.info(
              {
                runCode: run.runCode,
                examined: run.examinedCount,
                reconciled: run.reconciledCount,
                discrepancies: run.discrepanciesDetectedCount,
                autoResolved: run.autoResolvedCount,
              },
              "Scheduled payment reconciliation sweep completed"
            );
          } catch (err) {
            logger.error({ err: err.message }, "Scheduled payment reconciliation sweep failed");
          } finally {
            try {
              if (redisClient?.status === "ready") await redisClient.del(lockKey);
            } catch {}
          }
        },
        { timezone: "Africa/Lagos" }
      );
      console.log(`Scheduled payment reconciliation registered (${reconciliationCron})`);

      cron.schedule(
        "*/30 * * * *",
        async () => {
          try {
            const summary = await expireStaleReferralsAndCredits();
            if (summary.expiredAttributions || summary.expiredCredits || summary.remindedCount) {
              logger.info(summary, "Referral & reward credit expiry sweep completed");
            }
          } catch (err) {
            logger.warn({ err: err.message }, "Referral expiry sweep failed");
          }
        },
        { timezone: "Africa/Lagos" }
      );
      console.log("Referral & reward credit expiry sweep registered (every 30 minutes)");
    }

    if (usesSamkaLogistics()) {
      cron.schedule(
        "* * * * *",
        async () => {
          try {
            const summary = await processSamkaLogistics();
            if (summary.dispatched || summary.reconciled || summary.failed) logger.info(summary, "Samka logistics synchronization completed");
          } catch (err) {
            logger.error({ err: err.message }, "Samka logistics synchronization failed");
          }
        },
        { timezone: "Africa/Lagos" }
      );
      processSamkaLogistics().catch((err) => logger.error({ err: err.message }, "Initial Samka logistics synchronization failed"));
      console.log("Samka logistics synchronization registered (every minute)");
    }

    if (dbProvider === "postgres") {
      cron.schedule(
        "*/2 * * * *",
        async () => {
          try {
            const applied = await runKitchenShiftAutoScheduler();
            if (applied > 0) {
              logger.info({ applied }, "Auto-switched vendor kitchen shifts on schedule");
            }
          } catch (err) {
            logger.warn({ err: err.message }, "Kitchen shift auto-scheduler sweep failed");
          }
        },
        { timezone: "Africa/Lagos" }
      );
      console.log("Kitchen shift auto-scheduler registered (every 2 minutes, Africa/Lagos)");
    }

    if (dbProvider === "mongo") {
      cron.schedule(
          "*/5 * * * *",
          async () => {
              try {
                  const [releasedOptions, releasedPortions] = await Promise.all([
                      releaseExpiredOptionStockReservations(),
                      releaseExpiredPortionStockReservations(),
                  ]);
                  if (releasedOptions > 0) logger.info({ released: releasedOptions }, "Expired option-stock reservations released");
                  if (releasedPortions > 0) logger.info({ released: releasedPortions }, "Expired portion-stock reservations released");
              } catch (err) {
                  logger.warn({ err: err.message }, "Option-stock reservation sweep failed");
              }
          },
          { timezone: "Africa/Lagos" }
      );
    }

    // Ã°Å¸Å¡â‚¬ NEW: Continuous Assignment Retry Loop (Every 30 seconds)
    if (dbProvider === "mongo") {
      cron.schedule(
          "*/30 * * * * *",
          async () => {
              try {
                  await retryPendingRiderAssignments();
              } catch (err) {
                  logger.warn({ err: err.message }, "Assignment retry sweep failed");
              }
          },
          { timezone: "Africa/Lagos" }
      );
      console.log("Continuous assignment retry loop registered (every 30 seconds)");
    }

    // 5. Graceful shutdown
    // Render sends SIGTERM before stopping the instance
    const gracefulShutdown = (signal) => {
      logger.info(`${signal} received, shutting down gracefully...`);
      server.close(async () => {
        try {
          await shutdownPostHog();
        } catch (e) {
          logger.warn({ err: e.message }, "PostHog shutdown error");
        }
        try {
          await prisma.$disconnect();
        } catch (e) {
          logger.warn({ err: e.message }, "Prisma disconnect error");
        }
        try {
          await redisClient.quit();
          logger.info("Redis main client disconnected");
        } catch (e) {
          logger.warn({ err: e.message }, "Redis quit error");
        }
        logger.info("Server closed");
        process.exit(0);
      });
    };

    process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
    process.on("SIGINT", () => gracefulShutdown("SIGINT"));

  } catch (error) {
    logger.error({ err: error.message }, "Failed to start server");
    process.exit(1);
  }
};

startServer();

// # Required for production error tracking
// # Get DSN from: https://sentry.io New Project Node.js
// SENTRY_DSN=your_dsn_here

