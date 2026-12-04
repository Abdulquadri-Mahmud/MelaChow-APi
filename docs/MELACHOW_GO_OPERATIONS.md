# MelaChow Go: operations and integration guide

This guide covers the Go API, customer actions, operations roles, shopping float, reconciliation, and Samka handoff. API paths below are relative to the MelaChow API host.

## Architecture and data

Go uses dedicated Prisma/PostgreSQL models: `ShoppingCategory`, `ShoppingProduct`, `ShoppingBranch`, `ShoppingBranchProduct`, `ShoppingOrder`, `ShoppingOrderItem`, `ShoppingAssignment`, `ShoppingApproval`, `ShoppingReceipt`, `ShoppingTransaction`, `ShoppingFloat`, `ParcelOrder`, `GoPricingPolicy`, `GoLogisticsDelivery`, `GoVerificationCode`, and `GoAuditEvent`. Customers, admins, wallets, payment attempts, refunds, and transactions reuse the existing platform models. Go orders do not use restaurant `VendorOrder` records.

The API is mounted at `/api/go`. It owns order state, pricing quotes, Paystack verification, customer approvals, wallet refunds, company float accounting, handoff codes, and source-order identity. It sends ready Shop/Send deliveries to Samka using the existing source-delivery API. The rider workflow remains in Samka Logistics.

## Customer API

All paths marked **auth** require the existing MelaChow customer bearer token. Order and payment references are scoped to the authenticated customer.

| Method and path | Purpose |
| --- | --- |
| `GET /api/go/shop/categories` | Active catalogue categories |
| `GET /api/go/shop/products?q=&categoryId=&branchId=&limit=&cursor=` | Active products and branch offers |
| `POST /api/go/shop/orders` **auth** | Create a mixed catalogue/custom order; requires an idempotency key |
| `GET /api/go/shop/orders` **auth** | Customer Shop history |
| `GET /api/go/shop/orders/:orderId` **auth** | Shop detail and approval requests |
| `POST /api/go/shop/orders/:orderId/payment` **auth** | Initialize Paystack checkout |
| `POST /api/go/shop/payments/:reference/verify` **auth** | Verify Shop payment |
| `POST /api/go/payments/:reference/verify` **auth** | Shared payment-return verification used by the customer app; returns `isGo: false` for non-Go attempts |
| `POST /api/go/shop/approvals/:approvalId/respond` **auth** | Approve or reject a proposed item change; an over-budget approval returns a Paystack checkout first |
| `POST /api/go/shop/orders/:orderId/delivery-code` **auth** | Issue/reissue the customer's time-limited delivery code after rider assignment |
| `POST /api/go/shop/orders/:orderId/cancel` **auth** | Cancel before dispatch, subject to reconciliation guards |
| `GET /api/go/send/policy` | Current parcel restrictions and limits |
| `POST /api/go/send/quote` | Validate parcel and return the server-calculated quote |
| `POST /api/go/send/orders` **auth** | Create a Send request from a valid quote payload |
| `GET /api/go/send/orders` **auth** | Customer Send history |
| `GET /api/go/send/orders/:orderId` **auth** | Send detail |
| `POST /api/go/send/orders/:orderId/payment` **auth** | Initialize Paystack checkout |
| `POST /api/go/send/payments/:reference/verify` **auth** | Verify Send payment |
| `POST /api/go/send/orders/:orderId/delivery-code` **auth** | Issue/reissue the customer's time-limited delivery code after rider assignment |
| `POST /api/go/send/orders/:orderId/cancel` **auth** | Cancel before dispatch, subject to payment and rider-custody guards |

Money values exchanged with Go endpoints are in **kobo** unless a field explicitly says otherwise. Clients display the returned quote and must not calculate or submit authoritative prices.

## Operations and permissions

Operations paths use `/api/go/operations`; Agent workspace paths use `/api/go/agent`. Both use existing admin authentication. Route-level permissions are enforced by the API.

| Role | Go access |
| --- | --- |
| `agent` | View assigned orders, accept assignments, update item availability/prices, upload receipts, complete shopping, view assigned pickup codes, and view assigned float/reconciliation |
| `admin` (Operations) | Agent actions plus assignment/reassignment, receipt review, float allocation, branch/product/category/pricing and Agent management |
| `finance-admin` | View orders and receipts, view/manage reconciliation and float records; cannot perform Agent item updates or allocate float |
| `super-admin` | All Go permissions |
| Customer | Own order endpoints only; never receives the Agent pickup code |

