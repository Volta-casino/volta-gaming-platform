import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { upiChannels, upiLimits, upiPurpose } from '../src/wallet-policy.js';

export type ProviderEnvironment = 'sandbox' | 'live';
export type UpiChannel = 'qrcode' | 'intent';
export type PaymentMode = 'sandbox' | 'live';

const BASES: Record<ProviderEnvironment, string> = {
  sandbox: 'https://sandbox.cashfree.com/pg',
  live: 'https://api.cashfree.com/pg',
};
const DEFAULT_VERSION = '2023-08-01';
export const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

export class ProviderError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
  }
}

type CashfreeSettings = {
  clientId: string; clientSecret: string; webhookSecret: string; environment: ProviderEnvironment;
  apiVersion: string; publicUrl: string | null; liveGate: boolean; configured: boolean; webhookConfigured: boolean;
};

function cleanUrl(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.origin + url.pathname.replace(/\/$/, '');
  } catch { return null; }
}

export function cashfreeSettings(env: Record<string, string | undefined> = process.env): CashfreeSettings {
  const clientId = (env.CASHFREE_CLIENT_ID || env.CASHFREE_APP_ID || '').trim();
  const clientSecret = (env.CASHFREE_CLIENT_SECRET || env.CASHFREE_SECRET_KEY || '').trim();
  const webhookSecret = (env.CASHFREE_WEBHOOK_SECRET || clientSecret || '').trim();
  const environment: ProviderEnvironment = ['live', 'production'].includes(String(env.CASHFREE_ENV || '').toLowerCase()) ? 'live' : 'sandbox';
  return {
    clientId, clientSecret, webhookSecret, environment,
    apiVersion: (env.CASHFREE_API_VERSION || DEFAULT_VERSION).trim(), publicUrl: cleanUrl(env.VOLTA_PUBLIC_URL),
    liveGate: env.VOLTA_LIVE_PAYMENTS_ENABLED === 'true', configured: Boolean(clientId && clientSecret),
    webhookConfigured: Boolean(webhookSecret),
  };
}

export function upiProviderStatus(env: Record<string, string | undefined> = process.env) {
  const settings = cashfreeSettings(env);
  return {
    provider: 'cashfree', environment: settings.environment, configured: settings.configured, webhookConfigured: settings.webhookConfigured,
    liveAllowed: settings.liveGate && settings.environment === 'live' && settings.configured,
    currency: 'INR', purpose: upiPurpose, channels: upiChannels, minAmounts: {sandbox: upiLimits.sandbox.min, live: upiLimits.live.min},
  };
}

export function rupeesToPaise(value: unknown) {
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid amount.');
    text = value.toFixed(2);
  } else text = String(value ?? '').trim();
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new Error('Invalid amount.');
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

export const paiseToRupees = (paise: number) => Number((paise / 100).toFixed(2));

function providerSummary(body: any) {
  const raw = body && typeof body === 'object' ? [body.message, body.code].filter(Boolean).join(' ') : '';
  const detail = String(raw).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  return detail ? `: ${detail}` : '';
}

function resultStatus(status: unknown): 'succeeded' | 'processing' | 'failed' | 'pending' {
  const value = String(status || '').toUpperCase();
  if (value === 'SUCCESS') return 'succeeded';
  if (['PENDING', 'PENDING_APPROVAL', 'ONHOLD', 'PROCESSING'].includes(value)) return 'processing';
  if (['FAILED', 'CANCELLED', 'REJECTED', 'VOID'].includes(value)) return 'failed';
  return 'pending';
}

function safeIntentUrl(value: unknown) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^upi:\/\/pay\?/i.test(text)) return text;
  try {
    const url = new URL(text);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
  return null;
}

function safeQrImage(value: unknown) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^data:image\/(png|jpeg);base64,[a-z0-9+/=\s]+$/i.test(text)) return text;
  if (/^[a-z0-9+/=\s]{100,}$/i.test(text)) return `data:image/png;base64,${text.replace(/\s+/g, '')}`;
  return null;
}

