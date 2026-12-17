import { and, count, desc, eq, gt, gte, notExists, sql } from 'drizzle-orm';
import { players, rewardCatalogue, rewardInventory, rewardJournal, rewardRequests } from '../db/schema.ts';
import { fail, uuid } from './engine.ts';
import { can, type Principal } from './security.ts';
import { audit, profile, scope, type Tx } from './store.ts';

const day = 86_400_000;
const requestFields = {id:rewardRequests.id, itemId:rewardRequests.itemId, title:rewardRequests.itemTitle, cost:rewardRequests.cost,
  status:rewardRequests.status, expiresAt:rewardRequests.expiresAt, createdAt:rewardRequests.createdAt};
const hideFulfillment = (row: typeof rewardRequests.$inferSelect) => ({id:row.id, itemId:row.itemId, title:row.itemTitle,
  cost:row.cost, status:row.status, expiresAt:row.expiresAt, createdAt:row.createdAt});

async function points(tx: Tx, owner: string) {
  const [row] = await tx.select({total:sql<string>`coalesce(sum(${rewardJournal.delta}), 0)::text`})
    .from(rewardJournal).where(eq(rewardJournal.userId, owner));
  return Number(row.total);
}

async function postPoints(tx: Tx, owner: string, reference: string, kind: 'achievement' | 'reservation' | 'release', delta: number) {
  if (await points(tx, owner) + delta > 1_000_000_000) fail(409, 'The points limit would be exceeded.');
  await tx.insert(rewardJournal).values({userId:owner, reference, kind, delta});
}

export function getRewards(actor: Principal) {
  return scope(actor, 'player', async tx => {
    const [catalogue, requests, activity, availablePoints] = await Promise.all([
      tx.select({id:rewardCatalogue.id, title:rewardCatalogue.title, cost:rewardCatalogue.cost}).from(rewardCatalogue)
        .where(eq(rewardCatalogue.enabled,true)).orderBy(desc(rewardCatalogue.createdAt)).limit(100),
      tx.select(requestFields).from(rewardRequests).where(eq(rewardRequests.userId,actor.id)).orderBy(desc(rewardRequests.createdAt)).limit(50),
      tx.select({id:rewardJournal.id, kind:rewardJournal.kind, delta:rewardJournal.delta, createdAt:rewardJournal.createdAt})
        .from(rewardJournal).where(eq(rewardJournal.userId,actor.id)).orderBy(desc(rewardJournal.createdAt)).limit(50),
      points(tx, actor.id),
    ]);
    return {availablePoints, catalogue, requests, activity};
  });
}

export function requestReward(actor: Principal, body: Record<string, unknown>) {
  const itemId = uuid(body.itemId);
  const requestKey = uuid(body.requestKey);
  return scope(actor, 'player', async tx => {
    const player = await profile(tx, actor, true);
    if (player.suspended) fail(403, 'This account is restricted.');
    const [previous] = await tx.select().from(rewardRequests).where(and(eq(rewardRequests.userId,actor.id),eq(rewardRequests.requestKey,requestKey)));
    if (previous) {
      if (previous.itemId !== itemId) fail(409, 'This request key has already been used.');
      return hideFulfillment(previous);
    }
    const [recent] = await tx.select({total:count()}).from(rewardRequests)
      .where(and(eq(rewardRequests.userId,actor.id),gte(rewardRequests.createdAt,new Date(Date.now()-day))));
    if (recent.total >= 10) fail(429, 'Daily redemption request limit reached.');
    const [item] = await tx.select().from(rewardCatalogue).where(and(eq(rewardCatalogue.id,itemId),eq(rewardCatalogue.enabled,true)));
    if (!item) return fail(404, 'Reward not available.');
    if (await points(tx, actor.id) < item.cost) fail(409, 'Not enough promotional points.');
    const [row] = await tx.insert(rewardRequests).values({userId:actor.id,itemId,itemTitle:item.title,cost:item.cost,requestKey,
      expiresAt:new Date(Date.now()+7*day)}).returning();
    await postPoints(tx, actor.id, `reserve:${row.id}`, 'reservation', -row.cost);
    await audit(tx,actor,'live','reward_requested',row.id,{itemId,cost:row.cost});
    return hideFulfillment(row);
  });
}

