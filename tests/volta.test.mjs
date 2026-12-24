import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { getDb } from '../db/index.ts';
import { catalogue } from '../src/catalogue.js';
import { amountCents, commitment, generateSeed, payoutPosting, requireSandbox, resolveRound, walletMode } from '../server/engine.ts';
import { can, independentReviewer, verifySignature } from '../server/security.ts';
import { paymentView, roundView } from '../server/store.ts';
import { cashfreeSettings, createCashfreeAdapter, paiseToRupees, ProviderError, rupeesToPaise, upiProviderStatus, WEBHOOK_TOLERANCE_MS } from '../server/cashfree.ts';
import { handleUpiWebhook } from '../server/upi-payments.ts';
import { checkUpiAmount, upiChannels, upiLimits } from '../src/wallet-policy.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const roundId = 'f7d934e0-e28c-4f67-981a-ea7a15f599dc';
const serverSeed = '1c'.repeat(32);
const clientSeed = 'sample-round-seed';

describe('Game engines', () => {
  test('all ten games replay exactly and settle whole cents for every valid selection', () => {
    assert.equal(catalogue.length,10);
    for (const game of catalogue) {
      for (const [selection] of game.choices) {
        const draw = resolveRound(game.id,selection,137,serverSeed,clientSeed,roundId);
        assert.deepEqual(draw,resolveRound(game.id,selection,137,serverSeed,clientSeed,roundId));
        assert.ok(Object.keys(draw.result).length);
        assert.equal(draw.payout,Math.floor(137 * draw.multiplier / 100));
        assert.ok(draw.payout >= 0 && draw.payout <= 137 * 12);
      }
    }
  });

  test('coin payouts are 1.94× on a match and zero otherwise', () => {
    const heads = resolveRound('coin-flip','heads',100,serverSeed,clientSeed,roundId);
    const tails = resolveRound('coin-flip','tails',100,serverSeed,clientSeed,roundId);
    assert.equal(heads.result.side,tails.result.side);
    assert.equal(heads.payout+tails.payout,194);
  });

  test('seed commitments are hexadecimal and sensitive to changed seeds', () => {
    const seed = generateSeed();
    assert.match(seed,/^[a-f0-9]{64}$/);
    assert.match(commitment(seed),/^[a-f0-9]{64}$/);
    assert.notEqual(commitment(seed),commitment(`other${seed}`));
  });

  test('rejects invalid selections and client seeds', () => {
    assert.throws(()=>resolveRound('mines','9',100,serverSeed,clientSeed,roundId),/Invalid selection/);
    assert.throws(()=>resolveRound('coin-flip','heads',100,serverSeed,'short',roundId),/Client seed/);
  });
});

describe('Accounting and access', () => {
  test('limits amount inputs to the configured integer-cent bounds', () => {
    assert.equal(amountCents(100),100);
    for (const amount of [99, -100, 100.5, '100', NaN, 100001]) assert.throws(()=>amountCents(amount));
    assert.throws(()=>amountCents(101,100));
  });

  test('live is a readable wallet type but cannot execute a transaction', () => {
    assert.equal(walletMode('live'),'live');
    assert.throws(()=>requireSandbox('live'),/Live money is locked/);
    assert.throws(()=>walletMode('test'));
    assert.doesNotThrow(()=>requireSandbox('sandbox'));
  });

  test('payment settlement neither credits pending deposits nor double-debits withdrawal holds', () => {
    assert.equal(payoutPosting('deposit','pending',400),null);
    assert.equal(payoutPosting('deposit','failed',400),null);
    assert.deepEqual(payoutPosting('deposit','succeeded',400),{available:400,pending:0,suffix:'settled',kind:'deposit_settled'});
    assert.deepEqual(payoutPosting('withdrawal','succeeded',400),{available:0,pending:-400,suffix:'settled',kind:'withdrawal_settled'});
    assert.equal(payoutPosting('refund','pending',400),null);
    assert.deepEqual(payoutPosting('refund','succeeded',400),{available:0,pending:-400,suffix:'settled',kind:'refund_settled'});
    assert.deepEqual(payoutPosting('refund','failed',400),{available:400,pending:-400,suffix:'release',kind:'refund_released'});
  });

  test('staff roles are scoped and the owner or requester cannot review a payout', () => {
    assert.equal(can({roles:[]},'volta-finance'),false);
    assert.equal(can({roles:['volta-finance']},'volta-risk'),false);
    assert.equal(can({roles:['volta-admin']},'volta-risk'),true);
    assert.equal(independentReviewer('owner','owner','requester'),false);
    assert.equal(independentReviewer('requester','owner','requester'),false);
    assert.equal(independentReviewer('reviewer','owner','requester'),true);
  });

  test('webhook signatures are bound to the raw body and a limited time window', () => {
    const now = 1760000000000;
    const timestamp = String(now / 1000);
    const key = randomBytes(32).toString('hex');
    const body = Buffer.from('{"environment":"sandbox"}');
    const signature = createHmac('sha256',key).update(`${timestamp}.`).update(body).digest('hex');
    assert.equal(verifySignature(body,timestamp,signature,key,now),true);
    assert.equal(verifySignature(Buffer.concat([body,Buffer.from('\n')]),timestamp,signature,key,now),false);
    assert.equal(verifySignature(body,timestamp,signature,key,now+300001),false);
    assert.equal(verifySignature(body,timestamp,'not a signature',key,now),false);
  });
});

