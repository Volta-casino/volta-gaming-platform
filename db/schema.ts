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

const rewardAdmin = sql`current_setting('volta.scope', true) = 'rewards-admin'`;
const rewardPlayer = sql`current_setting('volta.scope', true) = 'rewards-player'`;
const rewardMode = sql`mode::text = current_setting('volta.reward_mode', true) and ${actor} is not null`;
const rewardReader = sql`${rewardMode} and (${rewardAdmin} or ${rewardPlayer})`;
const rewardOperator = sql`${rewardMode} and ${rewardAdmin}`;
const rewardOwner = sql`${rewardMode} and (${rewardAdmin} or (${rewardPlayer} and user_id = ${actor}))`;

export const rewardItems = pgTable.withRLS('reward_items', {
  id:uuid().defaultRandom().primaryKey(), mode:mode(), title:text().notNull(), supplier:text().notNull(), cost:integer().notNull(), createdAt:created(),
}, table => [check('reward_cost_bounds',sql`${table.cost} between 1 and 1000000`),
  pgPolicy('reward_items_read',{for:'select',using:rewardReader}), pgPolicy('reward_items_create',{for:'insert',withCheck:rewardOperator})]);

export const rewardStock = pgTable.withRLS('reward_stock', {
  id:uuid().defaultRandom().primaryKey(), mode:mode(), itemId:uuid('item_id').notNull().references(() => rewardItems.id),
  supplierRef:text('supplier_ref').notNull(), expiresAt:timestamp('expires_at',{withTimezone:true}).notNull(),
  reservedAt:timestamp('reserved_at',{withTimezone:true}), createdAt:created(),
}, table => [uniqueIndex('reward_stock_reference').on(table.mode,table.supplierRef), index('reward_stock_item_expiry').on(table.mode,table.itemId,table.expiresAt),
  pgPolicy('reward_stock_read',{for:'select',using:rewardReader}), pgPolicy('reward_stock_create',{for:'insert',withCheck:rewardOperator}),
  pgPolicy('reward_stock_reserve',{for:'update',using:rewardReader,withCheck:rewardReader})]);

export const redemptions = pgTable.withRLS('reward_redemptions', {
  id:uuid().defaultRandom().primaryKey(), mode:mode(), userId:owner().references(() => players.userId),
  itemId:uuid('item_id').notNull().references(() => rewardItems.id), stockId:uuid('stock_id').notNull().references(() => rewardStock.id),
  requestKey:uuid('request_key').notNull(), cost:integer().notNull(), status:text().notNull().default('requested'), approvalBy:uuid('approval_by'),
  fulfillmentRef:text('fulfillment_ref'), createdAt:created(), updatedAt:timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
}, table => [check('reward_redemption_cost',sql`${table.cost} between 1 and 1000000`),
  check('reward_redemption_state',sql`${table.status} in ('requested','approved','fulfilled','cancelled','expired')`),
  check('reward_redemption_proof',sql`(${table.status} not in ('approved','fulfilled') or ${table.approvalBy} is not null) and ((${table.status} = 'fulfilled') = (${table.fulfillmentRef} is not null))`),
  uniqueIndex('reward_request_once').on(table.mode,table.userId,table.requestKey),
  uniqueIndex('reward_stock_once').on(table.stockId).where(sql`${table.status} not in ('cancelled','expired')`),
  uniqueIndex('reward_fulfillment_once').on(table.mode,table.fulfillmentRef),
  index('reward_redemption_owner_time').on(table.mode,table.userId,table.createdAt),
  pgPolicy('reward_redemptions_read',{for:'select',using:rewardOwner}), pgPolicy('reward_redemptions_create',{for:'insert',withCheck:rewardOwner}),
  pgPolicy('reward_redemptions_change',{for:'update',using:rewardOwner,withCheck:rewardOwner})]);

export const rewardPoints = pgTable.withRLS('reward_points', {
  id:uuid().defaultRandom().primaryKey(), mode:mode(), userId:owner().references(() => players.userId),
  reference:text().notNull(), delta:integer().notNull(), createdAt:created(),
}, table => [check('reward_delta_bounds',sql`${table.delta} between -1000000 and 1000000 and ${table.delta} <> 0`),
  uniqueIndex('reward_points_reference').on(table.mode,table.userId,table.reference),
  pgPolicy('reward_points_read',{for:'select',using:rewardOwner}), pgPolicy('reward_points_post',{for:'insert',withCheck:rewardOwner})]);
