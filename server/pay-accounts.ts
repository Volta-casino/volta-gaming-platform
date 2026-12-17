import { desc, eq } from 'drizzle-orm';
import { payAccounts, players } from '../db/schema.ts';
import { fail } from './engine.ts';
import type { Principal } from './security.ts';
import { audit, profile, scope } from './store.ts';

export function readPayAccount(actor: Principal, open = false) {
  return scope(actor, 'player', async tx => {
    const player = await profile(tx, actor, open);
    if (open) {
      if (player.suspended) fail(403, 'This account is restricted.');
      const [created] = await tx.insert(payAccounts).values({userId:actor.id}).onConflictDoNothing().returning();
      if (created) await audit(tx, actor, 'live', 'pay_account_opened', actor.id, {currency:'INR'});
    }
    const [account] = await tx.select().from(payAccounts).where(eq(payAccounts.userId, actor.id));
    return {currency:'INR', availablePaise:0, pendingPaise:0, movementEnabled:false,
      status:player.suspended ? 'restricted' : account ? 'locked' : 'not_opened', openedAt:account?.createdAt ?? null};
  });
}

export function listPayAccounts(actor: Principal) {
  return scope(actor, 'staff', tx => tx.select({userId:payAccounts.userId, currency:payAccounts.currency,
    openedAt:payAccounts.createdAt, restricted:players.suspended}).from(payAccounts)
    .innerJoin(players, eq(players.userId, payAccounts.userId)).orderBy(desc(payAccounts.createdAt)).limit(75));
}
