import { and, asc, count, desc, eq, gt, gte, isNull, sql } from 'drizzle-orm';
import { players, redemptions, rewardItems, rewardPoints, rewardStock } from '../db/schema.ts';
import { fail, uuid, type Mode } from './engine.ts';
import type { Principal } from './security.ts';
import { audit, profile, scope, type Tx } from './store.ts';

type Redemption = typeof redemptions.$inferSelect;
type Actor = Principal;

function text(value: unknown, field: string, max = 100) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\u0000-\u001f\u007f]/.test(value)) return fail(400, `Enter a valid ${field}.`);
  return value.trim();
}

function reference(value: unknown) {
  const result = text(value,'reference');
  if (!/^[\w.:~-]+$/.test(result)) return fail(400,'Use an opaque identifier, not a gift-card code or URL.');
  return result;
}

export function pointAmount(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 1000000) return fail(400,'Use a whole number from 1 to 1,000,000 points.');
  return value;
}

export function rewardTransition(state: string, action: unknown, admin: boolean, expired: boolean) {
  if (action === 'expire' && expired && ['approved','requested'].includes(state)) return 'expired';
  if (action === 'cancel' && (state === 'requested' || (admin && state === 'approved'))) return 'cancelled';
  if (action === 'approve' && admin && !expired && state === 'requested') return 'approved';
  if (action === 'fulfill' && admin && !expired && state === 'approved') return 'fulfilled';
  return fail(409,'This action is not available for the redemption in its current state.');
}