describe('Database access', () => {
  test('database modules load and require NETLIFY_DB_URL only when a transaction starts', () => {
    const env = {...process.env};
    delete env.NETLIFY_DB_URL;
    const moduleUrl = (relative) => pathToFileURL(path.join(root,relative)).href;
    const script = `
      import { getDb } from ${JSON.stringify(moduleUrl('db/index.ts'))};
      import { scope } from ${JSON.stringify(moduleUrl('server/store.ts'))};
      let direct = '';
      try { getDb(); } catch (error) { direct = error.message; }
      let transactional = '';
      try { await scope(null,'player',async()=>'unexpected'); } catch (error) { transactional = error.message; }
      console.log(JSON.stringify({direct,transactional}));
    `;
    const result = spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','--eval',script],{cwd:root,env,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    const {direct,transactional} = JSON.parse(result.stdout.trim());
    assert.match(direct,/NETLIFY_DB_URL environment variable is not set/);
    assert.match(transactional,/NETLIFY_DB_URL environment variable is not set/);
  });

  test('database client is reused once NETLIFY_DB_URL is configured', () => {
    const saved = process.env.NETLIFY_DB_URL;
    process.env.NETLIFY_DB_URL = 'postgres://volta:volta@127.0.0.1:5432/volta_test';
    try {
      const client = getDb();
      assert.equal(typeof client.transaction,'function');
      assert.equal(getDb(),client);
    } finally {
      if (saved === undefined) delete process.env.NETLIFY_DB_URL;
      else process.env.NETLIFY_DB_URL = saved;
    }
  });

  test('store views omit private fields and hide unsettled server seeds', () => {
    const createdAt = new Date('2026-12-24T00:00:00.000Z');
    const row = {id:'round-id',userId:'player-id',mode:'sandbox',game:'coin-flip',serverSeed:'a'.repeat(64),commitment:'b'.repeat(64),
      clientSeed:'client-seed',selection:'heads',stake:100,payout:0,outcome:{side:'heads'},ruleset:1,createdAt,settledAt:null};
    const pending = roundView(row);
    assert.equal(pending.serverSeed,null);
    assert.equal('userId' in pending,false);
    assert.equal('mode' in pending,false);
    assert.equal(roundView({...row,settledAt:new Date('2026-12-24T00:01:00.000Z')}).serverSeed,row.serverSeed);

    const payment = {id:'payment-id',userId:'player-id',mode:'sandbox',amount:500,currency:'USD',kind:'deposit',status:'requested',
      requestKey:'request-id',parentId:null,destination:'private-routing',providerId:null,checkout:null,requestedBy:'requester-id',
      reviewedBy:null,createdAt,updatedAt:createdAt};
    const view = paymentView(payment);
    assert.equal('requestKey' in view,false);
    assert.equal('destination' in view,false);
    assert.equal('userId' in view,false);
    assert.equal('requestedBy' in view,false);
    assert.equal(view.id,payment.id);
    assert.equal(view.amount,payment.amount);
  });
});

describe('Preview entry', () => {
  test('Vite dev serves the lobby and accepts the preview host', async () => {
    const pkg = JSON.parse(readFileSync(path.join(root,'package.json'),'utf8'));
    assert.equal(pkg.scripts.dev,'vite');
    const { default: config } = await import(pathToFileURL(path.join(root,'vite.config.js')).href);
    assert.equal(config.server?.host,true);
    assert.equal(config.server?.allowedHosts,true);
  });
});

describe('Mobile and asset repair', () => {
  test('every referenced image uses existing original artwork served from /img in every build', () => {
    assert.equal(catalogue.length,10);
    for (const name of ['aviator-hero',...catalogue.map((game) => game.id)]) {
      assert.equal(existsSync(path.join(root,'public','img',`${name}.jpg`)),true,`missing public/img/${name}.jpg`);
    }
    const shared = readFileSync(path.join(root,'src','shared.js'),'utf8');
    assert.match(shared,/export const image = \(name\) => `\/img\/\$\{name\}\.jpg`;/);
    assert.doesNotMatch(shared,/\.netlify\/images/);
  });

  test('auth errors distinguish an unavailable Identity endpoint from a rejected password', async () => {
    const { authErrorText } = await import(pathToFileURL(path.join(root,'src','auth.js')).href);
    assert.match(authErrorText(Object.assign(new Error('Not Found'),{status:404})),/Identity is not available/);
    assert.match(authErrorText(new TypeError("Cannot read properties of undefined")),/Identity is not available/);
    assert.equal(authErrorText(Object.assign(new Error('Invalid login credentials'),{status:401})),'Invalid login credentials');
    assert.equal(authErrorText(undefined),'Something went wrong. Please try again.');
  });

  test('no text in shared styles is set below 12px', () => {
    const css = readFileSync(path.join(root,'src','style.css'),'utf8');
    const below = [...css.matchAll(/font-size:\s*([\d.]+)px/g)].map((match) => Number(match[1])).filter((size) => size < 12);
    assert.deepEqual(below,[]);
  });

  test('phone header hides the redundant sandbox badge to keep logo and controls apart', () => {
    const css = readFileSync(path.join(root,'src','style.css'),'utf8');
    const phone = css.split('@media(max-width:560px){')[1]?.split('@media(prefers-reduced-motion')[0] ?? '';
    assert.match(phone,/\.header-end>\.sandbox-badge\{display:none\}/);
  });
});