export function changeReward(actor: Principal, id: string, operation: unknown, delivery?: unknown) {
  const admin = operation !== 'cancel';
  if (admin && !can(actor,'volta-admin')) fail(403,'This action requires a VOLTA administrator.');
  if (!['cancel','reject','expire','approve','record_delivery'].some(action => action === operation)) fail(400,'Invalid redemption action.');
  const reference = operation === 'record_delivery' ? externalReference(delivery) : null;
  const next = operation === 'approve' ? 'approved' : operation === 'record_delivery' ? 'delivery_recorded' :
    operation === 'expire' ? 'expired' : operation === 'reject' ? 'rejected' : 'cancelled';
  return scope(actor,admin?'staff':'player',async tx => {
    const [target] = await tx.select({userId:rewardRequests.userId}).from(rewardRequests)
      .where(and(eq(rewardRequests.id,id),admin?undefined:eq(rewardRequests.userId,actor.id)));
    if (!target) return fail(404,'Redemption not found.');
    if (admin && actor.id === target.userId) fail(403,'You cannot review your own redemption.');
    const [player] = await tx.select().from(players).where(eq(players.userId,target.userId)).for('update');
    const [row] = await tx.select().from(rewardRequests).where(eq(rewardRequests.id,id)).for('update');
    if (row.status === next) {
      if (reference && reference !== row.deliveryReference) fail(409,'Delivery is already recorded.');
      return hideFulfillment(row);
    }
    const now = new Date();
    if (row.status !== (next === 'delivery_recorded' ? 'approved' : 'requested')) fail(409,'The redemption cannot be changed from its current state.');
    if (next === 'expired' && row.expiresAt > now) fail(409,'The request has not expired.');
    let inventoryId = row.inventoryId;
    if (next === 'approved') {
      if (player.suspended || row.expiresAt <= now) fail(409,'This redemption is no longer eligible for approval.');
      const [item] = await tx.select().from(rewardCatalogue).where(eq(rewardCatalogue.id,row.itemId)).for('update');
      if (!item.enabled) fail(409,'This reward is no longer available.');
      const [unit] = await tx.select({id:rewardInventory.id}).from(rewardInventory)
        .where(and(eq(rewardInventory.itemId,row.itemId),gt(rewardInventory.expiresAt,now),notExists(
          tx.select({id:rewardRequests.id}).from(rewardRequests).where(eq(rewardRequests.inventoryId,rewardInventory.id)))))
        .orderBy(rewardInventory.expiresAt).limit(1);
      if (!unit) return fail(409,'No eligible supplier inventory is available.');
      inventoryId = unit.id;
    }
    if (reference) {
      const [item] = await tx.select().from(rewardCatalogue).where(eq(rewardCatalogue.id,row.itemId)).for('update');
      const [prior] = await tx.select({id:rewardRequests.id}).from(rewardRequests)
        .where(and(eq(rewardRequests.itemId,item.id),eq(rewardRequests.deliveryReference,reference)));
      if (prior) fail(409,'This supplier delivery reference is already recorded.');
    }
    const [updated] = await tx.update(rewardRequests).set({status:next,inventoryId,deliveryReference:reference}).where(eq(rewardRequests.id,id)).returning();
    if (['cancelled','expired','rejected'].includes(next)) await postPoints(tx,target.userId,`release:${id}`,'release',row.cost);
    await audit(tx,actor,'live',`reward_${next}`,id,{userId:target.userId});
    return hideFulfillment(updated);
  });
}

function externalReference(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._:-]{1,96}$/.test(value)) return fail(400,'Use a valid non-secret reference.');
  return value;
}

