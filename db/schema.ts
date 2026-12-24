import { sql } from 'drizzle-orm';
import { bigint, boolean, check, index, integer, jsonb, pgEnum, pgPolicy, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const modes = pgEnum('volta_mode', ['sandbox', 'live']);
export const paymentKinds = pgEnum('volta_payment_kind', ['deposit', 'withdrawal', 'refund']);
export const paymentStates = pgEnum('volta_payment_state', ['requested', 'approved', 'pending', 'succeeded', 'failed', 'rejected']);
const created = () => timestamp('created_at', {withTimezone: true}).notNull().defaultNow();
const owner = () => uuid('user_id').notNull();
const mode = () => modes('mode').notNull();
const cents = (name: string) => bigint(name, {mode: 'number'}).notNull();
const actor = sql`nullif(current_setting('volta.actor', true), '')::uuid`;
const staff = sql`current_setting('volta.scope', true) = 'staff'`;
const system = sql`current_setting('volta.scope', true) = 'provider'`;
const protect = (table: string, column = 'user_id') => pgPolicy(`${table}_scope`, {
  using: sql`${sql.identifier(column)} = ${actor} or ${staff} or ${system}`,
  withCheck: sql`${sql.identifier(column)} = ${actor} or ${staff} or ${system}`,
});

export const players = pgTable.withRLS('players', {
  userId: owner().primaryKey(), email: text().notNull(), suspended: boolean().notNull().default(false),
  verification: text().notNull().default('not_verified'), birthDateVerified: boolean('age_verified').notNull().default(false),
  createdAt: created(),
}, () => [protect('players')]);

export const wallets = pgTable.withRLS('wallets', {
  userId: owner().references(() => players.userId), mode: mode(), available: cents('available').default(0), pending: cents('pending').default(0),
}, (table) => [primaryKey({columns: [table.userId, table.mode]}), check('wallet_nonnegative', sql`${table.available} between 0 and 1000000000000 and ${table.pending} between 0 and 1000000000000`), protect('wallets')]);

export const journal = pgTable.withRLS('journal', {
  id: uuid().defaultRandom().primaryKey(), userId: owner().references(() => players.userId), mode: mode(),
  reference: text().notNull(), kind: text().notNull(), available: cents('available'), pending: cents('pending'), house: cents('house'), createdAt: created(),
}, (table) => [uniqueIndex('journal_reference').on(table.userId, table.mode, table.reference), index('journal_mode_time').on(table.mode, table.createdAt),
  check('journal_balanced', sql`${table.available} + ${table.pending} + ${table.house} = 0`), protect('journal')]);

export const payments = pgTable.withRLS('payments', {
  id: uuid().defaultRandom().primaryKey(), userId: owner().references(() => players.userId), mode: mode(), amount: cents('amount'),
  currency: text().notNull().default('INR'), kind: paymentKinds('kind').notNull(), status: paymentStates('status').notNull().default('requested'), requestKey: uuid('request_key').notNull(),
  parentId: uuid('parent_id'), destination: text(), providerId: text('provider_id'), checkout: text(), requestedBy: uuid('requested_by'),
  reviewedBy: uuid('reviewed_by'), createdAt: created(), updatedAt: timestamp('updated_at', {withTimezone: true}).notNull().defaultNow(),
}, (table) => [uniqueIndex('payments_request').on(table.userId, table.mode, table.kind, table.requestKey),
  uniqueIndex('payments_provider').on(table.mode, table.providerId), uniqueIndex('payments_refund_once').on(table.parentId).where(sql`${table.kind} = 'refund' and ${table.status} not in ('failed', 'rejected')`),
  index('payments_mode_time').on(table.mode, table.createdAt), check('payments_amount', sql`${table.amount} > 0 and ((${table.mode} = 'sandbox' and ${table.currency} = 'USD') or (${table.mode} = 'live' and ${table.currency} = 'INR'))`), protect('payments')]);

export const webhookEvents = pgTable.withRLS('webhook_events', {
  mode: mode(), eventId: text('event_id').notNull(), paymentId: uuid('payment_id').notNull().references(() => payments.id), createdAt: created(),
}, (table) => [primaryKey({columns: [table.mode, table.eventId]}), pgPolicy('webhook_events_scope', {using: sql`${staff} or ${system}`, withCheck: sql`${system}`})]);

export const rounds = pgTable.withRLS('rounds', {
  id: uuid().defaultRandom().primaryKey(), userId: owner().references(() => players.userId), mode: mode(), game: text().notNull(),
  serverSeed: text('server_seed').notNull(), commitment: text().notNull(), clientSeed: text('client_seed'), stake: cents('stake').default(0),
  payout: cents('payout').default(0), selection: text(), outcome: jsonb('outcome'), ruleset: integer('ruleset').notNull().default(1),
  createdAt: created(), settledAt: timestamp('settled_at', {withTimezone: true}),
}, (table) => [index('rounds_user_time').on(table.userId, table.mode, table.createdAt), index('rounds_mode_time').on(table.mode, table.settledAt), protect('rounds')]);

export const gameConfig = pgTable.withRLS('game_config', {
  game: text().notNull(), mode: mode(), enabled: boolean().notNull(), maximum: cents('maximum'),
}, (table) => [primaryKey({columns: [table.game, table.mode]}), check('game_config_range', sql`${table.maximum} between 100 and 10000`),
  pgPolicy('game_config_read', {for: 'select', using: sql`true`}), pgPolicy('game_config_staff', {using: staff, withCheck: staff})]);

export const auditLog = pgTable.withRLS('audit_log', {
  id: uuid().defaultRandom().primaryKey(), actor: uuid(), mode: mode(), action: text().notNull(), target: text().notNull(), detail: jsonb('detail').notNull(), createdAt: created(),
}, (table) => [index('audit_time').on(table.mode, table.createdAt), pgPolicy('audit_staff_read', {for: 'select', using: staff}),
  pgPolicy('audit_append', {for: 'insert', withCheck: sql`${table.actor} = ${actor} or ${staff} or ${system}`})]);

const bankStaff = sql`current_setting('volta.scope', true) = 'bank-admin' and ${actor} is not null`;
const bankPlayer = sql`current_setting('volta.scope', true) = 'bank-player'`;

export const bankAccounts = pgTable.withRLS('bank_accounts', {
  id: uuid().primaryKey(), ownerId: uuid('owner_id'), mode: mode(), method: text().notNull(), label: text().notNull(), mask: text().notNull(),
  envelope: text().notNull(), revision: integer().notNull().default(1), primary: boolean('is_primary').notNull().default(false), createdAt: created(),
}, (table) => {
  const sameMode = sql`${table.mode}::text = current_setting('volta.bank_mode', true)`;
  const writable = sql`${sameMode} and ((${bankStaff} and ${table.ownerId} is null) or (${bankPlayer} and ${table.ownerId} = ${actor}))`;
  return [
    index('bank_accounts_owner').on(table.mode, table.ownerId),
    uniqueIndex('bank_accounts_primary').on(table.mode).where(sql`${table.primary}`),
    check('bank_accounts_method', sql`${table.method} in ('bank', 'upi') and (${table.ownerId} is not null or ${table.method} = 'bank')`),
    check('bank_accounts_primary_admin_bank', sql`not ${table.primary} or (${table.ownerId} is null and ${table.method} = 'bank')`),
    check('bank_accounts_revision', sql`${table.revision} > 0`),
    pgPolicy('bank_accounts_write', {using:writable, withCheck:writable}),
    pgPolicy('bank_accounts_admin_read', {for:'select', using:sql`${sameMode} and ${bankStaff}`}),
  ];
});

export const bankVerifications = pgTable.withRLS('bank_verifications', {
  accountId: uuid('account_id').notNull().references(() => bankAccounts.id, {onDelete:'cascade'}), revision: integer().notNull(), requestedBy: uuid('requested_by').notNull(), createdAt: created(),
}, (table) => [primaryKey({columns:[table.accountId, table.revision]}),
  pgPolicy('bank_verifications_read', {for:'select', using:sql`exists (select 1 from bank_accounts where id = ${table.accountId})`}),
  pgPolicy('bank_verifications_request', {for:'insert', withCheck:sql`${table.requestedBy} = ${actor} and exists (
    select 1 from bank_accounts where id = ${table.accountId} and bank_accounts.revision = ${table.revision} and
    ((${bankStaff} and owner_id is null) or (${bankPlayer} and owner_id = ${actor})))`}),
]);

export const bankRateLimits = pgTable.withRLS('bank_rate_limits', {
  actorId: uuid('actor_id').primaryKey(), bucket: integer().notNull(), attempts: integer().notNull(),
}, (table) => {
  const own = sql`${table.actorId} = ${actor} and (${bankStaff} or ${bankPlayer})`;
  return [check('bank_rate_limits_attempts', sql`${table.attempts} between 1 and 12`), pgPolicy('bank_rate_limits_own', {using:own, withCheck:own})];
});

export const upiOrderStates = pgEnum('volta_upi_order_state', ['created', 'pending', 'paid', 'failed', 'expired', 'refund_requested', 'refund_approved', 'partially_refunded', 'refunded', 'cancelled']);
export const upiRefundStates = pgEnum('volta_upi_refund_state', ['requested', 'approved', 'rejected', 'processing', 'succeeded', 'failed', 'cancelled']);
export const upiPayoutStates = pgEnum('volta_upi_payout_state', ['pending', 'processing', 'succeeded', 'failed', 'cancelled']);
const money = (name: string) => bigint(name, {mode: 'number'}).notNull();
const updated = () => timestamp('updated_at', {withTimezone: true}).notNull().defaultNow();
const serviceWrite = sql`${staff} or ${system}`;

export const paymentSettings = pgTable.withRLS('payment_settings', {
  id: integer().primaryKey().default(1), processingEnabled: boolean('processing_enabled').notNull().default(false),
  liveProcessingEnabled: boolean('live_processing_enabled').notNull().default(false), provider: text().notNull().default('cashfree'),
  updatedBy: uuid('updated_by'), updatedAt: updated(),
}, (table) => [check('payment_settings_singleton', sql`${table.id} = 1`), pgPolicy('payment_settings_read', {for: 'select', using: sql`true`}),
  pgPolicy('payment_settings_write', {using: staff, withCheck: staff})]);

export const paymentOrders = pgTable.withRLS('payment_orders', {
  id: uuid().defaultRandom().primaryKey(), userId: owner().references(() => players.userId), mode: mode(), purpose: text().notNull().default('non_gaming_purchase'),
  provider: text().notNull().default('cashfree'), providerOrderId: text('provider_order_id').notNull(), providerSessionId: text('provider_session_id'),
  amount: money('amount'), currency: text().notNull().default('INR'), status: upiOrderStates('status').notNull().default('created'), requestKey: uuid('request_key').notNull(),
  channel: text(), upiIntent: text('upi_intent'), qrImage: text('qr_image'), providerPaymentId: text('provider_payment_id'),
  expiresAt: timestamp('expires_at', {withTimezone: true}).notNull(), paidAt: timestamp('paid_at', {withTimezone: true}), failureReason: text('failure_reason'),
  createdAt: created(), updatedAt: updated(),
}, (table) => [uniqueIndex('payment_orders_request').on(table.userId, table.mode, table.requestKey),
  uniqueIndex('payment_orders_provider_order').on(table.mode, table.providerOrderId),
  uniqueIndex('payment_orders_provider_payment').on(table.mode, table.providerPaymentId).where(sql`${table.providerPaymentId} is not null`),
  index('payment_orders_user_time').on(table.userId, table.mode, table.createdAt), index('payment_orders_mode_status').on(table.mode, table.status, table.createdAt),
  check('payment_orders_purpose', sql`${table.purpose} = 'non_gaming_purchase'`), check('payment_orders_currency', sql`${table.currency} = 'INR'`),
  check('payment_orders_amount', sql`((${table.mode} = 'sandbox' and ${table.amount} between 100 and 10000000) or (${table.mode} = 'live' and ${table.amount} between 50000 and 10000000))`),
  check('payment_orders_channel', sql`${table.channel} is null or ${table.channel} in ('qrcode', 'intent')`), protect('payment_orders')]);

export const paymentRefunds = pgTable.withRLS('payment_refunds', {
  id: uuid().defaultRandom().primaryKey(), orderId: uuid('order_id').notNull().references(() => paymentOrders.id), userId: owner().references(() => players.userId),
  mode: mode(), amount: money('amount'), currency: text().notNull().default('INR'), status: upiRefundStates('status').notNull().default('requested'),
  reason: text().notNull(), requestKey: uuid('request_key').notNull(), reviewedBy: uuid('reviewed_by'), reviewedAt: timestamp('reviewed_at', {withTimezone: true}),
  merchantRefundId: text('merchant_refund_id'), providerRefundId: text('provider_refund_id'), providerStatus: text('provider_status'), failureReason: text('failure_reason'),
  createdAt: created(), updatedAt: updated(),
}, (table) => [uniqueIndex('payment_refunds_request').on(table.userId, table.mode, table.requestKey),
  uniqueIndex('payment_refunds_merchant').on(table.merchantRefundId).where(sql`${table.merchantRefundId} is not null`),
  uniqueIndex('payment_refunds_active').on(table.orderId).where(sql`${table.status} in ('requested', 'approved', 'processing', 'succeeded')`),
  index('payment_refunds_mode_status').on(table.mode, table.status, table.createdAt),
  check('payment_refunds_currency', sql`${table.currency} = 'INR'`), check('payment_refunds_amount', sql`${table.amount} between 1 and 10000000`),
  check('payment_refunds_reason', sql`length(${table.reason}) between 3 and 500`), protect('payment_refunds')]);

export const paymentPayouts = pgTable.withRLS('payment_payouts', {
  id: uuid().defaultRandom().primaryKey(), refundId: uuid('refund_id').notNull().references(() => paymentRefunds.id), orderId: uuid('order_id').notNull().references(() => paymentOrders.id),
  userId: owner().references(() => players.userId), mode: mode(), provider: text().notNull().default('cashfree'), merchantRefundId: text('merchant_refund_id').notNull(),
  providerRefundId: text('provider_refund_id'), amount: money('amount'), currency: text().notNull().default('INR'), status: upiPayoutStates('status').notNull().default('pending'),
  idempotencyKey: text('idempotency_key').notNull(), failureReason: text('failure_reason'), createdAt: created(), updatedAt: updated(), processedAt: timestamp('processed_at', {withTimezone: true}),
}, (table) => [uniqueIndex('payment_payouts_refund').on(table.refundId), uniqueIndex('payment_payouts_merchant').on(table.merchantRefundId),
  uniqueIndex('payment_payouts_idempotency').on(table.idempotencyKey), index('payment_payouts_mode_status').on(table.mode, table.status, table.createdAt),
  check('payment_payouts_currency', sql`${table.currency} = 'INR'`), check('payment_payouts_amount', sql`${table.amount} between 1 and 10000000`),
  pgPolicy('payment_payouts_read', {for: 'select', using: sql`${table.userId} = ${actor} or ${staff} or ${system}`}),
  pgPolicy('payment_payouts_write', {using: serviceWrite, withCheck: serviceWrite})]);

export const paymentLedger = pgTable.withRLS('payment_ledger', {
  id: uuid().defaultRandom().primaryKey(), userId: owner().references(() => players.userId), mode: mode(), orderId: uuid('order_id').notNull().references(() => paymentOrders.id),
  refundId: uuid('refund_id').references(() => paymentRefunds.id), reference: text().notNull(), kind: text().notNull(), available: money('available'), clearing: money('clearing'), createdAt: created(),
}, (table) => [uniqueIndex('payment_ledger_reference').on(table.userId, table.mode, table.reference), index('payment_ledger_user_time').on(table.userId, table.mode, table.createdAt),
  index('payment_ledger_mode_time').on(table.mode, table.createdAt), check('payment_ledger_balanced', sql`${table.available} + ${table.clearing} = 0 and ${table.available} <> 0`),
  check('payment_ledger_kind', sql`${table.kind} in ('non_gaming_payment', 'non_gaming_refund')`),
  pgPolicy('payment_ledger_read', {for: 'select', using: sql`${table.userId} = ${actor} or ${staff} or ${system}`}),
  pgPolicy('payment_ledger_append', {for: 'insert', withCheck: serviceWrite})]);

export const paymentReceipts = pgTable.withRLS('payment_receipts', {
  id: uuid().defaultRandom().primaryKey(), orderId: uuid('order_id').notNull().references(() => paymentOrders.id), userId: owner().references(() => players.userId),
  mode: mode(), receiptNo: text('receipt_no').notNull(), amount: money('amount'), currency: text().notNull().default('INR'),
  providerPaymentId: text('provider_payment_id').notNull(), paidAt: timestamp('paid_at', {withTimezone: true}).notNull(), createdAt: created(),
}, (table) => [uniqueIndex('payment_receipts_order').on(table.orderId), uniqueIndex('payment_receipts_number').on(table.receiptNo),
  index('payment_receipts_mode_time').on(table.mode, table.paidAt), check('payment_receipts_currency', sql`${table.currency} = 'INR'`),
  check('payment_receipts_amount', sql`${table.amount} between 100 and 10000000`),
  pgPolicy('payment_receipts_read', {for: 'select', using: sql`${table.userId} = ${actor} or ${staff} or ${system}`}),
  pgPolicy('payment_receipts_append', {for: 'insert', withCheck: serviceWrite})]);

export const paymentWebhookEvents = pgTable.withRLS('payment_webhook_events', {
  id: uuid().defaultRandom().primaryKey(), mode: mode(), provider: text().notNull().default('cashfree'), eventKey: text('event_key').notNull(), eventType: text('event_type').notNull(),
  providerOrderId: text('provider_order_id'), providerPaymentId: text('provider_payment_id'), signatureVerified: boolean('signature_verified').notNull().default(true),
  outcome: text().notNull(), summary: jsonb().notNull(), receivedAt: created(), processedAt: timestamp('processed_at', {withTimezone: true}),
}, (table) => [uniqueIndex('payment_webhook_events_key').on(table.provider, table.eventKey), index('payment_webhook_events_mode_time').on(table.mode, table.receivedAt),
  check('payment_webhook_events_outcome', sql`${table.outcome} in ('processed', 'ignored', 'failed')`),
  pgPolicy('payment_webhook_events_read', {for: 'select', using: sql`${staff} or ${system}`}),
  pgPolicy('payment_webhook_events_write', {using: serviceWrite, withCheck: serviceWrite})]);
