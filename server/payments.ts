import { and, count, eq, gte } from 'drizzle-orm';
import { payments, webhookEvents } from '../db/schema.ts';
import { centsPerUnit, paymentLimits, sandboxGatewayCurrency } from '../src/wallet-policy.js';
import { amountCents, fail, payoutPosting, requireSandbox, uuid, type Mode } from './engine.ts';
import { independentReviewer, verifySignature, type Principal } from './security.ts';
import type { ProviderState } from './payment-provider.ts';
import { active, audit, paymentView, post, scope, type Payment, type Tx } from './store.ts';

const opaque = (input: unknown): input is string => typeof input === 'string' && /^[\w.:~-]{1,180}$/.test(input);
const terminal = (state: string) => ['succeeded', 'failed', 'rejected'].includes(state);

function httpsOrigin(value: string | undefined) {
  try {
    const url = new URL(value ?? '');
    if (url.protocol === 'https:' && url.origin === url.href.slice(0, -1)) return url.origin;
  } catch { return null; }
  return null;
}

function gateway() {
  const origin = httpsOrigin(process.env.VOLTA_SANDBOX_GATEWAY_ORIGIN);
  const checkoutOrigin = httpsOrigin(process.env.VOLTA_SANDBOX_CHECKOUT_ORIGIN) ?? origin;
  const token = process.env.VOLTA_SANDBOX_GATEWAY_TOKEN;
  const webhookKey = process.env.VOLTA_SANDBOX_WEBHOOK_SECRET;
  return origin && token && webhookKey && webhookKey.length >= 32 ? {origin, checkoutOrigin, token, webhookKey} : null;
}

export const gatewayConfigured = () => Boolean(gateway());
function requireGateway() { return gateway() ?? fail(503, 'Sandbox payments are unavailable until an approved gateway is configured.'); }

export async function lockPayment(tx: Tx, id: string, mode: Mode, owner?: string) {
  const [payment] = await tx.select().from(payments).where(and(eq(payments.id, id), eq(payments.mode, mode), owner ? eq(payments.userId, owner) : undefined)).for('update');
  return payment ?? fail(404, 'Transaction not found.');
}

export async function requestPayment(actor: Principal, mode: Mode, kind: 'deposit' | 'withdrawal', body: Record<string, unknown>) {
  requireSandbox(mode);
  requireGateway();
  const limits = paymentLimits[kind];
  const amount = amountCents(body.amount, limits.max, paymentLimits.withdrawal.min);
  const requestKey = uuid(body.requestKey);
  const destination = kind === 'withdrawal' ? body.destination : null;
  if (kind === 'withdrawal' && !opaque(destination)) fail(400, 'A sandbox payout destination token from the payment provider is required.');
  const row = await scope(actor, 'player', async tx => {
    await active(tx, actor, mode);
    const [existing] = await tx.select().from(payments).where(and(eq(payments.userId, actor.id), eq(payments.mode, mode), eq(payments.kind, kind), eq(payments.requestKey, requestKey)));
    if (existing) {
      if (existing.amount !== amount || existing.destination !== destination) fail(409, 'The request key was already used with different payment details.');
      return existing;
    }
    const [recent] = await tx.select({total:count()}).from(payments).where(and(eq(payments.userId,actor.id),eq(payments.mode,mode),
      eq(payments.kind,kind),gte(payments.createdAt,new Date(Date.now()-60*60*1000))));
    if (recent.total >= 12) fail(429, 'Hourly sandbox payment request limit reached.');
    if (amount < limits.min) fail(400, `The minimum test deposit is ${(limits.min / centsPerUnit).toLocaleString('en-IN')} test units.`);
    const [created] = await tx.insert(payments).values({userId: actor.id, mode, kind, amount, currency:sandboxGatewayCurrency, requestKey, destination: typeof destination === 'string' ? destination : null, requestedBy: actor.id}).returning();
    if (kind === 'withdrawal') await post(tx, actor.id, mode, `${created.id}:hold`, 'withdrawal_hold', -amount, amount);
    await audit(tx, actor, mode, `${kind}_requested`, created.id, {amount});
    return created;
  });
  return kind === 'deposit' && row.status === 'requested' ? await dispatch(row) : paymentView(row);
}