export function manageRewards(actor: Principal, body: Record<string, unknown>) {
  if (!can(actor,'volta-admin')) fail(403,'This action requires a VOLTA administrator.');
  return scope(actor,'staff',async tx => {
    if (body.action === 'achievement') {
      const owner = uuid(body.userId);
      if (actor.id === owner) fail(403,'You cannot grant points to yourself.');
      const delta = body.points;
      if (typeof delta !== 'number' || !Number.isSafeInteger(delta) || delta < 1 || delta > 10000) return fail(400,'Enter 1 to 10,000 whole points.');
      const reference = `achievement:${externalReference(body.reference)}`;
      const [player] = await tx.select().from(players).where(eq(players.userId,owner)).for('update');
      if (!player) fail(404,'Player not found.');
      const [previous] = await tx.select().from(rewardJournal).where(and(eq(rewardJournal.userId,owner),eq(rewardJournal.reference,reference)));
      if (previous) {
        if (previous.delta !== delta) fail(409,'This achievement reference is already used.');
        return {recorded:true};
      }
      const [held] = await tx.select({total:sql<string>`coalesce(sum(${rewardRequests.cost}),0)::text`}).from(rewardRequests)
        .where(and(eq(rewardRequests.userId,owner),eq(rewardRequests.status,'requested')));
      if (await points(tx,owner) + Number(held.total) + delta > 1_000_000_000) fail(409,'The points limit would be exceeded.');
      await postPoints(tx,owner,reference,'achievement',delta);
      await audit(tx,actor,'live','reward_achievement',owner,{delta,reference});
      return {recorded:true};
    }
    if (body.action === 'catalogue') {
      const {title,supplier,cost} = body;
      if (typeof title !== 'string' || typeof supplier !== 'string' || !title.trim() || !supplier.trim() || title.length > 100 || supplier.length > 100 ||
        typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost < 1 || cost > 1_000_000) return fail(400,'Invalid catalogue details.');
      const [item] = await tx.insert(rewardCatalogue).values({title:title.trim(),supplier:supplier.trim(),cost}).returning({id:rewardCatalogue.id});
      await audit(tx,actor,'live','reward_catalogue_created',item.id,{cost});
      return item;
    }
    const itemId = uuid(body.itemId);
    const [item] = await tx.select().from(rewardCatalogue).where(eq(rewardCatalogue.id,itemId)).for('update');
    if (!item) fail(404,'Catalogue item not found.');
    if (body.action === 'availability') {
      if (typeof body.enabled !== 'boolean') return fail(400,'Choose whether the item is listed.');
      await tx.update(rewardCatalogue).set({enabled:body.enabled}).where(eq(rewardCatalogue.id,itemId));
      await audit(tx,actor,'live','reward_catalogue_availability',itemId,{enabled:body.enabled});
      return {id:itemId};
    }
    if (body.action === 'inventory') {
      const supplierReference = externalReference(body.reference);
      const expiresAt = typeof body.expiresAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(body.expiresAt) ? new Date(body.expiresAt) : null;
      if (!expiresAt || !Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) return fail(400,'Enter a future inventory expiration.');
      const [unit] = await tx.insert(rewardInventory).values({itemId,supplierReference,expiresAt}).onConflictDoNothing().returning({id:rewardInventory.id});
      if (!unit) fail(409,'This supplier inventory reference already exists.');
      await audit(tx,actor,'live','reward_inventory_registered',unit.id,{itemId});
      return unit;
    }
    return fail(400,'Unknown reward operation.');
  });
}

export function rewardOperations(actor: Principal) {
  if (!can(actor,'volta-admin')) fail(403,'This action requires a VOLTA administrator.');
  return scope(actor,'staff',async tx => {
    const [catalogue,inventory,requests] = await Promise.all([
      tx.select().from(rewardCatalogue).orderBy(desc(rewardCatalogue.createdAt)).limit(100),
      tx.select({id:rewardInventory.id,itemId:rewardInventory.itemId,reference:rewardInventory.supplierReference,expiresAt:rewardInventory.expiresAt,assignedTo:rewardRequests.id})
        .from(rewardInventory).leftJoin(rewardRequests,eq(rewardRequests.inventoryId,rewardInventory.id)).orderBy(desc(rewardInventory.createdAt)).limit(100),
      tx.select({...requestFields,userId:rewardRequests.userId,deliveryReference:rewardRequests.deliveryReference}).from(rewardRequests).orderBy(desc(rewardRequests.createdAt)).limit(100),
    ]);
    return {catalogue,inventory,requests};
  });
}
