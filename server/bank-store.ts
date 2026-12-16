import { randomUUID } from 'node:crypto';
import { and, count, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { bankAccounts, bankRateLimits, bankVerifications } from '../db/schema.ts';
import { bankAAD, encryptionKey, sealBankDetails, validateBankDetails } from './banking.ts';
import { fail, uuid, type Mode } from './engine.ts';
import { audit, profile, scope } from './store.ts';
import type { Principal } from './security.ts';

const summary = {id:bankAccounts.id, method:bankAccounts.method, label:bankAccounts.label, mask:bankAccounts.mask,
  revision:bankAccounts.revision, primary:bankAccounts.primary, requestedAt:bankVerifications.createdAt};
const accountRevision = and(eq(bankAccounts.id, bankVerifications.accountId), eq(bankAccounts.revision, bankVerifications.revision));
const bankScope = (admin: boolean) => admin ? 'bank-admin' : 'bank-player';
const ownerFilter = (owner: string | null, mode: Mode) => and(eq(bankAccounts.mode, mode), owner ? eq(bankAccounts.ownerId, owner) : isNull(bankAccounts.ownerId));

export function listBankAccounts(actor: Principal, admin: boolean, mode: Mode) {
  return scope(actor, bankScope(admin), async tx => {
    const accounts = await tx.select(summary).from(bankAccounts).leftJoin(bankVerifications, accountRevision)
      .where(ownerFilter(admin ? null : actor.id, mode)).orderBy(desc(bankAccounts.primary), desc(bankAccounts.createdAt)).limit(12);
    const playerAccounts = admin ? await tx.select({...summary, ownerId:bankAccounts.ownerId}).from(bankAccounts).leftJoin(bankVerifications, accountRevision)
      .where(and(eq(bankAccounts.mode, mode), isNotNull(bankAccounts.ownerId))).orderBy(desc(bankAccounts.createdAt)).limit(75) : [];
    return {mode, accounts, playerAccounts, encryptionReady:Boolean(encryptionKey()), verificationAvailable:false, settlementEnabled:false};
  }, mode);
}

export async function changeBankAccount(actor: Principal, admin: boolean, mode: Mode, input: Record<string, unknown>) {
  const access = bankScope(admin);
  const bucket = Math.floor(Date.now() / 600000);
  const accepted = await scope(actor, access, tx => tx.insert(bankRateLimits).values({actorId:actor.id, bucket, attempts:1}).onConflictDoUpdate({
    target:bankRateLimits.actorId,
    set:{bucket, attempts:sql`case when ${bankRateLimits.bucket} = ${bucket} then ${bankRateLimits.attempts} + 1 else 1 end`},
    setWhere:sql`${bankRateLimits.bucket} < ${bucket} or (${bankRateLimits.bucket} = ${bucket} and ${bankRateLimits.attempts} < 12)`,
  }).returning({actorId:bankRateLimits.actorId}));
  if (!accepted.length) return fail(429, 'Too many bank account changes. Try again in a few minutes.');

  const owner = admin ? null : actor.id;
  const action = input.action;
  if (action !== 'add' && action !== 'edit' && action !== 'remove' && action !== 'primary' && action !== 'verify') return fail(400, 'Unknown banking action.');
  if (!admin && action === 'primary') return fail(403, 'Primary settlement accounts are for administrators only.');
  const details = action === 'add' || action === 'edit' ? validateBankDetails(input, admin) : null;
  const key = details ? encryptionKey() : null;
  if (details && !key) return fail(503, 'Encrypted account storage is not configured. No details were saved.');
  const id = action === 'add' ? randomUUID() : uuid(input.id);

  return scope(actor, access, async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${mode}:${owner ?? 'volta-settlement'}`}, 0))`);
    if (!admin && action !== 'remove' && (await profile(tx, actor)).suspended) return fail(403, 'This account is restricted.');
    const match = and(eq(bankAccounts.id, id), ownerFilter(owner, mode));
    if (action === 'add' && details && key) {
      const [total] = await tx.select({value:count()}).from(bankAccounts).where(ownerFilter(owner, mode));
      if (total.value >= 12) return fail(409, 'Remove an account before adding another.');
      await tx.insert(bankAccounts).values({id, mode, ownerId:owner, method:details.method, label:details.label, mask:details.mask,
        envelope:sealBankDetails(details.details, key, bankAAD(id, owner, details.method, 1, mode))});
    } else {
      const [account] = await tx.select({revision:bankAccounts.revision, primary:bankAccounts.primary}).from(bankAccounts).where(match);
      if (!account) return fail(404, 'Bank account not found.');
      if (input.revision !== account.revision) return fail(409, 'This account changed. Refresh and try again.');
      if (action === 'edit' && details && key) {
        const revision = account.revision + 1;
        await tx.update(bankAccounts).set({method:details.method, label:details.label, mask:details.mask, revision,
          envelope:sealBankDetails(details.details, key, bankAAD(id, owner, details.method, revision, mode))}).where(match);
      } else if (action === 'remove') {
        await tx.delete(bankAccounts).where(match);
      } else if (action === 'primary') {
        if (account.primary) return {id};
        await tx.update(bankAccounts).set({primary:false}).where(and(ownerFilter(owner, mode), eq(bankAccounts.primary,true)));
        await tx.update(bankAccounts).set({primary:true}).where(match);
      } else if (action === 'verify') {
        const [request] = await tx.insert(bankVerifications).values({accountId:id, revision:account.revision, requestedBy:actor.id})
          .onConflictDoNothing().returning({id:bankVerifications.accountId});
        if (!request) return {id};
      }
    }
    await audit(tx, actor, mode, `bank_account_${action}`, id, {scope:admin?'settlement':'player'});
    return {id};
  }, mode);
}