export async function requestRefund(actor: Principal, mode: Mode, parentId: string) {
  requireSandbox(mode);
  requireGateway();
  return scope(actor, 'staff', async tx => {
    const parent = await lockPayment(tx, parentId, mode);
    if (parent.userId === actor.id) fail(403, 'You cannot initiate a refund for your own account.');
    if (parent.kind !== 'deposit' || parent.status !== 'succeeded' || !parent.providerId) fail(409, 'Only a verified, settled deposit can be refunded.');
    const [existing] = await tx.select().from(payments).where(and(eq(payments.mode, mode), eq(payments.parentId, parentId)));
    if (existing) return paymentView(existing);
    const [refund] = await tx.insert(payments).values({userId: parent.userId, mode, kind: 'refund', amount: parent.amount, currency:parent.currency, requestKey: parentId, parentId, requestedBy: actor.id}).returning();
    await post(tx, parent.userId, mode, `${refund.id}:hold`, 'refund_hold', -parent.amount, parent.amount);
    await audit(tx, actor, mode, 'refund_requested', refund.id, {parentId});
    return paymentView(refund);
  });
}

export async function reviewPayment(actor: Principal, mode: Mode, id: string, decision: unknown) {
  requireSandbox(mode);
  if (decision !== 'approve' && decision !== 'reject') fail(400, 'Choose approve or reject.');
  if (decision === 'approve') requireGateway();
  return scope(actor, 'staff', async tx => {
    const row = await lockPayment(tx, id, mode);
    if (row.kind === 'deposit' || !independentReviewer(actor.id,row.userId,row.requestedBy)) fail(403, 'An independent reviewer is required.');
    if (row.status !== 'requested') fail(409, 'This request has already been reviewed.');
    const status = decision === 'approve' ? 'approved' : 'rejected';
    await tx.update(payments).set({status, reviewedBy: actor.id, updatedAt: new Date()}).where(eq(payments.id, id));
    if (status === 'rejected') await post(tx, row.userId, mode, `${id}:release`, `${row.kind}_released`, row.amount, -row.amount);
    await audit(tx, actor, mode, `${row.kind}_${status}`, id, {});
    return paymentView({...row, status, reviewedBy: actor.id});
  });
}

type RemotePayment = {id: string; reference: string; environment: 'sandbox'; kind: string; amount: number; currency: string; status: ProviderState; checkout?: string};

export function parseRemote(input: unknown, row: Payment, checkoutOrigin: string | null): RemotePayment {
  const remote = input as RemotePayment;
  if (!remote || !opaque(remote.id) || remote.reference !== row.id || remote.environment !== 'sandbox' || remote.kind !== row.kind ||
      remote.amount !== row.amount || remote.currency !== sandboxGatewayCurrency || remote.currency !== row.currency || !['pending','succeeded','failed'].includes(remote.status) ||
      (row.providerId && remote.id !== row.providerId)) return fail(502, 'The gateway returned inconsistent payment details. Funds were not changed.');
  let checkout: string | undefined;
  if (remote.checkout) {
    try {
      const url = new URL(remote.checkout);
      if (url.origin !== checkoutOrigin || url.username || url.password || url.protocol !== 'https:') throw new Error();
      checkout = url.href;
    } catch { return fail(502, 'The gateway returned an unapproved checkout address.'); }
  }
  return {...remote, checkout};
}

