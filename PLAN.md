# VOLTA — Real-money UPI payment integration plan

## Goal and users
Extend the existing VOLTA platform with a production-ready UPI payment path for permitted non-gaming purchases, refunds and financial administration, for signed-in customers and VOLTA finance/admin staff. Working means an order can be created against a configured Cashfree sandbox account, verified only server-side, recorded in Postgres with balanced non-gaming ledger entries, refunded to the original method after independent admin review, and that live processing stays locked until credentials and deployment checks are explicitly approved.

## Scope
In scope:
- Cashfree Payments (India) adapter: order creation, UPI QR and UPI intent/link, server-side verification, signed and timestamped webhook verification, duplicate protection, failed/expired handling, refunds and refund status tracking, receipts.
- Separate non-gaming payment tables and ledger in INR (never connected to gaming wallets, stakes, winnings or the gaming journal).
- Database-enforced minimums: ₹1 in sandbox, ₹500 in live; live writes require an explicit database session approval plus server env gate.
- Customer wallet sections: Add Money, Payment Methods, Transaction History, Payment Status, Refund Requests, Account Balance.
- Admin Financial Management: provider status (no secrets), enable/disable processing, sandbox/live indicator, transactions, refund/payout management, failed transactions, webhook logs, daily reconciliation, audit history.
- Security: server auth and staff roles, origin/CSRF check from existing Netlify entry, rate limits, idempotency keys, RLS, audit log, encrypted bank data untouched, no client-supplied credit.
- Tests for policy, signature/verification, idempotency, refund rules, and a real local PostgreSQL/API exercise; `npm test` and `npm run build`.

Out of scope now:
- Enabling live payments, connecting a real provider account, cash-outs of gaming credits/deposits/winnings, or changing existing games/sandbox gateway flows.
- Deployed Netlify Identity/provider end-to-end verification (blocked until credentials and deployment are approved).
- YouPI-PG integration (assessed and kept isolated; not a production processor).

## YouPI-PG assessment (read-only)
Repository `youpi-pg/YouPI-PG` is a self-hosted UPI automation stack (bank SMS/notification observers, Gmail/WhatsApp parsing, device/Android gateway, SQLite/Postgres, own order matching and manual-claim review). Its README itself warns that browser callbacks, screenshots, SMS parsing and its own status are not conclusive proof of payment. It does not present itself as a PCI/RBI-authorised PSP or provide signed provider webhooks; settlement depends on unreliable side channels and unattended bank/consumer apps violate app-store/bank terms. Compatibility with VOLTA's signed-webhook, server-verified, replay-safe model is poor. Decision: do not connect it to production; use only isolated, read-only assessment until independent legal/security verification exists.

## Architecture
- Stack preserved: Vite frontend, Netlify Functions/Express API, PostgreSQL + Drizzle, Netlify Identity.
- Provider: Cashfree Payments PG API (`https://sandbox.cashfree.com/pg` / `https://api.cashfree.com/pg`), credentials from Netlify env (`CASHFREE_CLIENT_ID`/`CASHFREE_APP_ID`, `CASHFREE_CLIENT_SECRET`/`CASHFREE_SECRET_KEY`, optional `CASHFREE_WEBHOOK_SECRET`, `CASHFREE_ENV`, `CASHFREE_API_VERSION`). Live is additionally gated by `VOLTA_LIVE_PAYMENTS_ENABLED=true` and `payment_settings.live_processing_enabled=true`; default is locked.
- Data model: `payment_settings`, `payment_orders`, `payment_refunds`, `payment_payouts`, `payment_ledger` (balanced non-gaming customer balance vs provider clearing, append-only), `payment_receipts`, `payment_webhook_events`. All RLS-protected; new tables do not touch `wallets`/`journal` and cannot credit gameplay.
- API (Express in `server/api.ts`, raw webhook route registered before JSON parser):
  - `GET /api/payments/upi/wallet`, `POST /api/payments/upi/orders`, `GET /api/payments/upi/orders/:id`, `POST /api/payments/upi/orders/:id/verify`, `POST /api/payments/upi/orders/:id/refund-requests`, `GET /api/payments/upi/receipts/:orderId`.
  - `POST /api/payments/provider/webhook` (Cashfree signature + timestamp, server re-verify before credit).
  - `GET /api/admin/finance`, `POST /api/admin/finance/settings`, `POST /api/admin/finance/refunds/:id/review`, `POST /api/admin/finance/refunds/:id/process`, `POST /api/admin/finance/reconcile`.
- Rule ownership: all money/status rules live server-side; client only displays responses and submits idempotent requests. External provider calls run outside DB transactions; ledger posts are balanced and unique per order/refund.
- UI: adds a Payments section to the existing My wallet dialog and a Financial Management tab to the existing admin console, keeping VOLTA branding and layout tokens.

## Risks and assumptions
- Cashfree sandbox credentials are not present here; sandbox/live order creation cannot be executed against the real provider in this run. Unit/API tests inject a fake HTTP transport only at the adapter boundary, while database/API tests use a real local PostgreSQL database.
- Provider API version defaults to `2023-08-01`; override via `CASHFREE_API_VERSION` if the merchant account requires a newer version.
- Refund requests are full/partial up to the paid amount, one active refund per order; payouts only go back through the original provider refund API, never to arbitrary destinations.
- `VOLTA_PUBLIC_URL` (https) is used for the provider return URL when set; otherwise order metadata omits return URL.
- Live payout/refund activation still requires provider credentials, webhook secret configuration and a verified test transaction.

## Phase 1: UPI payment vertical slice (all app code)
Goal: ship the complete, guarded UPI payment, refund and admin finance slice with database, API, wallet UI and admin UI.
- [x] Payment tables, migration, RLS, append-only/balance/live guards and settings seed.
- [x] Cashfree adapter, policy constants and webhook signature verification.
- [x] Order, verification, webhook, refund/payout, reconciliation and settings service plus API routes.
- [x] Customer wallet payment sections and admin Financial Management UI.
- [x] Regression/unit tests, local PostgreSQL/API end-to-end check, build and mobile preview check.
Acceptance: tests and build pass; with a local database a signed-in test user can create/verify a sandbox order through the API/UI path, duplicate webhooks and direct credit attempts do not double-credit, refund requests are admin-reviewed, and live processing reports locked.

## Phase 2: Approved live activation
Goal: enable verified live processing after external approvals.
- [ ] Configure Cashfree live credentials and webhook secret in Netlify environment.
- [ ] Run ₹1 sandbox and then approved small-value live acceptance, including failure, expiry, duplicate webhook, refund and reconciliation checks.
- [ ] Enable live processing via admin settings only after verification; test deployed mobile experience.
Acceptance: a live authorized provider transaction and refund are verified server-side and reflected in reconciliation.

## Phase 3: Optional isolated YouPI-PG evaluation
Goal: decide whether YouPI-PG has any compliant role.
- [ ] Independent legal/security review and authorization check; if approved, build a separate non-production adapter behind an explicit feature flag.
Acceptance: documented go/no-go with no production connection unless approved.
