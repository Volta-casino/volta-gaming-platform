import { randomUUID } from 'node:crypto';
import { and, count, desc, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { getDb } from '../db/index.ts';
import { auditLog, paymentLedger, paymentOrders, paymentPayouts, paymentReceipts, paymentRefunds, paymentSettings, paymentWebhookEvents, players } from '../db/schema.ts';
import { checkUpiAmount, formatInr, upiChannels, upiLimits, upiPurpose } from '../src/wallet-policy.js';
import { cashfreeSettings, createCashfreeAdapter, ProviderError, rupeesToPaise, upiProviderStatus } from './cashfree.ts';
import { DomainError, fail, uuid, walletMode, type Mode } from './engine.ts';
import type { Principal } from './security.ts';
import type { Tx } from './store.ts';

type PaymentAdapter = ReturnType<typeof createCashfreeAdapter>;
type ServiceOptions = { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch; now?: () => number };
type Order = typeof paymentOrders.$inferSelect;
type Refund = typeof paymentRefunds.$inferSelect;
type Payout = typeof paymentPayouts.$inferSelect;
type Receipt = typeof paymentReceipts.$inferSelect;
type WebhookEvent = typeof paymentWebhookEvents.$inferSelect;
const paidStates = ['paid', 'refund_requested', 'refund_approved', 'partially_refunded', 'refunded'];
const providerName = 'cashfree';

async function paymentScope<T>(actor: Principal | null, access: 'player' | 'staff' | 'provider', liveApproved: boolean, work: (tx: Tx) => Promise<T>): Promise<T> {
  return getDb().transaction(async tx => {
    await tx.execute(sql`select set_config('volta.actor', ${actor?.id ?? ''}, true), set_config('volta.scope', ${access}, true), set_config('volta.live_processing', ${liveApproved ? 'approved' : ''}, true)`);
    if (actor) await tx.insert(players).values({userId: actor.id, email: actor.email}).onConflictDoNothing();
    return work(tx);
  });
}

function liveApproved(options: ServiceOptions = {}) {
  const settings = cashfreeSettings(options.env ?? process.env);
  return settings.environment === 'live' && settings.configured;
}

function adapterFor(mode: Mode, options: ServiceOptions = {}, creation = false): PaymentAdapter {
  const env = options.env ?? process.env;
  const settings = cashfreeSettings(env);
  if (mode === 'live') {
    if (settings.environment !== 'live') fail(409, 'Live payments require a live Cashfree environment.');
    if (creation && !settings.liveGate) fail(403, 'Live payment processing is disabled until provider credentials and activation are approved.');
  } else if (settings.environment !== 'sandbox') fail(409, 'Sandbox payments are unavailable in a live provider environment.');
  if (!settings.configured) fail(503, 'Cashfree credentials are not configured. Add them through Netlify environment configuration.');
  return createCashfreeAdapter({ env, fetchImpl: options.fetchImpl, now: options.now });
}

function safeFailure(error: unknown) {
  const message = error instanceof ProviderError || error instanceof DomainError ? error.message : 'Payment provider communication failed; the payment status is unchanged.';
  return message.replace(/[\r\n\t]+/g, ' ').slice(0, 300);
}

async function writeAudit(tx: Tx, actorId: string | null, mode: Mode, action: string, target: string, detail: Record<string, unknown>) {
  await tx.insert(auditLog).values({actor: actorId, mode, action, target, detail}).onConflictDoNothing();
}

async function settingsRow(tx: Tx) {
  const [row] = await tx.select().from(paymentSettings).where(eq(paymentSettings.id, 1));
  return row ?? {id: 1, processingEnabled: false, liveProcessingEnabled: false, provider: providerName, updatedBy: null, updatedAt: new Date()};
}

function settingsView(row: Awaited<ReturnType<typeof settingsRow>>) {
  return {processingEnabled: row.processingEnabled, liveProcessingEnabled: row.liveProcessingEnabled, provider: row.provider, updatedBy: row.updatedBy, updatedAt: row.updatedAt};
}

function orderView(row: Order, presentation = false, receipt?: Receipt | null, refund?: Refund | null) {
  return {
    id: row.id, mode: row.mode, purpose: row.purpose, provider: row.provider, providerOrderId: row.providerOrderId, amount: row.amount, currency: row.currency,
    status: row.status, channel: row.channel, expiresAt: row.expiresAt, paidAt: row.paidAt, failureReason: row.failureReason, createdAt: row.createdAt, updatedAt: row.updatedAt,
    providerPaymentId: row.providerPaymentId,
    expired: ['created', 'pending'].includes(row.status) && row.expiresAt.getTime() < Date.now(),
    ...(presentation ? {upiIntent: row.upiIntent, qrImage: row.qrImage} : {}),
    ...(receipt ? {receipt: receiptView(receipt)} : {}),
    ...(refund ? {refund: refundView(refund)} : {}),
  };
}

function receiptView(row: Receipt) {
  return {id: row.id, receiptNo: row.receiptNo, orderId: row.orderId, amount: row.amount, currency: row.currency, providerPaymentId: row.providerPaymentId, paidAt: row.paidAt, createdAt: row.createdAt};
}

function refundView(row: Refund) {
  return {
    id: row.id, orderId: row.orderId, mode: row.mode, amount: row.amount, currency: row.currency, status: row.status, reason: row.reason,
    reviewedBy: row.reviewedBy, reviewedAt: row.reviewedAt, providerStatus: row.providerStatus, providerRefundId: row.providerRefundId,
    failureReason: row.failureReason, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function payoutView(row: Payout) {
  return {
    id: row.id, refundId: row.refundId, orderId: row.orderId, mode: row.mode, provider: row.provider, amount: row.amount, currency: row.currency,
    status: row.status, providerRefundId: row.providerRefundId, failureReason: row.failureReason,
    createdAt: row.createdAt, updatedAt: row.updatedAt, processedAt: row.processedAt,
  };
}

type VerifiedOrder = Awaited<ReturnType<PaymentAdapter['verifyOrderPayment']>>;
type VerifiedRefund = Awaited<ReturnType<PaymentAdapter['createRefund']>>;

export async function readUpiWallet(actor: Principal, mode: Mode, options: ServiceOptions = {}) {
  if (mode !== 'sandbox' && mode !== 'live') return fail(400, 'Choose a valid payment mode.');
  return paymentScope(actor, 'player', false, async tx => {
    const [player] = await tx.select().from(players).where(eq(players.userId, actor.id));
    if (!player) return fail(401, 'Sign in with a confirmed account.');
    const settings = await settingsRow(tx);
    const provider = upiProviderStatus(options.env ?? process.env);
    const [balanceRow] = await tx.select({available: sql<string>`coalesce(sum(${paymentLedger.available}),0)::text`}).from(paymentLedger)
      .where(and(eq(paymentLedger.userId, actor.id), eq(paymentLedger.mode, mode)));
    const [orders, refunds, receipts, payouts] = await Promise.all([
      tx.select().from(paymentOrders).where(and(eq(paymentOrders.userId, actor.id), eq(paymentOrders.mode, mode))).orderBy(desc(paymentOrders.createdAt)).limit(50),
      tx.select().from(paymentRefunds).where(and(eq(paymentRefunds.userId, actor.id), eq(paymentRefunds.mode, mode))).orderBy(desc(paymentRefunds.createdAt)).limit(50),
      tx.select().from(paymentReceipts).where(and(eq(paymentReceipts.userId, actor.id), eq(paymentReceipts.mode, mode))).orderBy(desc(paymentReceipts.createdAt)).limit(50),
      tx.select().from(paymentPayouts).where(and(eq(paymentPayouts.userId, actor.id), eq(paymentPayouts.mode, mode))).orderBy(desc(paymentPayouts.createdAt)).limit(50),
    ]);
    const receiptByOrder = new Map(receipts.map(row => [row.orderId, row]));
    const refundByOrder = new Map<string, Refund>();
    for (const row of refunds) if (!refundByOrder.has(row.orderId)) refundByOrder.set(row.orderId, row);
    const configured = provider.configured && provider.environment === (mode === 'live' ? 'live' : 'sandbox');
    const processingEnabled = mode === 'sandbox' ? settings.processingEnabled : settings.liveProcessingEnabled;
    return {
      mode, currency: 'INR', purpose: upiPurpose, balance: Number(balanceRow?.available ?? 0), balanceLabel: formatInr(Number(balanceRow?.available ?? 0)),
      processingEnabled, liveLocked: mode === 'live' && !provider.liveAllowed,
      provider: {...provider, ready: configured},
      limits: upiLimits[mode],
      methods: [{
        id: 'upi', label: 'UPI', provider: 'Cashfree Payments', currency: 'INR', purpose: upiPurpose,
        channels: ['UPI QR', 'UPI intent link'], refundDestination: 'Original UPI payment method',
        status: !configured ? 'Provider credentials required' : !processingEnabled ? 'Processing disabled' : mode === 'sandbox' ? 'Sandbox ready' : 'Live enabled',
      }],
      orders: orders.map(row => orderView(row, false, receiptByOrder.get(row.id), refundByOrder.get(row.id))),
      refunds: refunds.map(refundView), receipts: receipts.map(receiptView), payouts: payouts.map(payoutView),
    };
  });
}

export async function readUpiConfig(actor: Principal, mode: Mode, options: ServiceOptions = {}) {
  if (mode !== 'sandbox' && mode !== 'live') return fail(400, 'Choose a valid payment mode.');
  return paymentScope(actor, 'player', false, async tx => {
    const settings = await settingsRow(tx);
    const provider = upiProviderStatus(options.env ?? process.env);
    return {
      mode, currency: 'INR', purpose: upiPurpose, limits: upiLimits[mode], channels: upiChannels, provider,
      processingEnabled: mode === 'sandbox' ? settings.processingEnabled : settings.liveProcessingEnabled,
      liveLocked: mode === 'live' && !provider.liveAllowed,
    };
  });
}

export async function readUpiOrder(actor: Principal, id: string) {
  return paymentScope(actor, 'player', false, async tx => {
    const [order] = await tx.select().from(paymentOrders).where(and(eq(paymentOrders.id, id), eq(paymentOrders.userId, actor.id)));
    if (!order) return fail(404, 'Payment order not found.');
    const [receipt] = await tx.select().from(paymentReceipts).where(eq(paymentReceipts.orderId, order.id));
    const [refund] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.orderId, order.id)).orderBy(desc(paymentRefunds.createdAt)).limit(1);
    return orderView(order, false, receipt, refund);
  });
}

export async function readUpiReceipt(actor: Principal, orderId: string) {
  return paymentScope(actor, 'player', false, async tx => {
    const [order] = await tx.select().from(paymentOrders).where(and(eq(paymentOrders.id, orderId), eq(paymentOrders.userId, actor.id)));
    if (!order) return fail(404, 'Payment order not found.');
    const [receipt] = await tx.select().from(paymentReceipts).where(eq(paymentReceipts.orderId, order.id));
    if (!receipt) return fail(404, 'A receipt is available after server-side payment verification.');
    return receiptView(receipt);
  });
}

export async function createUpiOrder(actor: Principal, input: Record<string, unknown>, options: ServiceOptions = {}) {
  const mode = walletMode(input.mode ?? 'sandbox');
  let amount: number;
  if (Number.isSafeInteger(input.amountPaise)) amount = Number(input.amountPaise);
  else {
    try { amount = rupeesToPaise(input.amount); } catch { return fail(400, 'Enter a valid INR amount with up to two decimals.'); }
  }
  const invalid = checkUpiAmount(mode, amount);
  if (invalid) return fail(400, invalid);
  const channel = input.channel ?? 'qrcode';
  if (!upiChannels.includes(String(channel))) return fail(400, 'Choose UPI QR or UPI intent.');
  const requestKey = input.requestKey === undefined ? randomUUID() : uuid(input.requestKey);
  const phone = input.phone === undefined || input.phone === '' ? undefined : String(input.phone).trim();
  if (phone !== undefined && !/^\+?[0-9]{10,15}$/.test(phone)) return fail(400, 'Enter a valid mobile number for UPI.');
  const adapter = adapterFor(mode, options, true);
  const liveFlag = mode === 'live' ? liveApproved(options) : false;
  const prepared = await paymentScope(actor, 'player', liveFlag, async tx => {
    const [player] = await tx.select().from(players).where(eq(players.userId, actor.id)).for('update');
    if (!player) return fail(401, 'Sign in with a confirmed account.');
    if (player.suspended) return fail(403, 'This account is restricted.');
    const settings = await settingsRow(tx);
    if (mode === 'sandbox' && !settings.processingEnabled) return fail(403, 'UPI test processing is disabled in Financial Management.');
    if (mode === 'live' && !settings.liveProcessingEnabled) return fail(403, 'Live UPI processing is disabled in Financial Management.');
    const [existing] = await tx.select().from(paymentOrders).where(and(eq(paymentOrders.userId, actor.id), eq(paymentOrders.mode, mode), eq(paymentOrders.requestKey, requestKey)));
    if (existing) {
      if (existing.amount !== amount || existing.channel !== channel) return fail(409, 'The request key was already used with different payment details.');
      return {order: existing, existing: true};
    }
    const [recent] = await tx.select({n: count()}).from(paymentOrders)
      .where(and(eq(paymentOrders.userId, actor.id), eq(paymentOrders.mode, mode), gte(paymentOrders.createdAt, new Date(Date.now() - 60_000))));
    if (Number(recent?.n ?? 0) >= 8) return fail(429, 'Too many payment orders. Try again in a minute.');
    const now = new Date();
    const [order] = await tx.insert(paymentOrders).values({
      userId: actor.id, mode, purpose: upiPurpose, provider: providerName, providerOrderId: `volta_${randomUUID().replace(/-/g, '')}`,
      amount, currency: 'INR', status: 'created', requestKey, channel, expiresAt: new Date(now.getTime() + 15 * 60_000),
    }).returning();
    await writeAudit(tx, actor.id, mode, 'upi_order_created', order.id, {amount, channel, purpose: upiPurpose, mode});
    return {order, existing: false};
  });
  if (prepared.existing) return orderView(prepared.order, true);
  const order = prepared.order;
  let created: Awaited<ReturnType<PaymentAdapter['createOrder']>>;
  let presented: Awaited<ReturnType<PaymentAdapter['createUpiPresentation']>>;
  try {
    created = await adapter.createOrder({orderId: order.providerOrderId, amountPaise: order.amount, customerId: actor.id, customerEmail: actor.email, customerPhone: phone, expiresAt: order.expiresAt});
    presented = await adapter.createUpiPresentation({orderId: order.providerOrderId, sessionId: created.providerSessionId, channel: channel as 'qrcode' | 'intent'});
  } catch (error) {
    const reason = safeFailure(error);
    await paymentScope(null, 'provider', liveFlag, async tx => {
      const [updated] = await tx.update(paymentOrders).set({status: 'failed', failureReason: reason, updatedAt: new Date()})
        .where(and(eq(paymentOrders.id, order.id), eq(paymentOrders.status, 'created'))).returning();
      if (updated) await writeAudit(tx, null, mode, 'upi_order_failed', order.id, {reason});
    });
    return fail(502, reason);
  }
  const updated = await paymentScope(null, 'provider', liveFlag, async tx => {
    const [row] = await tx.update(paymentOrders).set({
      providerSessionId: created.providerSessionId, upiIntent: presented.upiIntent, qrImage: presented.qrImage, channel: presented.channel,
      status: sql`case when ${paymentOrders.status} = 'created' then 'pending'::"volta_upi_order_state" else ${paymentOrders.status} end`, updatedAt: new Date(),
    }).where(eq(paymentOrders.id, order.id)).returning();
    await writeAudit(tx, actor.id, mode, 'upi_order_presented', order.id, {channel: presented.channel, amountPaise: order.amount, hasQr: Boolean(presented.qrImage), hasIntent: Boolean(presented.upiIntent)});
    return row ?? order;
  });
  return orderView(updated, true);
}

async function applyOrderStateTx(tx: Tx, orderId: string, remote: VerifiedOrder, meta: {actorId: string | null; source: string}) {
  const [order] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, orderId)).for('update');
  if (!order) return fail(404, 'Payment order not found.');
  if (remote.providerOrderId !== order.providerOrderId || remote.amountPaise !== order.amount || remote.currency !== 'INR') {
    return fail(409, 'Payment provider verification did not match the local order.');
  }
  if (remote.status === 'paid') {
    if (order.providerPaymentId) {
      if (order.providerPaymentId !== remote.providerPaymentId) return fail(409, 'A different provider payment cannot settle this order.');
      const [receipt] = await tx.select().from(paymentReceipts).where(eq(paymentReceipts.orderId, order.id));
      return {order, receipt};
    }
    if (!['created', 'pending', 'paid'].includes(order.status)) return fail(409, 'A terminal payment order cannot be settled without manual review.');
    const paidAt = remote.paidAt instanceof Date && !Number.isNaN(remote.paidAt.getTime()) ? remote.paidAt : new Date();
    const [settled] = await tx.update(paymentOrders).set({status: 'paid', providerPaymentId: remote.providerPaymentId, paidAt, failureReason: null, updatedAt: new Date()})
      .where(eq(paymentOrders.id, order.id)).returning();
    const receiptNo = `VOLTA-UPI-${order.mode === 'live' ? 'LIVE' : 'TEST'}-${order.id.slice(0, 8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;
    await tx.insert(paymentReceipts).values({
      orderId: order.id, userId: order.userId, mode: order.mode, receiptNo, amount: order.amount, currency: 'INR',
      providerPaymentId: remote.providerPaymentId, paidAt,
    }).onConflictDoNothing();
    const [receipt] = await tx.select().from(paymentReceipts).where(eq(paymentReceipts.orderId, order.id));
    await tx.insert(paymentLedger).values({
      userId: order.userId, mode: order.mode, orderId: order.id, reference: `order:${order.id}:paid`, kind: 'non_gaming_payment',
      available: order.amount, clearing: -order.amount,
    }).onConflictDoNothing();
    await writeAudit(tx, meta.actorId, order.mode, 'upi_payment_verified', order.id, {
      providerPaymentId: remote.providerPaymentId, amountPaise: order.amount, currency: 'INR', source: meta.source, purpose: order.purpose,
    });
    return {order: settled ?? order, receipt};
  }
  if (remote.status === 'failed' || remote.status === 'expired') {
    if (['created', 'pending'].includes(order.status)) {
      const [closed] = await tx.update(paymentOrders).set({status: remote.status, failureReason: remote.status === 'expired' ? 'Payment order expired.' : (remote.reason || 'Payment failed.'), updatedAt: new Date()})
        .where(eq(paymentOrders.id, order.id)).returning();
      await writeAudit(tx, meta.actorId, order.mode, 'upi_order_closed', order.id, {status: remote.status, source: meta.source});
      return {order: closed ?? order};
    }
    return {order};
  }
  return {order};
}

export async function applyOrderState(orderId: string, remote: VerifiedOrder, meta: {actorId: string | null; source: string}, options: ServiceOptions = {}) {
  const liveFlag = liveApproved(options);
  return paymentScope(null, 'provider', liveFlag, async tx => {
    const [order] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, orderId));
    if (!order) return fail(404, 'Payment order not found.');
    if (order.mode === 'live' && !liveFlag) return fail(403, 'Live payment processing is not approved on this deployment.');
    return applyOrderStateTx(tx, orderId, remote, meta);
  });
}

export async function verifyUpiOrder(actor: Principal, id: string, options: ServiceOptions = {}) {
  const current = await readUpiOrder(actor, id);
  if (['paid', 'failed', 'expired', 'refund_requested', 'refund_approved', 'partially_refunded', 'refunded', 'cancelled'].includes(current.status)) return current;
  const liveFlag = liveApproved(options);
  if (current.mode === 'live' && !liveFlag) return fail(403, 'Live payment processing is not approved on this deployment.');
  const adapter = adapterFor(current.mode as Mode, options, false);
  let remote: VerifiedOrder;
  try {
    remote = await adapter.verifyOrderPayment(current.providerOrderId, current.amount);
  } catch (error) {
    return fail(502, safeFailure(error));
  }
  if (remote.status === 'pending') return readUpiOrder(actor, id);
  await applyOrderState(id, remote, {actorId: actor.id, source: 'client_verify'}, options);
  return readUpiOrder(actor, id);
}

export async function requestUpiRefund(actor: Principal, orderId: string, input: Record<string, unknown>, options: ServiceOptions = {}) {
  const liveFlag = liveApproved(options);
  let amount: number | null = null;
  if (input.amountPaise !== undefined || input.amount !== undefined) {
    try { amount = Number.isSafeInteger(input.amountPaise) ? Number(input.amountPaise) : rupeesToPaise(input.amount); } catch { return fail(400, 'Enter a valid refund amount with up to two decimals.'); }
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) return fail(400, 'Give a refund reason between 3 and 500 characters.');
  const requestKey = input.requestKey === undefined ? randomUUID() : uuid(input.requestKey);
  return paymentScope(actor, 'player', liveFlag, async tx => {
    const [order] = await tx.select().from(paymentOrders).where(and(eq(paymentOrders.id, orderId), eq(paymentOrders.userId, actor.id))).for('update');
    if (!order) return fail(404, 'Payment order not found.');
    if (order.mode === 'live' && !liveFlag) return fail(403, 'Live payment processing is not approved on this deployment.');
    if (!paidStates.includes(order.status) || !order.providerPaymentId) return fail(409, 'Only a verified, settled payment can be refunded.');
    if (order.status === 'refunded') return fail(409, 'This payment is already refunded.');
    const requestedAmount = amount ?? order.amount;
    if (!Number.isSafeInteger(requestedAmount) || requestedAmount < 1 || requestedAmount > order.amount) return fail(400, 'The refund amount must be between ₹0.01 and the settled payment amount.');
    const [duplicate] = await tx.select().from(paymentRefunds).where(and(eq(paymentRefunds.userId, actor.id), eq(paymentRefunds.mode, order.mode), eq(paymentRefunds.requestKey, requestKey)));
    if (duplicate) {
      if (duplicate.orderId !== order.id || duplicate.amount !== requestedAmount || duplicate.reason !== reason) return fail(409, 'The request key was already used with different refund details.');
      return refundView(duplicate);
    }
    const [active] = await tx.select().from(paymentRefunds).where(and(eq(paymentRefunds.orderId, order.id), inArray(paymentRefunds.status, ['requested', 'approved', 'processing', 'succeeded'])));
    if (active) return fail(409, 'A refund for this payment is already in progress or completed.');
    const [refund] = await tx.insert(paymentRefunds).values({
      orderId: order.id, userId: actor.id, mode: order.mode, amount: requestedAmount, currency: 'INR', status: 'requested', reason, requestKey,
    }).returning();
    if (order.status === 'paid') await tx.update(paymentOrders).set({status: 'refund_requested', updatedAt: new Date()}).where(eq(paymentOrders.id, order.id));
    await writeAudit(tx, actor.id, order.mode, 'upi_refund_requested', refund.id, {orderId: order.id, amountPaise: requestedAmount, destination: 'original_payment_method'});
    return refundView(refund);
  });
}

export async function reviewUpiRefund(actor: Principal, refundId: string, decision: string, note: string | undefined, options: ServiceOptions = {}) {
  if (decision !== 'approve' && decision !== 'reject') return fail(400, 'Choose approve or reject.');
  const liveFlag = liveApproved(options);
  const reviewed = await paymentScope(actor, 'staff', liveFlag, async tx => {
    const [refund] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.id, refundId)).for('update');
    if (!refund) return fail(404, 'Refund request not found.');
    if (refund.userId === actor.id) return fail(403, 'You cannot review your own refund request.');
    if (refund.status !== 'requested') return fail(409, 'This refund request has already been reviewed.');
    if (refund.mode === 'live' && !liveFlag) return fail(403, 'Live payment processing is not approved on this deployment.');
    const [order] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, refund.orderId)).for('update');
    const [updated] = await tx.update(paymentRefunds).set({
      status: decision === 'approve' ? 'approved' : 'rejected', reviewedBy: actor.id, reviewedAt: new Date(), updatedAt: new Date(),
    }).where(eq(paymentRefunds.id, refundId)).returning();
    const safeNote = typeof note === 'string' ? note.trim().slice(0, 300) : null;
    if (decision === 'reject') {
      if (order?.status === 'refund_requested') await tx.update(paymentOrders).set({status: 'paid', updatedAt: new Date()}).where(eq(paymentOrders.id, order.id));
      await writeAudit(tx, actor.id, refund.mode, 'upi_refund_rejected', refund.id, {orderId: refund.orderId, note: safeNote});
      return {refund: updated, process: false};
    }
    if (order?.status === 'refund_requested') await tx.update(paymentOrders).set({status: 'refund_approved', updatedAt: new Date()}).where(eq(paymentOrders.id, order.id));
    await writeAudit(tx, actor.id, refund.mode, 'upi_refund_approved', refund.id, {orderId: refund.orderId, amountPaise: refund.amount, note: safeNote});
    return {refund: updated, process: true};
  });
  if (!reviewed.process) return {refund: refundView(reviewed.refund), payout: null, order: null, warning: null};
  return processUpiRefund(actor, refundId, options);
}

export async function applyRefundStateTx(tx: Tx, payoutId: string, remote: VerifiedRefund, meta: {actorId: string | null; source: string}) {
  const [payout] = await tx.select().from(paymentPayouts).where(eq(paymentPayouts.id, payoutId)).for('update');
  if (!payout) return fail(404, 'Refund payout not found.');
  const [refund] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.id, payout.refundId)).for('update');
  if (!refund) return fail(404, 'Refund request not found.');
  const [order] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, payout.orderId)).for('update');
  if (!order) return fail(404, 'Payment order not found.');
  if (remote.merchantRefundId !== payout.merchantRefundId || remote.amountPaise !== payout.amount) {
    return fail(409, 'Payment provider refund verification did not match the local payout.');
  }
  if (payout.status === 'succeeded') return {refund: refundView(refund), payout: payoutView(payout), order: orderView(order)};
  const mapped = remote.status === 'succeeded' ? 'succeeded' : remote.status === 'failed' ? 'failed' : 'processing';
  const failure = mapped === 'failed' ? (remote.providerStatus || 'Provider rejected the refund payout.') : null;
  const [updatedPayout] = await tx.update(paymentPayouts).set({
    status: mapped, providerRefundId: remote.providerRefundId ?? payout.providerRefundId, failureReason: failure,
    processedAt: mapped === 'processing' ? payout.processedAt : new Date(), updatedAt: new Date(),
  }).where(eq(paymentPayouts.id, payout.id)).returning();
  let nextOrder = order;
  let nextRefund: Refund;
  if (mapped === 'succeeded') {
    [nextRefund] = await tx.update(paymentRefunds).set({
      status: 'succeeded', merchantRefundId: refund.merchantRefundId ?? payout.merchantRefundId, providerRefundId: remote.providerRefundId ?? refund.providerRefundId,
      providerStatus: remote.providerStatus, failureReason: null, updatedAt: new Date(),
    }).where(eq(paymentRefunds.id, refund.id)).returning();
    await tx.insert(paymentLedger).values({
      userId: refund.userId, mode: refund.mode, orderId: order.id, refundId: refund.id, reference: `refund:${refund.id}:settled`,
      kind: 'non_gaming_refund', available: -refund.amount, clearing: refund.amount,
    }).onConflictDoNothing();
    const nextStatus = refund.amount >= order.amount ? 'refunded' : 'partially_refunded';
    const [changed] = await tx.update(paymentOrders).set({status: nextStatus, updatedAt: new Date()}).where(eq(paymentOrders.id, order.id)).returning();
    nextOrder = changed ?? order;
    await writeAudit(tx, meta.actorId, refund.mode, 'upi_refund_settled', refund.id, {
      orderId: order.id, payoutId: payout.id, amountPaise: refund.amount, currency: 'INR', destination: 'original_payment_method', source: meta.source,
    });
  } else if (mapped === 'failed') {
    [nextRefund] = await tx.update(paymentRefunds).set({
      status: 'failed', merchantRefundId: refund.merchantRefundId ?? payout.merchantRefundId, providerRefundId: remote.providerRefundId ?? refund.providerRefundId,
      providerStatus: remote.providerStatus, failureReason: failure, updatedAt: new Date(),
    }).where(eq(paymentRefunds.id, refund.id)).returning();
    if (['refund_requested', 'refund_approved'].includes(order.status)) {
      const [changed] = await tx.update(paymentOrders).set({status: 'paid', updatedAt: new Date()}).where(eq(paymentOrders.id, order.id)).returning();
      nextOrder = changed ?? order;
    }
    await writeAudit(tx, meta.actorId, refund.mode, 'upi_refund_failed', refund.id, {orderId: order.id, payoutId: payout.id, reason: failure, source: meta.source});
  } else {
    [nextRefund] = await tx.update(paymentRefunds).set({
      status: 'processing', merchantRefundId: refund.merchantRefundId ?? payout.merchantRefundId, providerRefundId: remote.providerRefundId ?? refund.providerRefundId,
      providerStatus: remote.providerStatus, updatedAt: new Date(),
    }).where(eq(paymentRefunds.id, refund.id)).returning();
    if (refund.status !== 'processing') await writeAudit(tx, meta.actorId, refund.mode, 'upi_refund_processing', refund.id, {orderId: order.id, payoutId: payout.id, source: meta.source});
  }
  return {refund: refundView(nextRefund), payout: payoutView(updatedPayout ?? payout), order: orderView(nextOrder)};
}

export async function applyRefundState(payoutId: string, remote: VerifiedRefund, meta: {actorId: string | null; source: string}, options: ServiceOptions = {}) {
  const liveFlag = liveApproved(options);
  return paymentScope(null, 'provider', liveFlag, async tx => {
    const [payout] = await tx.select().from(paymentPayouts).where(eq(paymentPayouts.id, payoutId));
    if (!payout) return fail(404, 'Refund payout not found.');
    if (payout.mode === 'live' && !liveFlag) return fail(403, 'Live payment processing is not approved on this deployment.');
    return applyRefundStateTx(tx, payoutId, remote, meta);
  });
}

export async function processUpiRefund(actor: Principal, refundId: string, options: ServiceOptions = {}) {
  const liveFlag = liveApproved(options);
  const info = await paymentScope(actor, 'staff', liveFlag, async tx => {
    const [refund] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.id, refundId));
    if (!refund) return fail(404, 'Refund request not found.');
    const [order] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, refund.orderId));
    if (!order) return fail(404, 'Payment order not found.');
    const [payout] = await tx.select().from(paymentPayouts).where(eq(paymentPayouts.refundId, refund.id));
    return {refund, order, payout};
  });
  if (info.refund.status === 'requested') return fail(409, 'Approve the refund before processing a payout.');
  if (['rejected', 'cancelled'].includes(info.refund.status)) return fail(409, 'This refund request is closed.');
  if (info.refund.status === 'succeeded') return {refund: refundView(info.refund), payout: info.payout ? payoutView(info.payout) : null, order: orderView(info.order), warning: null};
  if (info.refund.mode === 'live' && !liveFlag) return fail(403, 'Live payment processing is not approved on this deployment.');
  const adapter = adapterFor(info.refund.mode, options, false);
  if (info.refund.status === 'processing' || info.refund.status === 'failed') {
    if (!info.payout) return fail(409, 'This refund has no payout record. Request a new refund.');
    try {
      const remote = await adapter.fetchRefund(info.order.providerOrderId, info.payout.merchantRefundId, info.payout.amount);
      return {...await applyRefundState(info.payout.id, remote, {actorId: actor.id, source: 'admin_reconcile'}, options), warning: null};
    } catch (error) {
      if (error instanceof DomainError) throw error;
      return fail(409, 'This refund is not active at the provider. Request a new refund from the customer.');
    }
  }
  if (info.refund.status !== 'approved') return fail(409, 'This refund is not approved for payout.');
  if (!info.order.providerPaymentId) return fail(409, 'Only a verified settled payment can be refunded.');
  if (info.refund.amount <= 0 || info.refund.amount > info.order.amount) return fail(409, 'Refund amount exceeds the settled payment.');
  const started = await paymentScope(actor, 'staff', liveFlag, async tx => {
    const [refund] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.id, refundId)).for('update');
    if (!refund) return fail(404, 'Refund request not found.');
    if (refund.status === 'succeeded') return {done: true, refund, order: info.order, payout: info.payout};
    if (!['approved', 'processing', 'failed'].includes(refund.status)) return fail(409, 'This refund is no longer eligible for payout.');
    const [order] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, refund.orderId)).for('update');
    if (!order || !order.providerPaymentId) return fail(409, 'Only a verified settled payment can be refunded.');
    const merchantRefundId = refund.merchantRefundId ?? `volta_r_${refund.id.replace(/-/g, '')}`;
    const idempotencyKey = `volta-refund-${refund.id.replace(/-/g, '')}`;
    await tx.insert(paymentPayouts).values({
      refundId: refund.id, orderId: refund.orderId, userId: refund.userId, mode: refund.mode, provider: providerName, merchantRefundId,
      amount: refund.amount, currency: 'INR', status: 'processing', idempotencyKey,
    }).onConflictDoNothing();
    const [payout] = await tx.select().from(paymentPayouts).where(eq(paymentPayouts.refundId, refund.id)).for('update');
    if (!payout) return fail(500, 'The refund payout record could not be created.');
    if (payout.status === 'succeeded') return {done: true, refund, order, payout};
    const [updatedPayout] = await tx.update(paymentPayouts).set({status: 'processing', failureReason: null, updatedAt: new Date()}).where(eq(paymentPayouts.id, payout.id)).returning();
    const [updatedRefund] = await tx.update(paymentRefunds).set({status: 'processing', merchantRefundId: payout.merchantRefundId, failureReason: null, updatedAt: new Date()}).where(eq(paymentRefunds.id, refund.id)).returning();
    await writeAudit(tx, actor.id, refund.mode, 'upi_refund_payout_started', refund.id, {
      payoutId: payout.id, amountPaise: payout.amount, merchantRefundId: payout.merchantRefundId, destination: 'original_payment_method',
    });
    return {done: false, refund: updatedRefund, order, payout: updatedPayout};
  });
  if (started.done) return {refund: refundView(started.refund), payout: started.payout ? payoutView(started.payout) : null, order: orderView(started.order), warning: null};
  const payout = started.payout;
  let remote: VerifiedRefund;
  try {
    remote = await adapter.createRefund(started.order.providerOrderId, {
      refundId: payout.merchantRefundId, amountPaise: payout.amount, note: started.refund.reason, idempotencyKey: payout.idempotencyKey,
    });
  } catch (error) {
    const reason = safeFailure(error);
    await paymentScope(actor, 'staff', liveFlag, async tx => {
      const [currentPayout] = await tx.select().from(paymentPayouts).where(eq(paymentPayouts.id, payout.id)).for('update');
      if (currentPayout && currentPayout.status !== 'succeeded') await tx.update(paymentPayouts).set({status: 'failed', failureReason: reason, updatedAt: new Date()}).where(eq(paymentPayouts.id, payout.id));
      const [currentRefund] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.id, refundId)).for('update');
      if (currentRefund && !['succeeded', 'rejected'].includes(currentRefund.status)) await tx.update(paymentRefunds).set({status: 'approved', failureReason: reason, updatedAt: new Date()}).where(eq(paymentRefunds.id, refundId));
      await writeAudit(tx, actor.id, started.refund.mode, 'upi_refund_payout_failed', refundId, {reason});
    });
    return {
      refund: refundView({...started.refund, status: 'approved', failureReason: reason}),
      payout: payoutView({...payout, status: 'failed', failureReason: reason}), order: orderView(started.order), warning: reason,
    };
  }
  const applied = await applyRefundState(payout.id, remote, {actorId: actor.id, source: 'admin_payout'}, options);
  return {...applied, warning: remote.status === 'failed' ? 'The provider rejected the refund payout.' : null};
}

export async function handleUpiWebhook(raw: Buffer | string, signature: string | undefined, timestamp: string | undefined, options: ServiceOptions = {}) {
  const env = options.env ?? process.env;
  const verifier = createCashfreeAdapter({env, fetchImpl: options.fetchImpl, now: options.now});
  const event = verifier.verifyWebhook(raw, signature, timestamp);
  if (!event.valid) {
    if (event.code === 'not_configured') return fail(503, 'UPI webhook signing is not configured.');
    return fail(401, 'Invalid or expired UPI webhook signature.');
  }
  const [seen] = await paymentScope(null, 'provider', liveApproved(options), tx => tx.select().from(paymentWebhookEvents)
    .where(and(eq(paymentWebhookEvents.provider, providerName), eq(paymentWebhookEvents.eventKey, event.eventKey))));
  if (seen) return {received: true, duplicate: true};
  if (event.refundId) {
    const bundle = await paymentScope(null, 'provider', liveApproved(options), async tx => {
      const [payout] = await tx.select().from(paymentPayouts).where(eq(paymentPayouts.merchantRefundId, event.refundId));
      if (!payout) return null;
      const [refund] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.id, payout.refundId));
      const [order] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, payout.orderId));
      return refund && order ? {payout, refund, order} : null;
    });
    if (!bundle) return fail(404, 'Refund payout not found.');
    if (bundle.payout.mode === 'live' && !liveApproved(options)) return fail(403, 'Live payment processing is not approved on this deployment.');
    const adapter = adapterFor(bundle.payout.mode, options, false);
    let remote: VerifiedRefund;
    try { remote = await adapter.fetchRefund(bundle.order.providerOrderId, bundle.payout.merchantRefundId, bundle.payout.amount); }
    catch (error) { return fail(502, safeFailure(error)); }
    const result = await paymentScope(null, 'provider', bundle.payout.mode === 'live' ? liveApproved(options) : false, async tx => {
      const [inserted] = await tx.insert(paymentWebhookEvents).values({
        mode: bundle.payout.mode, provider: providerName, eventKey: event.eventKey, eventType: event.type, providerOrderId: bundle.order.providerOrderId,
        providerPaymentId: bundle.order.providerPaymentId, signatureVerified: true, outcome: 'processed', summary: {...event.summary, verified: 'refund'}, processedAt: new Date(),
      }).onConflictDoNothing().returning();
      if (!inserted) return {duplicate: true};
      return {...await applyRefundStateTx(tx, bundle.payout.id, remote, {actorId: null, source: 'webhook'}), duplicate: false};
    });
    return result.duplicate ? {received: true, duplicate: true} : {received: true, duplicate: false, processed: true, refund: result.refund};
  }
  if (!event.orderId) return {received: true, ignored: true};
  const [order] = await paymentScope(null, 'provider', liveApproved(options), tx => tx.select().from(paymentOrders).where(eq(paymentOrders.providerOrderId, event.orderId)).limit(1));
  if (!order) return fail(404, 'Payment order not found.');
  if (order.mode === 'live' && !liveApproved(options)) return fail(403, 'Live payment processing is not approved on this deployment.');
  const adapter = adapterFor(order.mode, options, false);
  let remote: VerifiedOrder;
  try { remote = await adapter.verifyOrderPayment(order.providerOrderId, order.amount); }
  catch (error) { return fail(502, safeFailure(error)); }
  const result = await paymentScope(null, 'provider', order.mode === 'live' ? liveApproved(options) : false, async tx => {
    const [inserted] = await tx.insert(paymentWebhookEvents).values({
      mode: order.mode, provider: providerName, eventKey: event.eventKey, eventType: event.type, providerOrderId: order.providerOrderId,
      providerPaymentId: remote.status === 'paid' ? remote.providerPaymentId : event.providerPaymentId, signatureVerified: true, outcome: 'processed',
      summary: {...event.summary, verified: remote.status}, processedAt: new Date(),
    }).onConflictDoNothing().returning();
    if (!inserted) return {duplicate: true};
    return {...await applyOrderStateTx(tx, order.id, remote, {actorId: null, source: 'webhook'}), duplicate: false};
  });
  return result.duplicate ? {received: true, duplicate: true} : {received: true, duplicate: false, processed: true, status: result.order.status};
}

async function daySummary(tx: Tx, mode: Mode, day: Date) {
  const start = new Date(`${day.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const end = new Date(start.getTime() + 86_400_000);
  const [paid] = await tx.select({n: count(), total: sql<string>`coalesce(sum(${paymentOrders.amount}),0)::text`}).from(paymentOrders)
    .where(and(eq(paymentOrders.mode, mode), isNotNull(paymentOrders.providerPaymentId), gte(paymentOrders.paidAt, start), lt(paymentOrders.paidAt, end)));
  const [refunded] = await tx.select({n: count(), total: sql<string>`coalesce(sum(${paymentRefunds.amount}),0)::text`}).from(paymentRefunds)
    .where(and(eq(paymentRefunds.mode, mode), eq(paymentRefunds.status, 'succeeded'), gte(paymentRefunds.updatedAt, start), lt(paymentRefunds.updatedAt, end)));
  const [ledger] = await tx.select({n: count(), available: sql<string>`coalesce(sum(${paymentLedger.available}),0)::text`, clearing: sql<string>`coalesce(sum(${paymentLedger.clearing}),0)::text`}).from(paymentLedger)
    .where(and(eq(paymentLedger.mode, mode), gte(paymentLedger.createdAt, start), lt(paymentLedger.createdAt, end)));
  return {
    date: start.toISOString().slice(0, 10), mode, currency: 'INR', ordersPaid: Number(paid?.n ?? 0), paidPaise: Number(paid?.total ?? 0),
    refundsSucceeded: Number(refunded?.n ?? 0), refundedPaise: Number(refunded?.total ?? 0), netPaise: Number(paid?.total ?? 0) - Number(refunded?.total ?? 0),
    ledgerPostings: Number(ledger?.n ?? 0), ledgerAvailablePaise: Number(ledger?.available ?? 0), ledgerClearingPaise: Number(ledger?.clearing ?? 0),
  };
}

async function dayReport(tx: Tx, mode: Mode, day: Date) {
  const summary = await daySummary(tx, mode, day);
  const [allPaid] = await tx.select({n: count(), total: sql<string>`coalesce(sum(${paymentOrders.amount}),0)::text`}).from(paymentOrders)
    .where(and(eq(paymentOrders.mode, mode), isNotNull(paymentOrders.providerPaymentId)));
  const [receiptsAll] = await tx.select({n: count()}).from(paymentReceipts).where(eq(paymentReceipts.mode, mode));
  const [paymentEntries] = await tx.select({n: count()}).from(paymentLedger).where(and(eq(paymentLedger.mode, mode), eq(paymentLedger.kind, 'non_gaming_payment')));
  const [refundsAll] = await tx.select({n: count(), total: sql<string>`coalesce(sum(${paymentRefunds.amount}),0)::text`}).from(paymentRefunds)
    .where(and(eq(paymentRefunds.mode, mode), eq(paymentRefunds.status, 'succeeded')));
  const [refundEntries] = await tx.select({n: count()}).from(paymentLedger).where(and(eq(paymentLedger.mode, mode), eq(paymentLedger.kind, 'non_gaming_refund')));
  const [balance] = await tx.select({available: sql<string>`coalesce(sum(${paymentLedger.available}),0)::text`, clearing: sql<string>`coalesce(sum(${paymentLedger.clearing}),0)::text`}).from(paymentLedger)
    .where(eq(paymentLedger.mode, mode));
  const available = Number(balance?.available ?? 0);
  const clearing = Number(balance?.clearing ?? 0);
  const paidTotal = Number(allPaid?.total ?? 0);
  const refundedTotal = Number(refundsAll?.total ?? 0);
  const missingReceipts = Number(allPaid?.n ?? 0) - Number(receiptsAll?.n ?? 0);
  const missingPaymentEntries = Number(allPaid?.n ?? 0) - Number(paymentEntries?.n ?? 0);
  const missingRefundEntries = Number(refundsAll?.n ?? 0) - Number(refundEntries?.n ?? 0);
  const ledgerBalanced = available + clearing === 0;
  const balanceMatchesSettlements = available === paidTotal - refundedTotal;
  const issues: string[] = [];
  if (!ledgerBalanced) issues.push(`Ledger debits and credits differ by ${available + clearing} paise.`);
  if (!balanceMatchesSettlements) issues.push(`Customer balance differs from settled payments minus refunds by ${available - (paidTotal - refundedTotal)} paise.`);
  if (missingReceipts !== 0) issues.push(`${missingReceipts} settled orders are missing receipts.`);
  if (missingPaymentEntries !== 0) issues.push(`${missingPaymentEntries} settled orders are missing payment ledger entries.`);
  if (missingRefundEntries !== 0) issues.push(`${missingRefundEntries} settled refunds are missing refund ledger entries.`);
  return {
    ...summary,
    controls: {
      ledgerBalanced, balanceMatchesSettlements, balancePaise: available, clearingPaise: clearing, paidTotalPaise: paidTotal, refundedTotalPaise: refundedTotal,
      missingReceipts, missingPaymentEntries, missingRefundEntries,
    },
    balanced: ledgerBalanced && balanceMatchesSettlements && missingReceipts === 0 && missingPaymentEntries === 0 && missingRefundEntries === 0,
    issues,
  };
}

export async function readUpiReconciliation(actor: Principal, mode: Mode, dayText?: string, options: ServiceOptions = {}) {
  if (mode !== 'sandbox' && mode !== 'live') return fail(400, 'Choose a valid payment mode.');
  let day = new Date();
  if (dayText !== undefined && dayText !== '') {
    if (typeof dayText !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayText)) return fail(400, 'Choose a valid UTC date (YYYY-MM-DD).');
    day = new Date(`${dayText}T00:00:00.000Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== dayText) return fail(400, 'Choose a valid UTC date (YYYY-MM-DD).');
  }
  return paymentScope(actor, 'staff', false, tx => dayReport(tx, mode, day));
}

export async function readFinance(actor: Principal, mode: Mode, options: ServiceOptions = {}) {
  if (mode !== 'sandbox' && mode !== 'live') return fail(400, 'Choose a valid payment mode.');
  return paymentScope(actor, 'staff', false, async tx => {
    const settings = await settingsRow(tx);
    const provider = upiProviderStatus(options.env ?? process.env);
    const [orders, refunds, payouts, events, failedOrders, auditRows] = await Promise.all([
      tx.select().from(paymentOrders).where(eq(paymentOrders.mode, mode)).orderBy(desc(paymentOrders.createdAt)).limit(150),
      tx.select().from(paymentRefunds).where(eq(paymentRefunds.mode, mode)).orderBy(desc(paymentRefunds.createdAt)).limit(100),
      tx.select().from(paymentPayouts).where(eq(paymentPayouts.mode, mode)).orderBy(desc(paymentPayouts.createdAt)).limit(100),
      tx.select().from(paymentWebhookEvents).where(eq(paymentWebhookEvents.mode, mode)).orderBy(desc(paymentWebhookEvents.receivedAt)).limit(100),
      tx.select().from(paymentOrders).where(and(eq(paymentOrders.mode, mode), inArray(paymentOrders.status, ['failed', 'expired']))).orderBy(desc(paymentOrders.createdAt)).limit(100),
      tx.select().from(auditLog).where(eq(auditLog.mode, mode)).orderBy(desc(auditLog.createdAt)).limit(200),
    ]);
    const now = new Date();
    const today = await dayReport(tx, mode, now);
    const last7 = [];
    for (let offset = 6; offset >= 0; offset--) last7.push(await daySummary(tx, mode, new Date(now.getTime() - offset * 86_400_000)));
    return {
      mode, currency: 'INR', purpose: upiPurpose, provider, providerReady: provider.configured && provider.environment === (mode === 'live' ? 'live' : 'sandbox'),
      settings: settingsView(settings),
      orders: orders.map(row => ({...orderView(row), userId: row.userId})),
      refunds: refunds.map(row => ({...refundView(row), userId: row.userId})),
      payouts: payouts.map(row => ({...payoutView(row), userId: row.userId})),
      failedOrders: failedOrders.map(row => ({...orderView(row), userId: row.userId})),
      webhookEvents: events.map(row => ({
        id: row.id, mode: row.mode, provider: row.provider, eventType: row.eventType, providerOrderId: row.providerOrderId, providerPaymentId: row.providerPaymentId,
        signatureVerified: row.signatureVerified, outcome: row.outcome, summary: row.summary, receivedAt: row.receivedAt, processedAt: row.processedAt,
      })),
      reconciliation: {today, last7},
      audit: auditRows.filter(row => /^(upi_|payment_|admin_refund)/.test(row.action)),
    };
  });
}

export async function updateFinanceSettings(actor: Principal, input: Record<string, unknown>, options: ServiceOptions = {}) {
  const hasProcessing = typeof input.processingEnabled === 'boolean';
  const hasLive = typeof input.liveProcessingEnabled === 'boolean';
  if (!hasProcessing && !hasLive) return fail(400, 'Provide processingEnabled or liveProcessingEnabled.');
  const provider = upiProviderStatus(options.env ?? process.env);
  return paymentScope(actor, 'staff', false, async tx => {
    await tx.insert(paymentSettings).values({id: 1}).onConflictDoNothing();
    const [current] = await tx.select().from(paymentSettings).where(eq(paymentSettings.id, 1)).for('update');
    const processingEnabled = hasProcessing ? Boolean(input.processingEnabled) : current.processingEnabled;
    const liveProcessingEnabled = hasLive ? Boolean(input.liveProcessingEnabled) : current.liveProcessingEnabled;
    if (processingEnabled && !current.processingEnabled && (provider.environment !== 'sandbox' || !provider.configured)) {
      return fail(409, 'Configure Cashfree sandbox credentials before enabling sandbox payment processing.');
    }
    if (liveProcessingEnabled && !current.liveProcessingEnabled && !provider.liveAllowed) {
      return fail(409, 'Live payments remain locked until live credentials, the live enablement flag and deployment verification are complete.');
    }
    const [updated] = await tx.update(paymentSettings).set({processingEnabled, liveProcessingEnabled, updatedBy: actor.id, updatedAt: new Date()})
      .where(eq(paymentSettings.id, 1)).returning();
    await writeAudit(tx, actor.id, 'sandbox', 'payment_settings_changed', 'payment_settings',
      {processingEnabled, liveProcessingEnabled, provider: updated.provider, environment: provider.environment});
    return {settings: settingsView(updated), provider};
  });
}

export async function reconcileUpiPayments(actor: Principal, mode: Mode, options: ServiceOptions = {}) {
  if (mode !== 'sandbox' && mode !== 'live') return fail(400, 'Choose a valid payment mode.');
  const liveFlag = mode === 'live' ? liveApproved(options) : false;
  if (mode === 'live' && !liveFlag) return fail(403, 'Live payment processing is not approved on this deployment.');
  const adapter = adapterFor(mode, options, false);
  const pendingOrders = await paymentScope(actor, 'staff', liveFlag, tx => tx.select().from(paymentOrders)
    .where(and(eq(paymentOrders.mode, mode), inArray(paymentOrders.status, ['created', 'pending']))).orderBy(desc(paymentOrders.createdAt)).limit(15));
  const processingRefunds = await paymentScope(actor, 'staff', liveFlag, tx => tx.select().from(paymentRefunds)
    .where(and(eq(paymentRefunds.mode, mode), eq(paymentRefunds.status, 'processing'))).orderBy(desc(paymentRefunds.createdAt)).limit(15));
  const results: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];
  for (const order of pendingOrders) {
    try {
      const remote = await adapter.verifyOrderPayment(order.providerOrderId, order.amount);
      if (remote.status === 'pending') results.push({type: 'order', id: order.id, status: 'pending'});
      else {
        const applied = await applyOrderState(order.id, remote, {actorId: actor.id, source: 'admin_reconcile'}, options);
        results.push({type: 'order', id: order.id, status: applied.order.status});
      }
    } catch (error) { errors.push({type: 'order', id: order.id, error: safeFailure(error)}); }
  }
  for (const refund of processingRefunds) {
    try {
      const bundle = await paymentScope(actor, 'staff', liveFlag, async tx => {
        const [payout] = await tx.select().from(paymentPayouts).where(eq(paymentPayouts.refundId, refund.id));
        const [order] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, refund.orderId));
        return payout && order ? {payout, order} : null;
      });
      if (!bundle) { errors.push({type: 'refund', id: refund.id, error: 'Refund payout record is missing.'}); continue; }
      const remote = await adapter.fetchRefund(bundle.order.providerOrderId, bundle.payout.merchantRefundId, bundle.payout.amount);
      const applied = await applyRefundState(bundle.payout.id, remote, {actorId: actor.id, source: 'admin_reconcile'}, options);
      results.push({type: 'refund', id: refund.id, status: applied.refund.status});
    } catch (error) { errors.push({type: 'refund', id: refund.id, error: safeFailure(error)}); }
  }
  await paymentScope(actor, 'staff', liveFlag, async tx => {
    await writeAudit(tx, actor.id, mode, 'upi_reconciliation_run', mode, {ordersChecked: pendingOrders.length, refundsChecked: processingRefunds.length, errors: errors.length});
  });
  return {mode, checkedAt: new Date().toISOString(), ordersChecked: pendingOrders.length, refundsChecked: processingRefunds.length, results, errors};
}