async function callGateway(row: Payment, submit = false, parentProviderId?: string | null) {
  requireSandbox(row.mode);
  const config = requireGateway();
  const url = submit ? `${config.origin}/transactions` : `${config.origin}/transactions/${row.id}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: submit ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: {Authorization: `Bearer ${config.token}`, Accept: 'application/json', ...(submit ? {'Content-Type':'application/json', 'Idempotency-Key':row.id} : {})},
      body: submit ? JSON.stringify({reference: row.id, environment: 'sandbox', kind: row.kind, amount: row.amount, currency: row.currency,
        destination: row.destination ?? undefined, parentProviderId: parentProviderId ?? undefined}) : undefined,
    });
  } catch { return fail(502, 'Gateway communication failed; the request keeps its existing status.'); }
  if (!response.ok) fail(502, 'The gateway could not verify this transaction. The request keeps its existing status.');
  let data: unknown;
  try { data = await response.json(); } catch { fail(502, 'The gateway returned an unreadable response.'); }
  return parseRemote(data, row, config.checkoutOrigin);
}

async function applyRemote(row: Payment, remote: RemotePayment, eventId?: string) {
  return scope(null, 'provider', async tx => {
    const locked = await lockPayment(tx, row.id, row.mode);
    if (locked.providerId && remote.id !== locked.providerId) fail(409, 'Provider transaction identifier does not match.');
    if (eventId) {
      const [event] = await tx.insert(webhookEvents).values({mode: row.mode, eventId, paymentId: row.id}).onConflictDoNothing().returning();
      if (!event) {
        const [previous] = await tx.select().from(webhookEvents).where(and(eq(webhookEvents.mode, row.mode), eq(webhookEvents.eventId, eventId)));
        if (previous?.paymentId !== row.id) fail(409, 'Gateway event ID was reused for another transaction.');
        return paymentView(locked);
      }
    }
    if (terminal(locked.status)) {
      if (remote.status !== 'pending' && locked.status !== remote.status) fail(409, 'Conflicting terminal result requires manual review.');
      return paymentView(locked);
    }
    if (locked.status === 'requested' && locked.kind !== 'deposit') fail(409, 'This payout has not been independently approved.');
    const posting = payoutPosting(row.kind, remote.status, row.amount);
    if (posting) await post(tx, row.userId, row.mode, `${row.id}:${posting.suffix}`, posting.kind, posting.available, posting.pending);
    const [updated] = await tx.update(payments).set({status: remote.status, providerId: remote.id, checkout: remote.status === 'pending' ? (remote.checkout ?? locked.checkout) : null, updatedAt: new Date()}).where(eq(payments.id, row.id)).returning();
    if (updated.status !== locked.status) await audit(tx, null, row.mode, `${row.kind}_${updated.status}`, row.id, {providerId: remote.id});
    return paymentView(updated);
  });
}

export async function dispatch(row: Payment) {
  requireSandbox(row.mode);
  if (!(row.kind === 'deposit' && row.status === 'requested') && row.status !== 'approved') return paymentView(row);
  const parentId = row.parentId;
  const parentProviderId = parentId ? await scope(null, 'provider', async tx => (await lockPayment(tx, parentId, row.mode)).providerId) : null;
  const submitted = await callGateway(row, true, parentProviderId);
  const verified = await callGateway({...row, providerId: submitted.id});
  return applyRemote(row, {...verified, checkout: verified.checkout ?? submitted.checkout});
}

export async function reconcile(row: Payment, actor?: Principal) {
  try {
    const verified = await applyRemote(row, await callGateway(row));
    if (actor) await scope(actor,'staff',tx => audit(tx,actor,row.mode,'payment_reconciled',row.id,{status:verified.status}));
    return verified;
  } catch (error) {
    if (actor) await scope(actor,'staff',tx => audit(tx,actor,row.mode,'payment_reconciliation_failed',row.id,{}));
    throw error;
  }
}

export async function handleWebhook(raw: Buffer, timestamp: unknown, signature: unknown) {
  const config = requireGateway();
  if (!Buffer.isBuffer(raw) || !verifySignature(raw, timestamp, signature, config.webhookKey)) fail(401, 'Invalid webhook signature.');
  let event: {eventId?: unknown; reference?: unknown; environment?: unknown};
  try { event = JSON.parse(raw.toString('utf8')); } catch { return fail(400, 'Invalid webhook payload.'); }
  if (!event || event.environment !== 'sandbox' || !opaque(event.eventId)) return fail(400, 'Invalid sandbox event.');
  const reference = uuid(event.reference);
  const row = await scope(null, 'provider', async tx => {
    const [prior] = await tx.select().from(webhookEvents).where(and(eq(webhookEvents.mode,'sandbox'),eq(webhookEvents.eventId,event.eventId as string)));
    if (prior) {
      if (prior.paymentId !== reference) fail(409, 'Gateway event ID was reused for another transaction.');
      return null;
    }
    return lockPayment(tx, reference, 'sandbox');
  });
  if (!row) return {received:true};
  await applyRemote(row, await callGateway(row), event.eventId);
  return {received: true};
}