export type CashfreeAdapterOptions = {
  env?: Record<string, string | undefined>;
  settings?: CashfreeSettings;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export function createCashfreeAdapter(options: CashfreeAdapterOptions = {}) {
  const settings = options.settings ?? cashfreeSettings(options.env ?? process.env);
  const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const base = BASES[settings.environment];

  async function request(path: string, init: { method?: string; body?: unknown; idempotencyKey?: string } = {}) {
    if (!settings.configured) throw new ProviderError(503, 'Cashfree credentials are not configured.');
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          'content-type': 'application/json', 'x-client-id': settings.clientId, 'x-client-secret': settings.clientSecret,
          'x-api-version': settings.apiVersion, ...(init.idempotencyKey ? { 'x-idempotency-key': init.idempotencyKey } : {}),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        redirect: 'error', signal: AbortSignal.timeout(12000),
      });
    } catch {
      throw new ProviderError(502, 'Payment provider communication failed; the payment status is unchanged.');
    }
    let text = '';
    let body: any = null;
    try {
      text = await response.text();
      body = text ? JSON.parse(text) : null;
    } catch {}
    if (!response.ok) throw new ProviderError(502, `Payment provider rejected the request (HTTP ${response.status})${providerSummary(body)}.`);
    return body;
  }

  async function createOrder(input: { orderId: string; amountPaise: number; customerId: string; customerEmail: string; customerPhone?: string; expiresAt: Date }) {
    if (!/^[A-Za-z0-9_-]{3,45}$/.test(input.orderId)) throw new ProviderError(400, 'Invalid provider order reference.');
    const customerId = String(input.customerId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 45);
    if (!customerId) throw new ProviderError(400, 'A customer reference is required.');
    const payload: Record<string, unknown> = {
      order_id: input.orderId, order_amount: paiseToRupees(input.amountPaise), order_currency: 'INR',
      customer_details: {
        customer_id: customerId, customer_email: input.customerEmail,
        ...(input.customerPhone ? { customer_phone: input.customerPhone } : {}),
      },
      order_expiry_time: input.expiresAt.toISOString(),
    };
    if (settings.publicUrl) payload.order_meta = {
      return_url: `${settings.publicUrl}/?payment_return={order_id}`,
      ...(settings.publicUrl.startsWith('https://') ? { notify_url: `${settings.publicUrl}/api/payments/provider/webhook` } : {}),
    };
    const order = await request('/orders', { method: 'POST', body: payload, idempotencyKey: `${input.orderId}-create` });
    const sessionId = order?.payment_session_id;
    if (typeof sessionId !== 'string' || !sessionId) throw new ProviderError(502, 'Payment provider did not return a payment session.');
    return {
      providerOrderId: String(order.order_id ?? input.orderId), providerSessionId: sessionId,
      orderStatus: String(order.order_status ?? 'ACTIVE'), amountPaise: rupeesToPaise(order.order_amount ?? input.amountPaise / 100),
    };
  }

  async function createUpiPresentation(input: { orderId: string; sessionId: string; channel: UpiChannel }) {
    const channel = input.channel === 'qrcode' ? 'qrcode' : 'intent';
    const session = await request('/orders/sessions', {
      method: 'POST', idempotencyKey: `${input.orderId}-${channel}`.slice(0, 50),
      body: { payment_session_id: input.sessionId, payment_method: { upi: { channel } } },
    });
    const data = session?.data ?? session;
    const payload = data?.payload ?? data;
    if (channel === 'qrcode') {
      const qrImage = safeQrImage(payload?.qrcode ?? payload?.qr_code ?? payload?.qrCode);
      if (!qrImage) throw new ProviderError(502, 'Payment provider did not return a UPI QR code.');
      return { channel, qrImage, upiIntent: null };
    }
    const upiIntent = safeIntentUrl(payload?.url ?? payload?.upi_intent ?? payload?.upiIntent ?? payload?.link_url ?? payload?.linkUrl ?? (typeof data?.payload === 'string' ? data.payload : null));
    if (!upiIntent) throw new ProviderError(502, 'Payment provider did not return a UPI intent link.');
    return { channel, qrImage: null, upiIntent };
  }

  async function getOrder(orderId: string) {
    const order = await request(`/orders/${encodeURIComponent(orderId)}`);
    if (!order || typeof order !== 'object') throw new ProviderError(502, 'Payment provider returned an unreadable order.');
    if (String(order.order_id) !== orderId) throw new ProviderError(409, 'Payment provider order reference does not match.');
    if (String(order.order_currency || '').toUpperCase() !== 'INR') throw new ProviderError(409, 'Payment provider order currency is not INR.');
    return {
      providerOrderId: orderId, orderStatus: String(order.order_status || '').toUpperCase(),
      amountPaise: rupeesToPaise(order.order_amount), currency: 'INR',
      expiryTime: order.order_expiry_time ? new Date(order.order_expiry_time) : null,
    };
  }

  async function listPayments(orderId: string) {
    const data = await request(`/orders/${encodeURIComponent(orderId)}/payments`);
    const rows = Array.isArray(data) ? data : Array.isArray(data?.payments) ? data.payments : [];
    return rows.filter((row: any) => row && typeof row === 'object').map((row: any) => ({
      providerPaymentId: String(row.cf_payment_id ?? row.payment_id ?? ''),
      status: String(row.payment_status || '').toUpperCase(),
      amountPaise: rupeesToPaise(row.payment_amount),
      currency: String(row.payment_currency || '').toUpperCase(),
      paidAt: row.payment_time ? new Date(row.payment_time) : null,
      message: typeof row.payment_message === 'string' ? row.payment_message.slice(0, 160) : '',
    }));
  }

  async function verifyOrderPayment(orderId: string, expectedAmountPaise: number) {
    const [order, payments] = await Promise.all([getOrder(orderId), listPayments(orderId)]);
    if (order.amountPaise !== expectedAmountPaise) throw new ProviderError(409, 'Payment provider amount does not match the local order.');
    const successful = payments.filter((row: any) => row.status === 'SUCCESS' && row.currency === 'INR' && row.amountPaise === expectedAmountPaise);
    if (order.orderStatus === 'PAID') {
      if (!successful.length) throw new ProviderError(502, 'Payment provider reported a settled order without a matching successful payment.');
      const payment = successful.sort((a: any, b: any) => (b.paidAt?.getTime?.() ?? 0) - (a.paidAt?.getTime?.() ?? 0))[0];
      if (!payment.providerPaymentId) throw new ProviderError(502, 'Payment provider did not return a payment reference.');
      const paidAt = payment.paidAt && !Number.isNaN(payment.paidAt.getTime()) ? payment.paidAt : new Date(now());
      return { status: 'paid' as const, providerOrderId: order.providerOrderId, providerPaymentId: payment.providerPaymentId, amountPaise: expectedAmountPaise, currency: 'INR' as const, paidAt, orderStatus: order.orderStatus };
    }
    if (order.orderStatus === 'EXPIRED') return { status: 'expired' as const, providerOrderId: order.providerOrderId, amountPaise: expectedAmountPaise, currency: 'INR' as const, orderStatus: order.orderStatus };
    if (['TERMINATED', 'TERMINATION_REQUESTED'].includes(order.orderStatus)) {
      const failed = payments.find((row: any) => ['FAILED', 'USER_DROPPED', 'VOID'].includes(row.status));
      return { status: 'failed' as const, providerOrderId: order.providerOrderId, amountPaise: expectedAmountPaise, currency: 'INR' as const, orderStatus: order.orderStatus, reason: failed?.message || 'Payment was terminated by the provider.' };
    }
    return { status: 'pending' as const, providerOrderId: order.providerOrderId, amountPaise: expectedAmountPaise, currency: 'INR' as const, orderStatus: order.orderStatus };
  }

  function normalizeRefund(data: any, merchantRefundId: string, fallbackAmount: number) {
    if (!data || typeof data !== 'object') throw new ProviderError(502, 'Payment provider returned an unreadable refund.');
    const providerStatus = String(data.refund_status || '').toUpperCase();
    let amountPaise = fallbackAmount;
    try { if (data.refund_amount !== undefined) amountPaise = rupeesToPaise(data.refund_amount); } catch { throw new ProviderError(502, 'Payment provider returned an invalid refund amount.'); }
    return {
      merchantRefundId: String(data.refund_id || merchantRefundId), providerRefundId: data.cf_refund_id ? String(data.cf_refund_id) : null,
      providerStatus, status: resultStatus(providerStatus), amountPaise,
    };
  }

  async function createRefund(orderId: string, input: { refundId: string; amountPaise: number; note: string; idempotencyKey: string }) {
    if (!/^[A-Za-z0-9_-]{3,40}$/.test(input.refundId)) throw new ProviderError(400, 'Invalid refund reference.');
    const data = await request(`/orders/${encodeURIComponent(orderId)}/refunds`, {
      method: 'POST', idempotencyKey: input.idempotencyKey.slice(0, 50),
      body: { refund_id: input.refundId, refund_amount: paiseToRupees(input.amountPaise), refund_note: input.note.slice(0, 200), refund_speed: 'STANDARD' },
    });
    return normalizeRefund(data, input.refundId, input.amountPaise);
  }

  async function fetchRefund(orderId: string, merchantRefundId: string, fallbackAmount: number) {
    const data = await request(`/orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(merchantRefundId)}`);
    return normalizeRefund(data, merchantRefundId, fallbackAmount);
  }

  function verifyWebhook(raw: Buffer | string, signature: string | undefined, timestamp: string | undefined) {
    if (!settings.webhookConfigured) return { valid: false as const, code: 'not_configured' };
    if (!raw || !signature || !timestamp || !/^\d{10,16}$/.test(timestamp)) return { valid: false as const, code: 'missing_headers' };
    const body = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    const rawStamp = Number(timestamp);
    const stampMs = timestamp.length <= 10 ? rawStamp * 1000 : rawStamp;
    if (!Number.isFinite(stampMs) || Math.abs(now() - stampMs) > WEBHOOK_TOLERANCE_MS) return { valid: false as const, code: 'timestamp_out_of_tolerance' };
    const expected = createHmac('sha256', settings.webhookSecret).update(`${timestamp}${body}`).digest('base64');
    const left = Buffer.from(expected, 'utf8');
    const right = Buffer.from(String(signature).trim(), 'utf8');
    if (left.length !== right.length || !timingSafeEqual(left, right)) return { valid: false as const, code: 'bad_signature' };
    let event: any;
    try { event = JSON.parse(body); } catch { return { valid: false as const, code: 'invalid_payload' }; }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') return { valid: false as const, code: 'invalid_payload' };
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    const orderId = String(data?.order?.order_id ?? data?.order_id ?? '');
    const refund = data?.refund && typeof data.refund === 'object' ? data.refund : null;
    return {
      valid: true as const, eventKey: createHash('sha256').update(body).digest('hex'), type: event.type,
      orderId, providerPaymentId: data?.payment?.cf_payment_id ? String(data.payment.cf_payment_id) : null,
      refundId: refund?.refund_id ? String(refund.refund_id) : null, refundStatus: refund?.refund_status ? String(refund.refund_status).toUpperCase() : null,
      eventTime: typeof event.event_time === 'string' ? event.event_time : null,
      summary: { type: event.type, orderId: orderId || null, paymentId: data?.payment?.cf_payment_id ? String(data.payment.cf_payment_id) : null, refundId: refund?.refund_id ? String(refund.refund_id) : null, eventTime: typeof event.event_time === 'string' ? event.event_time.slice(0, 40) : null },
    };
  }

  return {
    settings, environment: settings.environment, configured: settings.configured,
    createOrder, createUpiPresentation, getOrder, listPayments, verifyOrderPayment, createRefund, fetchRefund, verifyWebhook,
  };
}

export type CashfreeAdapter = ReturnType<typeof createCashfreeAdapter>;