describe('UPI payments', () => {
  const providerEnv = {
    CASHFREE_CLIENT_ID: 'test-client-id', CASHFREE_CLIENT_SECRET: 'test-client-secret', CASHFREE_WEBHOOK_SECRET: 'test-webhook-secret',
    CASHFREE_ENV: 'sandbox', CASHFREE_API_VERSION: '2023-08-01', VOLTA_PUBLIC_URL: 'https://volta.example.test',
  };

  function fakeProvider() {
    const orders = new Map();
    const payments = new Map();
    const refunds = new Map();
    const calls = [];
    const json = (data, status = 200) => new Response(JSON.stringify(data), {status, headers: {'content-type': 'application/json'}});
    const fetchImpl = async (input, init = {}) => {
      const url = new URL(String(input));
      const method = String(init.method ?? 'GET').toUpperCase();
      const pathname = url.pathname.replace(/^\/pg/, '');
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({url: url.href, method, pathname, headers: init.headers ?? {}, body});
      if (method === 'POST' && pathname === '/orders') {
        const order = {order_id: body.order_id, order_status: 'ACTIVE', order_amount: body.order_amount, order_currency: body.order_currency, order_expiry_time: body.order_expiry_time};
        orders.set(body.order_id, order);
        return json({...order, payment_session_id: `session_${body.order_id}`});
      }
      if (method === 'POST' && pathname === '/orders/sessions') {
        const channel = body.payment_method.upi.channel;
        return json({data: {payload: channel === 'qrcode' ? {qrcode: 'data:image/png;base64,iVBORw0KGgo='} : {url: 'upi://pay?pa=volta@upi&am=1.00'}}});
      }
      let match = /^\/orders\/([^/]+)\/payments$/.exec(pathname);
      if (method === 'GET' && match) return json(payments.get(decodeURIComponent(match[1])) ?? []);
      match = /^\/orders\/([^/]+)\/refunds$/.exec(pathname);
      if (method === 'POST' && match) {
        const refund = {refund_id: body.refund_id, cf_refund_id: `cf_${body.refund_id}`, refund_status: 'SUCCESS', refund_amount: body.refund_amount, refund_currency: 'INR'};
        refunds.set(decodeURIComponent(match[1]), refund);
        return json(refund);
      }
      match = /^\/orders\/([^/]+)\/refunds\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && match) return json(refunds.get(decodeURIComponent(match[1])) ?? {});
      match = /^\/orders\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && match) return json(orders.get(decodeURIComponent(match[1])) ?? {});
      return json({message: 'not found'}, 404);
    };
    return {orders, payments, refunds, calls, fetchImpl};
  }

  function signedWebhook(body, options = {}) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
    const secret = options.secret ?? providerEnv.CASHFREE_WEBHOOK_SECRET;
    return {raw, timestamp, signature: createHmac('sha256', secret).update(`${timestamp}${raw}`).digest('base64')};
  }

  async function statusOf(work) {
    try { await work(); return 200; } catch (error) { return error?.status ?? 500; }
  }

  const messageOf = (error) => [error?.message, error?.cause?.message].filter(Boolean).join(' ');

  test('UPI limits keep the ₹1 testing minimum separate from the ₹500 production minimum', () => {
    assert.deepEqual(upiLimits.sandbox, {min: 100, max: 10000000});
    assert.deepEqual(upiLimits.live, {min: 50000, max: 10000000});
    assert.equal(checkUpiAmount('sandbox', 100), null);
    assert.equal(checkUpiAmount('sandbox', 99), 'The minimum UPI test payment is ₹1.00.');
    assert.equal(checkUpiAmount('live', 50000), null);
    assert.equal(checkUpiAmount('live', 49999), 'The minimum UPI top-up is ₹500.00.');
    assert.equal(checkUpiAmount('live', 100), 'The minimum UPI top-up is ₹500.00.');
    assert.equal(checkUpiAmount('sandbox', 1.5), 'The minimum UPI test payment is ₹1.00.');
    assert.match(checkUpiAmount('sandbox', 10000001), /maximum/i);
    assert.match(checkUpiAmount('unknown', 100), /valid payment mode/i);
    assert.deepEqual(upiChannels, ['qrcode', 'intent']);
  });

  test('INR amounts convert to whole paise and reject extra decimals', () => {
    assert.equal(rupeesToPaise('1'), 100);
    assert.equal(rupeesToPaise('500.00'), 50000);
    assert.equal(rupeesToPaise('499.99'), 49999);
    assert.equal(rupeesToPaise('0.01'), 1);
    assert.equal(rupeesToPaise('12.3'), 1230);
    assert.equal(rupeesToPaise(0.1 + 0.2), 30);
    for (const bad of ['', '1.234', '-1', 'abc', NaN, -0.01]) assert.throws(() => rupeesToPaise(bad), /valid amount/i);
    assert.equal(paiseToRupees(49999), 499.99);
    assert.equal(paiseToRupees(100), 1);
    assert.equal(paiseToRupees(1230), 12.3);
  });

  test('Cashfree stays sandbox by default and locks live until every approval is set', () => {
    const empty = upiProviderStatus({});
    assert.equal(empty.environment, 'sandbox');
    assert.equal(empty.configured, false);
    assert.equal(empty.liveAllowed, false);
    assert.equal(empty.currency, 'INR');
    assert.equal(empty.purpose, 'non_gaming_purchase');
    assert.deepEqual(empty.minAmounts, {sandbox: 100, live: 50000});
    const sandbox = upiProviderStatus({CASHFREE_CLIENT_ID: 'id', CASHFREE_CLIENT_SECRET: 'secret'});
    assert.equal(sandbox.configured, true);
    assert.equal(sandbox.liveAllowed, false);
    const noGate = upiProviderStatus({CASHFREE_CLIENT_ID: 'id', CASHFREE_CLIENT_SECRET: 'secret', CASHFREE_ENV: 'live'});
    assert.equal(noGate.environment, 'live');
    assert.equal(noGate.liveAllowed, false);
    const noCreds = upiProviderStatus({CASHFREE_ENV: 'live', VOLTA_LIVE_PAYMENTS_ENABLED: 'true'});
    assert.equal(noCreds.liveAllowed, false);
    const approved = upiProviderStatus({CASHFREE_CLIENT_ID: 'id', CASHFREE_CLIENT_SECRET: 'secret', CASHFREE_ENV: 'live', VOLTA_LIVE_PAYMENTS_ENABLED: 'true'});
    assert.equal(approved.liveAllowed, true);
    const settings = cashfreeSettings({CASHFREE_CLIENT_ID: 'id', CASHFREE_CLIENT_SECRET: 'secret', CASHFREE_WEBHOOK_SECRET: 'wh', VOLTA_PUBLIC_URL: 'http://volta.example'});
    assert.equal(settings.publicUrl, null);
    assert.equal(settings.webhookConfigured, true);
    assert.equal(settings.webhookSecret, 'wh');
    assert.equal(cashfreeSettings({CASHFREE_CLIENT_ID: 'id', CASHFREE_CLIENT_SECRET: 'secret'}).webhookSecret, 'secret');
    assert.equal(cashfreeSettings({CASHFREE_CLIENT_ID: 'id', CASHFREE_CLIENT_SECRET: 'secret', VOLTA_PUBLIC_URL: 'https://user:pass@volta.example'}).publicUrl, null);
    assert.equal(cashfreeSettings({CASHFREE_CLIENT_ID: 'id', CASHFREE_CLIENT_SECRET: 'secret', VOLTA_PUBLIC_URL: 'https://volta.example/'}).publicUrl, 'https://volta.example');
  });

  test('Cashfree adapter sends INR UPI orders with idempotency keys and rejects unsafe links', async () => {
    const provider = fakeProvider();
    const adapter = createCashfreeAdapter({env: providerEnv, fetchImpl: provider.fetchImpl});
    const created = await adapter.createOrder({orderId: 'volta_order_1', amountPaise: 100, customerId: 'user-1', customerEmail: 'a@example.test', customerPhone: '9876543210', expiresAt: new Date(Date.now() + 900000)});
    assert.equal(created.providerSessionId, 'session_volta_order_1');
    assert.equal(created.providerOrderId, 'volta_order_1');
    const [call] = provider.calls;
    assert.equal(call.url, 'https://sandbox.cashfree.com/pg/orders');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['x-client-id'], 'test-client-id');
    assert.equal(call.headers['x-api-version'], '2023-08-01');
    assert.equal(call.headers['x-idempotency-key'], 'volta_order_1-create');
    assert.equal(call.body.order_amount, 1);
    assert.equal(call.body.order_currency, 'INR');
    assert.equal(call.body.order_meta.notify_url, 'https://volta.example.test/api/payments/provider/webhook');
    const qr = await adapter.createUpiPresentation({orderId: 'volta_order_1', sessionId: created.providerSessionId, channel: 'qrcode'});
    assert.equal(qr.channel, 'qrcode');
    assert.equal(qr.upiIntent, null);
    assert.match(qr.qrImage, /^data:image\/png;base64,/);
    const intent = await adapter.createUpiPresentation({orderId: 'volta_order_1', sessionId: created.providerSessionId, channel: 'intent'});
    assert.equal(intent.qrImage, null);
    assert.equal(intent.upiIntent, 'upi://pay?pa=volta@upi&am=1.00');
    const unsafeLink = createCashfreeAdapter({env: providerEnv, fetchImpl: async () => new Response(JSON.stringify({data: {payload: {url: 'javascript:alert(1)'}}}), {status: 200})});
    await assert.rejects(() => unsafeLink.createUpiPresentation({orderId: 'volta_order_1', sessionId: 's', channel: 'intent'}), (error) => error instanceof ProviderError && error.status === 502);
    const unsafeQr = createCashfreeAdapter({env: providerEnv, fetchImpl: async () => new Response(JSON.stringify({data: {payload: {qrcode: 'http://evil.example/qr.png'}}}), {status: 200})});
    await assert.rejects(() => unsafeQr.createUpiPresentation({orderId: 'volta_order_1', sessionId: 's', channel: 'qrcode'}), (error) => error instanceof ProviderError && error.status === 502);
    const noCreds = createCashfreeAdapter({env: {}, fetchImpl: provider.fetchImpl});
    await assert.rejects(() => noCreds.createOrder({orderId: 'volta_order_2', amountPaise: 100, customerId: 'u', customerEmail: 'a@b.test', expiresAt: new Date()}), (error) => error instanceof ProviderError && error.status === 503);
  });

  test('server-side verification requires a matching settled INR payment of the exact amount', async () => {
    const provider = fakeProvider();
    const adapter = createCashfreeAdapter({env: providerEnv, fetchImpl: provider.fetchImpl});
    const success = (overrides = {}) => [{cf_payment_id: 'pay_1', payment_status: 'SUCCESS', payment_amount: 1, payment_currency: 'INR', payment_time: new Date().toISOString(), ...overrides}];
    provider.orders.set('volta_v1', {order_id: 'volta_v1', order_status: 'ACTIVE', order_amount: 1, order_currency: 'INR'});
    assert.equal((await adapter.verifyOrderPayment('volta_v1', 100)).status, 'pending');
    provider.orders.set('volta_v1', {order_id: 'volta_v1', order_status: 'PAID', order_amount: 1, order_currency: 'INR'});
    provider.payments.set('volta_v1', success({payment_amount: 2}));
    await assert.rejects(() => adapter.verifyOrderPayment('volta_v1', 100), (error) => error instanceof ProviderError && error.status === 502);
    provider.payments.set('volta_v1', success({payment_currency: 'USD'}));
    await assert.rejects(() => adapter.verifyOrderPayment('volta_v1', 100), (error) => error instanceof ProviderError && error.status === 502);
    provider.payments.set('volta_v1', success());
    const paid = await adapter.verifyOrderPayment('volta_v1', 100);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.providerPaymentId, 'pay_1');
    assert.equal(paid.amountPaise, 100);
    provider.orders.set('volta_v2', {order_id: 'volta_v2', order_status: 'PAID', order_amount: 2, order_currency: 'INR'});
    await assert.rejects(() => adapter.verifyOrderPayment('volta_v2', 100), (error) => error instanceof ProviderError && error.status === 409);
    provider.orders.set('volta_v3', {order_id: 'volta_v3', order_status: 'EXPIRED', order_amount: 1, order_currency: 'INR'});
    assert.equal((await adapter.verifyOrderPayment('volta_v3', 100)).status, 'expired');
    provider.orders.set('volta_v4', {order_id: 'volta_v4', order_status: 'TERMINATED', order_amount: 1, order_currency: 'INR'});
    provider.payments.set('volta_v4', [{cf_payment_id: 'pay_4', payment_status: 'FAILED', payment_amount: 1, payment_currency: 'INR', payment_message: 'UPI declined by bank'}]);
    const failed = await adapter.verifyOrderPayment('volta_v4', 100);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.reason, 'UPI declined by bank');
    provider.orders.set('volta_v5', {order_id: 'volta_v5', order_status: 'PAID', order_amount: 1, order_currency: 'USD'});
    await assert.rejects(() => adapter.verifyOrderPayment('volta_v5', 100), (error) => error instanceof ProviderError && error.status === 409);
    const refund = await adapter.createRefund('volta_v1', {refundId: 'rf_1234', amountPaise: 100, note: 'Customer request', idempotencyKey: 'rf-key-1'});
    assert.equal(refund.status, 'succeeded');
    assert.equal(refund.amountPaise, 100);
    assert.equal(refund.providerRefundId, 'cf_rf_1234');
    assert.equal(provider.calls.at(-1).pathname, '/orders/volta_v1/refunds');
    assert.equal(provider.calls.at(-1).body.refund_amount, 1);
    assert.equal(provider.calls.at(-1).headers['x-idempotency-key'], 'rf-key-1');
    const fetched = await adapter.fetchRefund('volta_v1', 'rf_1234', 100);
    assert.equal(fetched.status, 'succeeded');
    assert.equal(fetched.merchantRefundId, 'rf_1234');
    await assert.rejects(() => adapter.createRefund('volta_v1', {refundId: 'bad id!', amountPaise: 100, note: 'x', idempotencyKey: 'k'}), (error) => error instanceof ProviderError && error.status === 400);
  });

  test('signed Cashfree webhooks must match the raw body and timestamp window', async () => {
    const now = 1800000000000;
    const adapter = createCashfreeAdapter({env: providerEnv, now: () => now});
    const stamp = String(Math.floor(now / 1000));
    const sign = (raw, at = stamp, secret = providerEnv.CASHFREE_WEBHOOK_SECRET) => createHmac('sha256', secret).update(`${at}${raw}`).digest('base64');
    const body = JSON.stringify({type: 'PAYMENT_SUCCESS_WEBHOOK', event_time: new Date(now).toISOString(), data: {order: {order_id: 'volta_wh_1', order_amount: 1}, payment: {cf_payment_id: 'pay_wh_1'}}});
    const valid = adapter.verifyWebhook(body, sign(body), stamp);
    assert.equal(valid.valid, true);
    assert.equal(valid.orderId, 'volta_wh_1');
    assert.equal(valid.providerPaymentId, 'pay_wh_1');
    assert.equal(valid.type, 'PAYMENT_SUCCESS_WEBHOOK');
    assert.match(valid.eventKey, /^[a-f0-9]{64}$/);
    assert.equal(adapter.verifyWebhook(body, sign(body, String(now)), String(now)).valid, true);
    assert.equal(adapter.verifyWebhook(`${body} `, sign(body), stamp).code, 'bad_signature');
    assert.equal(adapter.verifyWebhook(body, sign(body, stamp, 'other-secret'), stamp).code, 'bad_signature');
    assert.equal(adapter.verifyWebhook(body, sign(body), String(Math.floor((now - WEBHOOK_TOLERANCE_MS - 1000) / 1000))).code, 'timestamp_out_of_tolerance');
    assert.equal(adapter.verifyWebhook(body, undefined, stamp).code, 'missing_headers');
    assert.equal(adapter.verifyWebhook(body, sign(body), 'soon').code, 'missing_headers');
    const badJson = '{not json';
    assert.equal(adapter.verifyWebhook(badJson, sign(badJson), stamp).code, 'invalid_payload');
    assert.equal(createCashfreeAdapter({env: {}, now: () => now}).verifyWebhook(body, sign(body), stamp).code, 'not_configured');
    const refundBody = JSON.stringify({type: 'REFUND_STATUS_WEBHOOK', data: {order: {order_id: 'volta_wh_1'}, refund: {refund_id: 'rf_1', refund_status: 'SUCCESS'}}});
    const refundEvent = adapter.verifyWebhook(refundBody, sign(refundBody), stamp);
    assert.equal(refundEvent.refundId, 'rf_1');
    assert.equal(refundEvent.refundStatus, 'SUCCESS');
    await assert.rejects(() => handleUpiWebhook(body, 'forged', stamp, {env: providerEnv}), (error) => error.status === 401);
    await assert.rejects(() => handleUpiWebhook(body, undefined, undefined, {env: providerEnv}), (error) => error.status === 401);
    await assert.rejects(() => handleUpiWebhook(body, sign(body), stamp, {env: {}}), (error) => error.status === 503);
  });

  test('UPI payment routes refuse anonymous callers and non-finance staff before any provider call', async () => {
    const serverless = (await import('serverless-http')).default;
    const { app } = await import('../server/api.ts');
    const handler = serverless(app);
    const call = async (route, {roles, body, method, headers = {}} = {}) => {
      const response = await handler({
        version: '2.0', rawPath: route, rawQueryString: '', headers: body ? {'content-type': 'application/json', ...headers} : headers,
        requestContext: {http: {method: method ?? (body ? 'POST' : 'GET'), sourceIp: '127.0.0.1'}},
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        voltaActor: roles ? {id: '11111111-1111-4111-8111-111111111111', email: 'upi@example.test', roles} : null,
        voltaProduction: true, voltaSandbox: false,
      }, {});
      return {statusCode: response.statusCode, body: JSON.parse(response.body || '{}')};
    };
    for (const route of ['/api/payments/upi/config', '/api/payments/upi/wallet', '/api/payments/upi/orders/11111111-1111-4111-8111-111111111111', '/api/payments/upi/receipts/11111111-1111-4111-8111-111111111111', '/api/admin/finance', '/api/admin/finance/reconciliation']) {
      const denied = await call(route);
      assert.equal(denied.statusCode, 401, route);
      assert.match(denied.body.error, /Sign in/, route);
    }
    assert.equal((await call('/api/payments/upi/orders', {body: {mode: 'sandbox', amount: '1', channel: 'qrcode'}})).statusCode, 401);
    const sandboxOrder = await call('/api/payments/upi/orders', {roles: ['volta-player'], body: {mode: 'sandbox', amount: '1', channel: 'qrcode'}});
    assert.equal(sandboxOrder.statusCode, 403);
    assert.match(sandboxOrder.body.error, /sandbox/i);
    assert.equal((await call('/api/admin/finance', {roles: ['volta-player']})).statusCode, 403);
    assert.equal((await call('/api/admin/finance/settings', {roles: ['volta-finance'], body: {processingEnabled: true}})).statusCode, 403);
    assert.equal((await call('/api/admin/finance/reconcile', {roles: ['volta-finance'], body: {mode: 'sandbox'}})).statusCode, 403);
    assert.equal((await call('/api/admin/finance/refunds/11111111-1111-4111-8111-111111111111/review', {roles: ['volta-support'], body: {decision: 'approve'}})).statusCode, 403);
    assert.equal((await call('/api/admin/finance/refunds/11111111-1111-4111-8111-111111111111/process', {roles: ['volta-support'], body: {}})).statusCode, 403);
    const forged = await call('/api/payments/provider/webhook', {method: 'POST', headers: {'content-type': 'application/json', 'x-webhook-signature': 'forged', 'x-webhook-timestamp': '1800000000', 'x-idempotency-key': 'evt-1'}, body: {type: 'PAYMENT_SUCCESS_WEBHOOK'}});
    assert.ok([401, 503].includes(forged.statusCode), `webhook returned ${forged.statusCode}`);
    const emptySettings = await call('/api/admin/finance/settings', {roles: ['volta-admin'], body: {}});
    assert.equal(emptySettings.statusCode, 400);
    assert.match(emptySettings.body.error, /processingEnabled/);
  });

  test('UPI payment lifecycle settles, refunds and reconciles on PostgreSQL', {skip: !process.env.VOLTA_TEST_DB_URL}, async () => {
    const testName = 'UPI payment lifecycle settles, refunds and reconciles on PostgreSQL';
    if (!process.env.VOLTA_TEST_DB_CHILD) {
      const result = spawnSync(process.execPath, ['--experimental-strip-types', '--test', `--test-name-pattern=${testName}`, path.join(root, 'tests', 'volta.test.mjs')], {
        cwd: root, encoding: 'utf8',
        env: {...process.env, NETLIFY_DB_URL: process.env.VOLTA_TEST_DB_URL, NETLIFY_DB_DRIVER: 'server', VOLTA_TEST_DB_CHILD: '1'},
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      return;
    }
    const { sql } = await import('drizzle-orm');
    const service = await import('../server/upi-payments.ts');
    const { getDb } = await import('../db/index.ts');
    const admin = {id: randomUUID(), email: `upi-admin-${randomUUID()}@volta.test`, roles: ['volta-admin']};
    const finance = {id: randomUUID(), email: `upi-finance-${randomUUID()}@volta.test`, roles: ['volta-finance']};
    const player = {id: randomUUID(), email: `upi-player-${randomUUID()}@volta.test`, roles: []};
    const stranger = {id: randomUUID(), email: `upi-stranger-${randomUUID()}@volta.test`, roles: []};
    const provider = fakeProvider();
    const opts = {env: providerEnv, fetchImpl: provider.fetchImpl, now: Date.now};
    const make = (amount, channel, extra = {}) => service.createUpiOrder(player, {mode: 'sandbox', amount, channel, requestKey: randomUUID(), ...extra}, opts);
    const createCalls = () => provider.calls.filter((call) => call.method === 'POST' && call.pathname === '/orders').length;
    const run = randomBytes(4).toString('hex');
    const payId = (name) => `${name}_${run}`;

    await service.updateFinanceSettings(admin, {processingEnabled: false, liveProcessingEnabled: false}, opts);
    assert.equal(await statusOf(() => service.updateFinanceSettings(admin, {processingEnabled: true}, {env: {}, fetchImpl: provider.fetchImpl})), 409);
    assert.equal(await statusOf(() => service.updateFinanceSettings(admin, {liveProcessingEnabled: true}, opts)), 409);
    assert.equal(await statusOf(() => make('1', 'qrcode')), 403);
    const enabled = await service.updateFinanceSettings(admin, {processingEnabled: true}, opts);
    assert.equal(enabled.settings.processingEnabled, true);
    assert.equal(enabled.settings.liveProcessingEnabled, false);
    assert.equal(await statusOf(() => make('0.50', 'qrcode')), 400);
    assert.equal(await statusOf(() => service.createUpiOrder(player, {mode: 'live', amount: '500', channel: 'qrcode', requestKey: randomUUID()}, opts)), 409);

    const key1 = randomUUID();
    const order1 = await service.createUpiOrder(player, {mode: 'sandbox', amount: '1', channel: 'qrcode', requestKey: key1, phone: '9876543210'}, opts);
    assert.equal(order1.status, 'pending');
    assert.equal(order1.amount, 100);
    assert.equal(order1.currency, 'INR');
    assert.equal(order1.purpose, 'non_gaming_purchase');
    assert.equal(order1.channel, 'qrcode');
    assert.match(order1.qrImage, /^data:image\/png;base64,/);
    assert.equal(createCalls(), 1);
    assert.equal(provider.calls[0].headers['x-idempotency-key'], `${order1.providerOrderId}-create`);
    assert.equal(provider.calls[0].body.order_currency, 'INR');
    assert.equal(provider.calls[0].body.order_amount, 1);
    const replay = await service.createUpiOrder(player, {mode: 'sandbox', amount: '1', channel: 'qrcode', requestKey: key1}, opts);
    assert.equal(replay.id, order1.id);
    assert.equal(createCalls(), 1);
    assert.equal(await statusOf(() => service.createUpiOrder(player, {mode: 'sandbox', amount: '2', channel: 'qrcode', requestKey: key1}, opts)), 409);

    const wallet0 = await service.readUpiWallet(player, 'sandbox', opts);
    assert.equal(wallet0.balance, 0);
    assert.ok(wallet0.orders.some((order) => order.id === order1.id && order.status === 'pending'));
    assert.equal(wallet0.limits.min, 100);
    assert.equal(wallet0.limits.max, 10000000);
    assert.equal(upiLimits.live.min, 50000);
    assert.equal((await service.readUpiConfig(player, 'sandbox', opts)).provider.liveAllowed, false);

    assert.equal((await service.readUpiOrder(player, order1.id, opts)).status, 'pending');
    assert.equal(await statusOf(() => service.readUpiOrder(stranger, order1.id, opts)), 404);
    const firstVerify = await service.verifyUpiOrder(player, order1.id, opts);
    assert.equal(firstVerify.status, 'pending');
    provider.orders.set(order1.providerOrderId, {order_id: order1.providerOrderId, order_status: 'PAID', order_amount: 1, order_currency: 'INR'});
    provider.payments.set(order1.providerOrderId, [{cf_payment_id: payId('cfpay_1'), payment_status: 'SUCCESS', payment_amount: 2, payment_currency: 'INR', payment_time: new Date().toISOString()}]);
    assert.equal(await statusOf(() => service.verifyUpiOrder(player, order1.id, opts)), 502);
    assert.equal((await service.readUpiWallet(player, 'sandbox', opts)).balance, 0);
    provider.payments.set(order1.providerOrderId, [{cf_payment_id: payId('cfpay_1'), payment_status: 'SUCCESS', payment_amount: 1, payment_currency: 'INR', payment_time: new Date().toISOString()}]);
    const paid1 = await service.verifyUpiOrder(player, order1.id, opts);
    assert.equal(paid1.status, 'paid');
    assert.equal(paid1.providerPaymentId, payId('cfpay_1'));
    assert.equal(paid1.receipt.amount, 100);
    assert.equal(paid1.receipt.currency, 'INR');
    assert.match(paid1.receipt.receiptNo, /^VOLTA-UPI-/);
    const receipt1 = await service.readUpiReceipt(player, order1.id, opts);
    assert.equal(receipt1.receiptNo, paid1.receipt.receiptNo);
    assert.equal(await statusOf(() => service.readUpiReceipt(stranger, order1.id, opts)), 404);
    const paidAgain = await service.verifyUpiOrder(player, order1.id, opts);
    assert.equal(paidAgain.status, 'paid');
    const wallet1 = await service.readUpiWallet(player, 'sandbox', opts);
    assert.equal(wallet1.balance, 100);
    assert.equal(wallet1.receipts.filter((receipt) => receipt.orderId === order1.id).length, 1);

    const order2 = await make('2.00', 'intent');
    assert.equal(order2.amount, 200);
    assert.equal(order2.channel, 'intent');
    assert.equal(order2.qrImage, null);
    assert.equal(order2.upiIntent, 'upi://pay?pa=volta@upi&am=1.00');
    provider.orders.set(order2.providerOrderId, {order_id: order2.providerOrderId, order_status: 'PAID', order_amount: 2, order_currency: 'INR'});
    provider.payments.set(order2.providerOrderId, [{cf_payment_id: payId('cfpay_2'), payment_status: 'SUCCESS', payment_amount: 2, payment_currency: 'INR', payment_time: new Date().toISOString()}]);
    const event2 = signedWebhook({type: 'PAYMENT_SUCCESS_WEBHOOK', event_time: new Date().toISOString(), data: {order: {order_id: order2.providerOrderId, order_amount: 2}, payment: {cf_payment_id: payId('cfpay_2')}}});
    const hook2 = await service.handleUpiWebhook(event2.raw, event2.signature, event2.timestamp, opts);
    assert.equal(hook2.processed, true);
    assert.equal(hook2.status, 'paid');
    const hook2Again = await service.handleUpiWebhook(event2.raw, event2.signature, event2.timestamp, opts);
    assert.equal(hook2Again.duplicate, true);
    assert.equal((await service.readUpiWallet(player, 'sandbox', opts)).balance, 300);
    assert.equal(await statusOf(() => service.handleUpiWebhook(`${event2.raw} `, event2.signature, event2.timestamp, opts)), 401);
    const stale = signedWebhook({type: 'PAYMENT_SUCCESS_WEBHOOK', data: {order: {order_id: order2.providerOrderId}}}, {timestamp: String(Math.floor(Date.now() / 1000) - 600)});
    assert.equal(await statusOf(() => service.handleUpiWebhook(stale.raw, stale.signature, stale.timestamp, opts)), 401);
    const liveEvent = signedWebhook({type: 'PAYMENT_SUCCESS_WEBHOOK', event_time: new Date(Date.now() + 1000).toISOString(), data: {order: {order_id: order2.providerOrderId, order_amount: 2}, payment: {cf_payment_id: payId('cfpay_2')}}});
    assert.equal(await statusOf(() => service.handleUpiWebhook(liveEvent.raw, liveEvent.signature, liveEvent.timestamp, {env: {...providerEnv, CASHFREE_ENV: 'live'}})), 409);

    const order3 = await make('1', 'qrcode');
    const forged3 = signedWebhook({type: 'PAYMENT_SUCCESS_WEBHOOK', event_time: new Date().toISOString(), data: {order: {order_id: order3.providerOrderId, order_amount: 1}, payment: {cf_payment_id: payId('cfpay_forged')}}});
    const hook3 = await service.handleUpiWebhook(forged3.raw, forged3.signature, forged3.timestamp, opts);
    assert.equal(hook3.status, 'pending');
    assert.equal((await service.readUpiOrder(player, order3.id, opts)).status, 'pending');
    assert.equal((await service.readUpiWallet(player, 'sandbox', opts)).balance, 300);

    assert.equal(await statusOf(() => service.requestUpiRefund(stranger, order2.id, {reason: 'Not my order', requestKey: randomUUID()}, opts)), 404);
    assert.equal(await statusOf(() => service.requestUpiRefund(player, order2.id, {reason: 'no', requestKey: randomUUID()}, opts)), 400);
    const refundKey = randomUUID();
    const refund2 = await service.requestUpiRefund(player, order2.id, {amountPaise: 200, reason: 'Test refund request', requestKey: refundKey}, opts);
    assert.equal(refund2.status, 'requested');
    assert.equal(refund2.amount, 200);
    assert.equal(refund2.currency, 'INR');
    const refund2Replay = await service.requestUpiRefund(player, order2.id, {amountPaise: 200, reason: 'Test refund request', requestKey: refundKey}, opts);
    assert.equal(refund2Replay.id, refund2.id);
    assert.equal(await statusOf(() => service.requestUpiRefund(player, order2.id, {reason: 'Second refund', requestKey: randomUUID()}, opts)), 409);
    assert.equal((await service.readUpiOrder(player, order2.id, opts)).status, 'refund_requested');
    assert.equal(await statusOf(() => service.reviewUpiRefund(player, refund2.id, 'approve', 'self approve', opts)), 403);
    const approved2 = await service.reviewUpiRefund(finance, refund2.id, 'approve', 'Approved for settlement test', opts);
    assert.equal(approved2.refund.status, 'succeeded');
    assert.equal(approved2.payout.status, 'succeeded');
    assert.equal(approved2.order.status, 'refunded');
    assert.equal(await statusOf(() => service.reviewUpiRefund(finance, refund2.id, 'approve', 'again', opts)), 409);
    const reprocessed = await service.processUpiRefund(finance, refund2.id, opts);
    assert.equal(reprocessed.refund.status, 'succeeded');
    assert.equal(provider.calls.filter((call) => call.method === 'POST' && call.pathname.endsWith('/refunds')).length, 1);
    const wallet2 = await service.readUpiWallet(player, 'sandbox', opts);
    assert.equal(wallet2.balance, 100);
    assert.equal(wallet2.refunds.filter((refund) => refund.orderId === order2.id).length, 1);

    const refund1 = await service.requestUpiRefund(player, order1.id, {amount: 1, reason: 'Rejected then retried', requestKey: randomUUID()}, opts);
    const rejected1 = await service.reviewUpiRefund(finance, refund1.id, 'reject', 'Not eligible yet', opts);
    assert.equal(rejected1.refund.status, 'rejected');
    assert.equal((await service.readUpiOrder(player, order1.id, opts)).status, 'paid');
    assert.equal((await service.readUpiWallet(player, 'sandbox', opts)).balance, 100);
    const refund1b = await service.requestUpiRefund(player, order1.id, {amount: 1, reason: 'Approved on retry', requestKey: randomUUID()}, opts);
    assert.notEqual(refund1b.id, refund1.id);
    const approved1 = await service.reviewUpiRefund(finance, refund1b.id, 'approve', 'Approved on retry', opts);
    assert.equal(approved1.refund.status, 'succeeded');
    assert.equal(approved1.order.status, 'refunded');
    assert.equal((await service.readUpiWallet(player, 'sandbox', opts)).balance, 0);

    const order4 = await make('1.50', 'qrcode');
    const order5 = await make('1', 'intent');
    const order6 = await make('1', 'qrcode');
    provider.orders.set(order4.providerOrderId, {order_id: order4.providerOrderId, order_status: 'PAID', order_amount: 1.5, order_currency: 'INR'});
    provider.payments.set(order4.providerOrderId, [{cf_payment_id: payId('cfpay_4'), payment_status: 'SUCCESS', payment_amount: 1.5, payment_currency: 'INR', payment_time: new Date().toISOString()}]);
    provider.orders.set(order5.providerOrderId, {order_id: order5.providerOrderId, order_status: 'EXPIRED', order_amount: 1, order_currency: 'INR'});
    provider.orders.set(order6.providerOrderId, {order_id: order6.providerOrderId, order_status: 'TERMINATED', order_amount: 1, order_currency: 'INR'});
    provider.payments.set(order6.providerOrderId, [{cf_payment_id: payId('pay_6'), payment_status: 'FAILED', payment_amount: 1, payment_currency: 'INR', payment_message: 'UPI declined by bank'}]);
    const reconciled = await service.reconcileUpiPayments(finance, 'sandbox', opts);
    assert.ok(reconciled.results.some((row) => row.id === order4.id && row.status === 'paid'), JSON.stringify(reconciled));
    assert.equal((await service.readUpiWallet(player, 'sandbox', opts)).balance, 150);
    assert.equal((await service.verifyUpiOrder(player, order5.id, opts)).status, 'expired');
    const failed6 = await service.verifyUpiOrder(player, order6.id, opts);
    assert.equal(failed6.status, 'failed');
    assert.equal(failed6.failureReason, 'UPI declined by bank');
    assert.equal((await service.readUpiWallet(player, 'sandbox', opts)).balance, 150);

    const financeView = await service.readFinance(finance, 'sandbox', opts);
    assert.equal(financeView.settings.processingEnabled, true);
    assert.equal(financeView.settings.liveProcessingEnabled, false);
    assert.equal(financeView.provider.environment, 'sandbox');
    assert.equal(financeView.provider.configured, true);
    assert.equal(financeView.provider.webhookConfigured, true);
    assert.ok(financeView.orders.some((order) => order.id === order1.id && order.status === 'refunded'));
    assert.ok(financeView.refunds.some((refund) => refund.orderId === order2.id && refund.status === 'succeeded'));
    assert.ok(financeView.failedOrders.some((order) => order.id === order5.id));
    assert.ok(financeView.failedOrders.some((order) => order.id === order6.id));
    assert.ok(financeView.audit.length > 0);
    const serialized = JSON.stringify(financeView);
    assert.equal(serialized.includes(providerEnv.CASHFREE_CLIENT_SECRET), false);
    assert.equal(serialized.includes(providerEnv.CASHFREE_WEBHOOK_SECRET), false);
    const summary = await service.readUpiReconciliation(finance, 'sandbox', undefined, opts);
    assert.equal(summary.balanced, true);
    assert.equal(summary.controls.missingReceipts, 0);
    assert.equal(summary.controls.missingPaymentEntries, 0);
    assert.equal(summary.controls.missingRefundEntries, 0);
    assert.deepEqual(summary.issues, []);
    assert.equal(summary.date, new Date().toISOString().slice(0, 10));
    assert.equal(summary.currency, 'INR');

    const db = getDb();
    const isolation = await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('volta.scope', 'player', true), set_config('volta.actor', ${stranger.id}, true)`);
      const orders = await tx.execute(sql`select count(*)::int as n from payment_orders`);
      const ledger = await tx.execute(sql`select count(*)::int as n from payment_ledger`);
      let ledgerError = null;
      await tx.execute(sql`savepoint rls_probe`);
      try {
        await tx.execute(sql`insert into payment_ledger (user_id, mode, order_id, reference, kind, available, clearing) values (${stranger.id}, 'sandbox', ${order1.id}, 'rls-probe', 'non_gaming_payment', 100, -100)`);
        await tx.execute(sql`release savepoint rls_probe`);
      } catch (error) {
        await tx.execute(sql`rollback to savepoint rls_probe`);
        ledgerError = messageOf(error);
      }
      const settingsChanged = await tx.execute(sql`update payment_settings set processing_enabled = false where id = 1 returning id`);
      return {orders: orders.rows[0].n, ledger: ledger.rows[0].n, ledgerError, settingsChanged: settingsChanged.rows.length};
    });
    assert.equal(isolation.orders, 0);
    assert.equal(isolation.ledger, 0);
    assert.match(isolation.ledgerError ?? '', /row-level security/i);
    assert.equal(isolation.settingsChanged, 0);

    const guards = await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('volta.scope', 'provider', true), set_config('volta.actor', '', true)`);
      await tx.execute(sql`savepoint live_probe`);
      let liveError = null;
      try {
        await tx.execute(sql`insert into payment_orders (user_id, mode, amount, provider_order_id, request_key, expires_at) values (${player.id}, 'live', 50000, 'volta_live_probe', ${randomUUID()}, now() + interval '15 minutes')`);
        await tx.execute(sql`release savepoint live_probe`);
      } catch (error) {
        await tx.execute(sql`rollback to savepoint live_probe`);
        liveError = messageOf(error);
      }
      await tx.execute(sql`savepoint ledger_probe`);
      let ledgerError = null;
      try {
        await tx.execute(sql`update payment_ledger set reference = 'tampered' where user_id = ${player.id}`);
        await tx.execute(sql`release savepoint ledger_probe`);
      } catch (error) {
        await tx.execute(sql`rollback to savepoint ledger_probe`);
        ledgerError = messageOf(error);
      }
      await tx.execute(sql`set_config('volta.scope', 'staff', true)`);
      await tx.execute(sql`savepoint order_probe`);
      let revertError = null;
      try {
        await tx.execute(sql`update payment_orders set status = 'pending' where id = ${order1.id}`);
        await tx.execute(sql`release savepoint order_probe`);
      } catch (error) {
        await tx.execute(sql`rollback to savepoint order_probe`);
        revertError = messageOf(error);
      }
      return {liveError, ledgerError, revertError};
    });
    assert.match(guards.liveError ?? '', /live payment processing is not approved/i);
    assert.match(guards.ledgerError ?? '', /append-only|immutable|history/i);
    assert.match(guards.revertError ?? '', /cannot be reverted/i);

    const restored = await service.updateFinanceSettings(admin, {processingEnabled: false}, opts);
    assert.equal(restored.settings.processingEnabled, false);
  });
});