Core endpoints:

| Method and path | Required permission |
| --- | --- |
| `GET /api/go/operations/orders` | `shopping.orders.view` |
| `GET /api/go/operations/delivery-issues` | `shopping.delivery-issues.resolve` |
| `POST /api/go/operations/delivery-issues/:service/:orderId/resolve` | `shopping.delivery-issues.resolve` |
| `POST /api/go/operations/orders/:orderId/assign` | `shopping.orders.assign` |
| `POST /api/go/operations/orders/:orderId/float` | `shopping.float.allocate` |
| `GET/POST/PATCH /api/go/operations/branches...` | `shopping.branches.manage` |
| `GET/POST/PATCH /api/go/operations/categories...` | `shopping.products.manage` |
| `GET/POST/PATCH /api/go/operations/products...` and `PUT .../branches/:branchId/products/:productId` | `shopping.products.manage` |
| `GET/PUT /api/go/operations/agents...` | `shopping.agents.manage` |
| `GET/PUT /api/go/operations/pricing...` | `shopping.branches.manage` |
| `GET /api/go/agent/orders` | `shopping.orders.view` |
| `POST /api/go/agent/orders/:orderId/accept` and `/complete` | `shopping.orders.process` |
| `PATCH /api/go/agent/orders/:orderId/items/:itemId` | `shopping.items.update` |
| `POST /api/go/agent/orders/:orderId/receipts` (multipart image, max 5 MB) | `shopping.receipts.upload` |
| `POST /api/go/agent/orders/:orderId/pickup-code` | `shopping.pickup-code.view` |

## Shop order and money lifecycle

1. Operations creates a branch, category and products, then sets a branch-specific price and availability. Catalogue availability is `available`, `limited` (confirmation required), or `unavailable`; catalogue entries do not represent guaranteed stock.
2. Customer submits a single order containing catalogue and custom-request items. The server selects a serving branch and calculates the shopping authorization, service fee and delivery quote.
3. Paystack verification marks the order paid and records separate budget escrow and fee ledger entries. The shopping budget is not platform revenue.
4. Operations assigns an active Agent. Operations allocates a company float equal to the authorized budget. The Agent accepts and records actual availability, quantities and prices.
5. Changes requiring customer consent create an approval request. If the revised spend exceeds the existing authorization, the customer pays the additional amount before the API applies the approval and increases the assigned Agent's float allocation. Other pending item approvals must be resolved first.
6. Agent uploads receipt images and purchase amounts. Completion requires every item to have actual purchase details, receipt totals to match the item totals, and actual spend to stay within the authorized budget and allocated float.
7. On completion, the API reconciles float and returns unused company float to the company ledger. Any unused customer-authorized budget is credited to the customer's MelaChow wallet with refund and audit records.
8. A ready, paid order is queued to Samka. Duplicate source orders are prevented by the unique source-order mapping and dispatch claim. Transient failures are retried; terminal failures remain visible for operations review.

## Send policy and cancellation

Send validates sender/recipient names and phones, pickup/drop-off addresses and coordinates, parcel description, weight, dimensions/size, restriction-policy version, and customer acceptance. Pricing and restrictions come from the `SEND` `GoPricingPolicy`; operations must configure and verify that policy before enabling Send checkout.

Customer cancellation is supported before Samka dispatch starts. An active payment, active top-up, dispatch claim, assigned Samka delivery, or rider custody blocks self-service cancellation. For a paid Shop order, receipt totals and recorded item spend must reconcile before the API calculates a wallet refund; verified spend is retained and unused paid funds are refunded. For Send before dispatch, the quoted total is refunded to the wallet. After dispatch begins, customers must contact support so rider fees, returns and any refund can be reconciled. This API does not automatically refund a failed in-progress Samka delivery.

## Pickup, delivery and callbacks

The API stores only a salted/peppered hash of each six-digit Go code. Codes expire after 30 minutes, have a bounded attempt count, and are scoped to the source order, code type and assigned rider. Agent pickup codes are available only through the assigned Agent/authorized Operations endpoint. Customers can request their delivery code after a rider is assigned.

