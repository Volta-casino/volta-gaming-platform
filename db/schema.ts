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
