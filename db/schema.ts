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

const payOwner = sql`${sql.identifier('user_id')} = ${actor}`;
const payReader = (name: string) => pgPolicy(`${name}_read`, {for:'select', using:sql`${payOwner} or ${staff}`});
const payStaff = (name: string) => pgPolicy(`${name}_staff`, {using:staff, withCheck:staff});
const signedIn = sql`${actor} is not null`;

export const payAccounts = pgTable.withRLS('pay_accounts', {
  userId: owner().primaryKey().references(() => players.userId),
  currency: text().notNull().default('INR'), createdAt: created(),
}, table => [check('pay_accounts_inr_only', sql`${table.currency} = 'INR'`), payReader('pay_accounts'),
  pgPolicy('pay_accounts_create', {for:'insert', withCheck:payOwner})]);

export const rewardCatalogue = pgTable.withRLS('reward_catalogue', {
  id: uuid().defaultRandom().primaryKey(), title: text().notNull(), supplier: text().notNull(),
  cost: integer().notNull(), enabled: boolean().notNull().default(false), createdAt: created(),
}, table => [check('reward_cost_range', sql`${table.cost} between 1 and 1000000`), payStaff('reward_catalogue'),
  pgPolicy('reward_catalogue_active', {for:'select', using:sql`${signedIn} and ${table.enabled}`})]);

export const rewardInventory = pgTable.withRLS('reward_inventory', {
  id: uuid().defaultRandom().primaryKey(), itemId: uuid('item_id').notNull().references(() => rewardCatalogue.id),
  supplierReference: text('supplier_reference').notNull(), expiresAt: timestamp('expires_at', {withTimezone:true}).notNull(), createdAt: created(),
}, table => [payStaff('reward_inventory'), uniqueIndex('reward_inventory_source').on(table.itemId, table.supplierReference),
  index('reward_inventory_pick').on(table.itemId, table.expiresAt)]);

export const rewardRequests = pgTable.withRLS('reward_requests', {
  id: uuid().defaultRandom().primaryKey(), userId: owner().references(() => players.userId),
  itemId: uuid('item_id').notNull().references(() => rewardCatalogue.id), itemTitle: text('item_title').notNull(),
  cost: integer().notNull(), requestKey: uuid('request_key').notNull(), status: text().notNull().default('requested'),
  inventoryId: uuid('inventory_id').references(() => rewardInventory.id), deliveryReference: text('delivery_reference'),
  expiresAt: timestamp('expires_at', {withTimezone:true}).notNull(), createdAt: created(),
}, table => [payReader('reward_requests'), payStaff('reward_requests'),
  pgPolicy('reward_request_create', {for:'insert', withCheck:sql`${payOwner} and ${table.status} = 'requested'`}),
  pgPolicy('reward_request_cancel', {for:'update', using:sql`${payOwner} and ${table.status} = 'requested'`, withCheck:sql`${payOwner} and ${table.status} = 'cancelled'`}),
  uniqueIndex('reward_request_key').on(table.userId, table.requestKey), uniqueIndex('reward_reserved_unit').on(table.inventoryId),
  uniqueIndex('reward_delivery_reference').on(table.itemId, table.deliveryReference), index('reward_requests_user_time').on(table.userId, table.createdAt),
  check('reward_request_cost', sql`${table.cost} between 1 and 1000000`),
  check('reward_request_state', sql`(${table.status} in ('requested','cancelled','expired','rejected') and ${table.inventoryId} is null and ${table.deliveryReference} is null)
    or (${table.status} = 'approved' and ${table.inventoryId} is not null and ${table.deliveryReference} is null)
    or (${table.status} = 'delivery_recorded' and ${table.inventoryId} is not null and ${table.deliveryReference} is not null)`) ]);

export const rewardJournal = pgTable.withRLS('reward_journal', {
  id: uuid().defaultRandom().primaryKey(), userId: owner().references(() => players.userId),
  reference: text().notNull(), kind: text().notNull(), delta: integer().notNull(), createdAt: created(),
}, table => [payReader('reward_journal'), pgPolicy('reward_journal_post', {for:'insert', withCheck:sql`${staff} or (${payOwner} and ${table.kind} in ('reservation','release'))`}),
  uniqueIndex('reward_journal_reference').on(table.userId, table.reference), index('reward_journal_user_time').on(table.userId, table.createdAt),
  check('reward_journal_delta', sql`(${table.kind} in ('achievement','release') and ${table.delta} between 1 and 1000000)
    or (${table.kind} = 'reservation' and ${table.delta} between -1000000 and -1)`) ]);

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