Samka calls the existing signed integration endpoints under `/api/integrations/logistics`:

- `POST /deliveries/validate-pickup`
- `POST /deliveries/request-completion-code`
- `POST /deliveries/validate-completion`
- `POST /callbacks`

Requests are raw JSON signed with `X-Logistics-Timestamp` and `X-Logistics-Signature` (HMAC-SHA256 over `<timestamp>.<raw-body>`), using a five-minute timestamp window. The pickup/delivery validators bind the code to the assigned rider and mapped external delivery. They only reserve validation; the API changes the order to `picked_up` or `delivered` after the corresponding signed Samka callback commits that status. Callback event IDs are idempotent.

## Configuration and rollout

Configure `DATABASE_URL`, `PAYSTACK_SECRET_KEY`, `CALL_BACK_URL`, `SAMKA_LOGISTICS_BASE_URL`, `SAMKA_LOGISTICS_SOURCE_KEY`, and `SAMKA_LOGISTICS_CALLBACK_SIGNING_SECRET` in the deployment secret store. Set `DELIVERY_PROVIDER=samka` to enable the scheduled Go dispatch and reconciliation worker. The Logistics source-product callback URL must point to the API's signed `/api/integrations/logistics/callbacks` endpoint, and both services must use the same callback signing secret. `GO_VERIFICATION_PEPPER` can be set to a dedicated high-entropy secret; if absent, code hashing falls back to the Samka signing secret. Never put production secrets in source control. Configure branch, Shop and Send pricing policies, restrictions, active Agents, and Samka source-key/callback settings before pilot traffic.

Apply committed migrations from the API release job using `npx prisma migrate deploy` with the staging `DATABASE_URL`; this includes `20261204120000_melachow_go_domains`, `20261204150000_go_verification_dispatch`, and `20261204170000_go_delivery_issue_resolution`. Confirm the release job reports all migrations applied before starting the new API code. For local verification, `npx prisma validate` requires a syntactically valid `DATABASE_URL` but does not connect to that database. Targeted Go tests: `SKIP_MONGO=true npm test -- --runInBand tests/go`.

### Staging pilot checks

1. Confirm API and Admin are deployed from their reviewed feature PRs, migrations are current, `DELIVERY_PROVIDER=samka`, and the staging Paystack and Samka credentials are configured. Use test payment credentials and non-production customer data.
2. In Admin, create or verify a Go branch, products, branch prices/availability, Shop and Send pricing policies, parcel restrictions, and an active Agent. Allocate company float for the Shop order.
3. Place a mixed catalogue/custom Shop order and a Send order. Verify quotes and totals, Paystack confirmation, customer order history, Admin assignments, and Agent order access.
4. For Shop, record an unavailable/price-change approval, approve it as the customer, upload matching receipts, complete shopping, and confirm the Samka job is created once.
5. For Send, verify Samka receives the source order ID/reference and distinct pickup/drop-off data. As the assigned rider, confirm pickup with the Agent code and delivery with the customer code; verify signed callbacks update the correct Go order.
6. Exercise one failed/cancelled delivery in staging. Confirm it appears in Admin Go Delivery Issues; for Send, verify return confirmation is unavailable until pickup and becomes available after failed delivery. Have Finance record a bounded wallet refund or close with no refund, then reconcile wallet, refund, transaction, and audit records.
7. Confirm an ordinary restaurant order still completes through the existing Samka path, and record the staging PR checks, callback results, order references, and any failed gate before enabling pilot traffic.

## Current operational limitation

After dispatch is claimed by Samka, customer self-cancellation is intentionally blocked. Samka cancellation/failure callbacks place Go orders in a failed-delivery or return-pending state and expose them in the Operations/Finance delivery-issues queue. Operations confirms physical returns for Send only after pickup is verified. Finance reviews reconciled Shop receipts and may credit an approved amount to the customer's wallet or close the issue without a refund; Send refunds are capped by the paid quote less prior refunds. Every resolution writes audit, refund, and ledger records within the database transaction. No automatic refund is issued merely because delivery failed. The added issue-resolution fields require applying the `20261204170000_go_delivery_issue_resolution` Prisma migration before deploying this API change.
