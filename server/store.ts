import { and, count, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { auditLog, gameConfig, journal, payments, players, rounds, wallets } from '../db/schema.ts';
import { catalogue } from '../src/catalogue.js';
import { amountCents, commitment, fail, generateSeed, requireSandbox, resolveRound, uuid, type Mode } from './engine.ts';
import type { Principal } from './security.ts';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type Payment = typeof payments.$inferSelect;

export async function scope<T>(actor: Principal | null, access: 'player' | 'staff' | 'provider' | 'bank-admin' | 'bank-player' | 'rewards-admin' | 'rewards-player', work: (tx: Tx) => Promise<T>, mode?: Mode): Promise<T> {
  return db.transaction(async tx => {
    await tx.execute(sql`select set_config('volta.actor', ${actor?.id ?? ''}, true), set_config('volta.scope', ${access}, true)`);
    if (mode) await tx.execute(sql`select set_config(${access.startsWith('rewards-') ? 'volta.reward_mode' : 'volta.bank_mode'}, ${mode}, true)`);
    return work(tx);
  });
}

export async function profile(tx: Tx, actor: Principal, lock = false) {
  await tx.insert(players).values({userId: actor.id, email: actor.email}).onConflictDoNothing();
  const select = tx.select().from(players).where(eq(players.userId, actor.id));
  const [player] = await (lock ? select.for('update') : select);
  return player;
}

export async function active(tx: Tx, actor: Principal, mode: Mode) {
  requireSandbox(mode);
  const player = await profile(tx, actor, true);
  if (player.suspended) fail(403, 'This account is restricted.');
  return player;
}

export async function wallet(tx: Tx, owner: string, mode: Mode) {
  const [balance] = await tx.select({available: wallets.available, pending: wallets.pending}).from(wallets)
    .where(and(eq(wallets.userId, owner), eq(wallets.mode, mode)));
  return balance ?? {available: 0, pending: 0};
}

export async function post(tx: Tx, owner: string, mode: Mode, reference: string, kind: string, available: number, pending: number) {
  if (![available,pending,available+pending].every(Number.isSafeInteger)) return fail(400, 'Ledger postings require exact integer amounts.');
  await tx.insert(wallets).values({userId: owner, mode}).onConflictDoNothing();
  const [entry] = await tx.insert(journal).values({userId: owner, mode, reference, kind, available, pending, house: -available-pending})
    .onConflictDoNothing().returning({id: journal.id});
  if (!entry) {
    const [existing] = await tx.select().from(journal).where(and(eq(journal.userId,owner),eq(journal.mode,mode),eq(journal.reference,reference)));
    if (!existing || existing.kind !== kind || existing.available !== available || existing.pending !== pending) return fail(409, 'Ledger reference already has different details.');
    return false;
  }
  const [changed] = await tx.update(wallets).set({available: sql`${wallets.available} + ${available}`, pending: sql`${wallets.pending} + ${pending}`})
    .where(and(eq(wallets.userId, owner), eq(wallets.mode, mode), sql`${wallets.available} + ${available} >= 0`, sql`${wallets.pending} + ${pending} >= 0`))
    .returning({owner: wallets.userId});
  if (!changed) fail(409, 'The wallet cannot cover this amount.');
  return true;
}

export async function audit(tx: Tx, actor: Principal | null, mode: Mode, action: string, target: string, detail: object) {
  await tx.insert(auditLog).values({actor: actor?.id, mode, action, target, detail});
}

export function paymentView(row: Payment) {
  const { id, kind, mode, amount, status, currency, providerId, checkout, parentId, createdAt, updatedAt, reviewedBy } = row;
  return {id, kind, mode, amount, status, currency, providerId, checkout, parentId, createdAt, updatedAt, reviewedBy};
}

export async function readWallet(tx: Tx, actor: Principal, mode: Mode) {
  await profile(tx, actor);
  const [balance, entries, requests] = await Promise.all([
    wallet(tx, actor.id, mode),
    tx.select().from(journal).where(and(eq(journal.userId, actor.id), eq(journal.mode, mode))).orderBy(desc(journal.createdAt)).limit(50),
    tx.select().from(payments).where(and(eq(payments.userId, actor.id), eq(payments.mode, mode))).orderBy(desc(payments.createdAt)).limit(50),
  ]);
  const [incoming] = await tx.select({total: sql<string>`coalesce(sum(${payments.amount}), 0)::text`}).from(payments)
    .where(and(eq(payments.userId,actor.id),eq(payments.mode,mode),eq(payments.kind,'deposit'),sql`${payments.status} in ('requested','pending')`));
  return {...balance, incoming:Number(incoming.total), mode, entries, payments: requests.map(paymentView)};
}

export async function createCommitment(tx: Tx, actor: Principal, mode: Mode, gameId: unknown) {
  await active(tx, actor, mode);
  if (typeof gameId !== 'string' || !catalogue.some(game => game.id === gameId)) return fail(404, 'Game not found.');
  const [config] = await tx.select().from(gameConfig).where(and(eq(gameConfig.mode, mode), eq(gameConfig.game, gameId)));
  if (config && !config.enabled) fail(409, 'This game is temporarily paused.');
  const [recent] = await tx.select({count: count()}).from(rounds).where(and(eq(rounds.userId, actor.id), eq(rounds.mode, mode), gte(rounds.createdAt, new Date(Date.now() - 60000))));
  if (recent.count >= 20) fail(429, 'Too many rounds. Try again in a minute.');
  const seed = generateSeed();
  const [row] = await tx.insert(rounds).values({userId: actor.id, mode, game: gameId, serverSeed: seed, commitment: commitment(seed)})
    .returning({id: rounds.id, commitment: rounds.commitment, game: rounds.game, createdAt: rounds.createdAt});
  return row;
}

export function roundView(row: typeof rounds.$inferSelect) {
  const {id, game, commitment, stake, payout, clientSeed, selection, outcome, ruleset, settledAt, createdAt} = row;
  return {id, game, commitment, stake, payout, clientSeed, selection, outcome, ruleset, settledAt, createdAt, serverSeed: settledAt ? row.serverSeed : null};
}

export async function settleRound(tx: Tx, actor: Principal, mode: Mode, body: Record<string, unknown>) {
  await active(tx, actor, mode);
  const id = uuid(body.id);
  const [row] = await tx.select().from(rounds).where(and(eq(rounds.id, id), eq(rounds.userId, actor.id), eq(rounds.mode, mode))).for('update');
  if (!row) return fail(404, 'Round not found.');
  if (row.settledAt) {
    if (row.stake !== body.stake || row.selection !== body.selection || row.clientSeed !== body.clientSeed) fail(409, 'This commitment already settled with different inputs.');
    return roundView(row);
  }
  if (Date.now() - row.createdAt.getTime() > 15 * 60_000) fail(409, 'Round commitment expired. Open the game again.');
  const [config] = await tx.select().from(gameConfig).where(and(eq(gameConfig.mode, mode), eq(gameConfig.game, row.game)));
  if (config && !config.enabled) fail(409, 'This game is temporarily paused.');
  const stake = amountCents(body.stake, config?.maximum ?? 10000);
  if (typeof body.selection !== 'string' || typeof body.clientSeed !== 'string') return fail(400, 'A selection and client seed are required.');
  const outcome = resolveRound(row.game, body.selection, stake, row.serverSeed, body.clientSeed, id);
  await post(tx, actor.id, mode, `${id}:stake`, 'game_entry', -stake, 0);
  if (outcome.payout) await post(tx, actor.id, mode, `${id}:payout`, 'game_payout', outcome.payout, 0);
  const [settled] = await tx.update(rounds).set({stake, payout: outcome.payout, selection: body.selection, clientSeed: body.clientSeed, outcome, settledAt: new Date()})
    .where(eq(rounds.id, id)).returning();
  return roundView(settled);
}

export async function roundHistory(tx: Tx, owner: string, mode: Mode) {
  return (await tx.select().from(rounds).where(and(eq(rounds.userId, owner), eq(rounds.mode, mode), sql`not (${isNull(rounds.settledAt)})`))
    .orderBy(desc(rounds.settledAt)).limit(50)).map(roundView);
}

export async function ledgerReport(tx: Tx, mode: Mode) {
  const [totals] = await tx.select({
    available: sql<string>`coalesce(sum(${journal.available}), 0)::text`, pending: sql<string>`coalesce(sum(${journal.pending}), 0)::text`,
    clearing: sql<string>`coalesce(sum(${journal.house}), 0)::text`, entries: count(),
  }).from(journal).where(eq(journal.mode, mode));
  const [control] = await tx.select({available: sql<string>`coalesce(sum(${wallets.available}), 0)::text`, pending: sql<string>`coalesce(sum(${wallets.pending}), 0)::text`})
    .from(wallets).where(eq(wallets.mode, mode));
  const [mismatches] = await tx.execute(sql`select count(*)::text as total from wallets w full join (
    select user_id, mode, sum(available) available, sum(pending) pending from journal where mode = ${mode} group by user_id, mode
  ) j on w.user_id = j.user_id and w.mode = j.mode where coalesce(w.mode, j.mode) = ${mode}
    and (w.user_id is null or w.available <> coalesce(j.available, 0) or w.pending <> coalesce(j.pending, 0))`).then(result => result.rows);
  return { ...totals, balanced: totals.available === control.available && totals.pending === control.pending && mismatches?.total === '0' };
}