async function lockOwner(tx: Tx, mode: Mode, owner: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`volta-rewards:${mode}:${owner}`}, 0))`);
}

async function points(tx: Tx, mode: Mode, owner: string) {
  const [row] = await tx.select({total:sql<string>`coalesce(sum(${rewardPoints.delta}),0)::text`}).from(rewardPoints)
    .where(and(eq(rewardPoints.mode,mode),eq(rewardPoints.userId,owner)));
  return BigInt(row.total);
}

const redemptionView = (row: Redemption) => ({id:row.id, itemId:row.itemId, cost:row.cost, status:row.status, createdAt:row.createdAt, updatedAt:row.updatedAt});

export function rewardsOverview(actor: Actor, mode: Mode, admin = false) {
  return scope(actor,admin ? 'rewards-admin' : 'rewards-player',async tx => {
    const items = await tx.select({id:rewardItems.id,title:rewardItems.title,cost:rewardItems.cost,supplier:rewardItems.supplier}).from(rewardItems)
      .where(eq(rewardItems.mode,mode)).orderBy(desc(rewardItems.createdAt),desc(rewardItems.id)).limit(75);
    const openStock = await tx.select({itemId:rewardStock.itemId,available:count()}).from(rewardStock)
      .where(and(eq(rewardStock.mode,mode),gt(rewardStock.expiresAt,new Date()),isNull(rewardStock.reservedAt))).groupBy(rewardStock.itemId);
    const available = new Map(openStock.map(stock => [stock.itemId,stock.available]));
    const history = await tx.select({record:redemptions, title:rewardItems.title, expiresAt:rewardStock.expiresAt}).from(redemptions)
      .innerJoin(rewardItems,eq(rewardItems.id,redemptions.itemId)).innerJoin(rewardStock,eq(rewardStock.id,redemptions.stockId))
      .where(and(eq(redemptions.mode,mode),admin ? undefined : eq(redemptions.userId,actor.id)))
      .orderBy(desc(redemptions.createdAt),desc(redemptions.id)).limit(75);
    const stock = admin ? await tx.select().from(rewardStock).where(eq(rewardStock.mode,mode)).orderBy(desc(rewardStock.createdAt)).limit(75) : [];
    return {mode, points:admin ? null : (await points(tx,mode,actor.id)).toString(),
      items:items.map(item => ({...item,available:available.get(item.id) ?? 0})),
      redemptions:history.map(({record,title,expiresAt}) => ({...redemptionView(record),title,expiresAt,
        ...(admin ? {userId:record.userId,stockId:record.stockId,fulfillmentRef:record.fulfillmentRef} : {})})),
      ...(admin ? {inventory:stock} : {})};
  },mode);
}

export async function requestRedemption(actor: Actor, mode: Mode, input: Record<string,unknown>) {
  const itemId = uuid(input.itemId);
  const requestKey = uuid(input.requestKey);
  const player = await scope(actor,'player',tx => profile(tx,actor));
  if (player.suspended) return fail(403,'This account is restricted.');
  return scope(actor,'rewards-player',async tx => {
    await lockOwner(tx,mode,actor.id);
    const [existing] = await tx.select().from(redemptions).where(and(eq(redemptions.mode,mode),eq(redemptions.userId,actor.id),eq(redemptions.requestKey,requestKey)));
    if (existing) return existing.itemId === itemId ? redemptionView(existing) : fail(409,'The request key was already used for another reward.');
    const [recent] = await tx.select({total:count()}).from(redemptions).where(and(eq(redemptions.mode,mode),eq(redemptions.userId,actor.id),gte(redemptions.createdAt,new Date(Date.now()-60000))));
    if (recent.total >= 5) return fail(429,'Too many redemption requests.');
    const [item] = await tx.select().from(rewardItems).where(and(eq(rewardItems.mode,mode),eq(rewardItems.id,itemId)));
    if (!item) return fail(404,'Reward not found.');
    if (await points(tx,mode,actor.id) < BigInt(item.cost)) return fail(409,'Not enough promotional points.');
    const now = new Date();
    const [stock] = await tx.select({id:rewardStock.id}).from(rewardStock).where(and(eq(rewardStock.mode,mode),eq(rewardStock.itemId,itemId),
      gt(rewardStock.expiresAt,now),isNull(rewardStock.reservedAt))).orderBy(asc(rewardStock.expiresAt),asc(rewardStock.id)).limit(1).for('update',{skipLocked:true});
    if (!stock) return fail(409,'No reward inventory is available.');
    await tx.update(rewardStock).set({reservedAt:now}).where(eq(rewardStock.id,stock.id));
    const [row] = await tx.insert(redemptions).values({mode,userId:actor.id,itemId,stockId:stock.id,requestKey,cost:item.cost}).returning();
    await tx.insert(rewardPoints).values({mode,userId:actor.id,reference:`redemption:${row.id}`,delta:-item.cost});
    await audit(tx,actor,mode,'reward_requested',row.id,{itemId,cost:item.cost});
    return redemptionView(row);
  },mode);
}

export function changeRedemption(actor: Actor, mode: Mode, id: string, input: Record<string,unknown>, admin = false) {
  return scope(actor,admin ? 'rewards-admin' : 'rewards-player',async tx => {
    const match = and(eq(redemptions.mode,mode),eq(redemptions.id,id),admin ? undefined : eq(redemptions.userId,actor.id));
    const [candidate] = await tx.select({owner:redemptions.userId}).from(redemptions).where(match);
    if (!candidate) return fail(404,'Redemption not found.');
    await lockOwner(tx,mode,candidate.owner);
    const [row] = await tx.select().from(redemptions).where(match).for('update');
    if (admin && actor.id === row.userId && ['approve','fulfill'].includes(String(input.action))) return fail(403,'You cannot approve or fulfill your own redemption.');
    const [stock] = await tx.select().from(rewardStock).where(and(eq(rewardStock.id,row.stockId),eq(rewardStock.mode,mode))).for('update');
    if (!stock) return fail(409,'Reserved inventory was not found.');
    const now = new Date();
    const status = rewardTransition(row.status,input.action,admin,stock.expiresAt <= now);
    const fulfillmentRef = status === 'fulfilled' ? reference(input.fulfillmentRef) : null;
    const approvalBy = status === 'approved' ? actor.id : row.approvalBy;
    if (fulfillmentRef) {
      const [duplicate] = await tx.select({id:redemptions.id}).from(redemptions).where(and(eq(redemptions.mode,mode),eq(redemptions.fulfillmentRef,fulfillmentRef)));
      if (duplicate) return fail(409,'This supplier receipt is already recorded.');
    }
    const [updated] = await tx.update(redemptions).set({status,approvalBy,fulfillmentRef,updatedAt:now}).where(match).returning();
    if (status === 'cancelled' || status === 'expired') {
      await tx.update(rewardStock).set({reservedAt:null}).where(eq(rewardStock.id,stock.id));
      await tx.insert(rewardPoints).values({mode,userId:row.userId,reference:`release:${id}`,delta:row.cost});
    }
    await audit(tx,actor,mode,`reward_${status}`,id,{});
    return redemptionView(updated);
  },mode);
}

export async function manageRewards(actor: Actor, mode: Mode, input: Record<string,unknown>) {
  const action = input.action;
  if (action === 'grant') {
    const owner = uuid(input.userId);
    if (owner === actor.id) return fail(403,'You cannot grant points to your own account.');
    const amount = pointAmount(input.points);
    const grantRef = `achievement:${reference(input.reference)}`;
    const [player] = await scope(actor,'staff',tx => tx.select({suspended:players.suspended}).from(players).where(eq(players.userId,owner)));
    if (!player || player.suspended) return fail(404,'Eligible player not found.');
    return scope(actor,'rewards-admin',async tx => {
      await lockOwner(tx,mode,owner);
      const [entry] = await tx.insert(rewardPoints).values({mode,userId:owner,reference:grantRef,delta:amount}).onConflictDoNothing().returning();
      if (!entry) {
        const [existing] = await tx.select().from(rewardPoints).where(and(eq(rewardPoints.mode,mode),eq(rewardPoints.userId,owner),eq(rewardPoints.reference,grantRef)));
        if (existing?.delta !== amount) return fail(409,'Grant reference already has different details.');
        return {id:existing.id,added:false};
      }
      await audit(tx,actor,mode,'reward_points_granted',owner,{entryId:entry.id,points:amount});
      return {id:entry.id,added:true};
    },mode);
  }
  return scope(actor,'rewards-admin',async tx => {
    if (action === 'catalogue') {
      const [item] = await tx.insert(rewardItems).values({mode,title:text(input.title,'reward name'),supplier:text(input.supplier,'authorized supplier'),cost:pointAmount(input.cost)}).returning();
      await audit(tx,actor,mode,'reward_catalogue_added',item.id,{});
      return {id:item.id};
    }
    if (action !== 'stock') return fail(400,'Unknown rewards action.');
    const itemId = uuid(input.itemId);
    const supplierRef = reference(input.supplierRef);
    const expiresAt = new Date(text(input.expiresAt,'expiration',35));
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) return fail(400,'Choose an expiration in the future.');
    const [item] = await tx.select({id:rewardItems.id}).from(rewardItems).where(and(eq(rewardItems.mode,mode),eq(rewardItems.id,itemId)));
    if (!item) return fail(404,'Reward not found.');
    const [stock] = await tx.insert(rewardStock).values({mode,itemId,supplierRef,expiresAt}).onConflictDoNothing().returning();
    if (!stock) return fail(409,'This inventory reference already exists.');
    await audit(tx,actor,mode,'reward_inventory_added',stock.id,{itemId});
    return {id:stock.id};
  },mode);
}
