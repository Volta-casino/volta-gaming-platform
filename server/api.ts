import express, { type Request, type Response, type NextFunction } from 'express';
import { and, count, desc, eq, gte, isNotNull, sql } from 'drizzle-orm';
import { auditLog, gameConfig, journal, payments, players, rounds } from '../db/schema.ts';
import { catalogue } from '../src/catalogue.js';
import { walletCurrency } from '../src/wallet-policy.js';
import { changeBankAccount, listBankAccounts } from './bank-store.ts';
import { amountCents, commitment, DomainError, fail, requireSandbox, resolveRound, uuid, walletMode } from './engine.ts';
import { can, type Principal } from './security.ts';
import { createCommitment, active, audit, ledgerReport, paymentView, post, profile, readWallet, roundHistory, roundView, scope, settleRound } from './store.ts';
import { dispatch, gatewayConfigured, handleWebhook, lockPayment, reconcile, requestPayment, requestRefund, reviewPayment } from './payments.ts';
import { createUpiOrder, handleUpiWebhook, processUpiRefund, readFinance, readUpiConfig, readUpiOrder, readUpiReceipt, readUpiReconciliation, readUpiWallet, reconcileUpiPayments, requestUpiRefund, reviewUpiRefund, updateFinanceSettings, verifyUpiOrder } from './upi-payments.ts';

export const app = express();
app.disable('x-powered-by');
app.disable('etag');
app.use((_request, response, next) => {
  response.set({'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff'});
  next();
});

const gatewayEvent = (request: Request) => (request as Request & {apiGateway?: {event?: {voltaActor?: Principal; voltaProduction?: boolean; voltaSandbox?: boolean}}}).apiGateway?.event;
const user = (request: Request): Principal => gatewayEvent(request)?.voltaActor ?? fail(401, 'Sign in with a confirmed account.');
const sandboxEnabled = (request: Request) => gatewayEvent(request)?.voltaProduction !== true && gatewayEvent(request)?.voltaSandbox === true;
function allowSandbox(request: Request) {
  if (!sandboxEnabled(request)) fail(403, 'Sandbox transactions are available only in isolated test environments.');
}
function bankMode(request: Request) {
  if (gatewayEvent(request)?.voltaProduction === true) return 'live';
  if (sandboxEnabled(request)) return 'sandbox';
  return fail(403, 'Banking is not available on this deployment.');
}
function staff(request: Request, ...roles: string[]) {
  const actor = user(request);
  if (!can(actor, ...roles)) fail(403, 'This action requires a VOLTA staff role.');
  return actor;
}
function upiMode(request: Request, value: unknown) {
  const mode = walletMode(value ?? (sandboxEnabled(request) ? 'sandbox' : 'live'));
  if (mode === 'sandbox') allowSandbox(request);
  return mode;
}
function payload(request: Request): Record<string, unknown> {
  if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) fail(400, 'A JSON object is required.');
  return request.body;
}

app.post('/api/payments/webhook', express.raw({type:'application/json', limit:'24kb', inflate:false}), async (request, response) => {
  allowSandbox(request);
  response.json(await handleWebhook(request.body, request.get('x-volta-timestamp'), request.get('x-volta-signature')));
});
app.post('/api/payments/provider/webhook', express.raw({type:'application/json', limit:'24kb', inflate:false}), async (request, response) => {
  response.json(await handleUpiWebhook(request.body, request.get('x-webhook-signature'), request.get('x-webhook-timestamp')));
});
app.use(express.json({limit:'24kb', inflate:false}));

app.get('/api/status', (request, response) => response.json({liveEnabled:false, sandboxEnabled:sandboxEnabled(request),
  sandboxPayments:sandboxEnabled(request) && gatewayConfigured(), permittedMarkets:[], currency:walletCurrency}));
app.get('/api/me', async (request, response) => {
  const actor = user(request);
  const player = await scope(actor, 'player', tx => profile(tx, actor));
  response.json({id:actor.id, email:actor.email, roles:actor.roles, suspended:player.suspended});
});
app.get('/api/wallet', async (request, response) => {
  const actor = user(request);
  const mode = walletMode(request.query.mode ?? (sandboxEnabled(request) ? 'sandbox' : 'live'));
  if (mode === 'sandbox') allowSandbox(request);
  response.json(await scope(actor, 'player', tx => readWallet(tx, actor, mode)));
});
app.post('/api/wallet/sandbox-grant', async (request, response) => {
  const actor = user(request);
  allowSandbox(request);
  const result = await scope(actor, 'player', async tx => {
    await active(tx, actor, 'sandbox');
    const added = await post(tx, actor.id, 'sandbox', 'first-sandbox-allocation', 'sandbox_allocation', 100000, 0);
    return {added, ...await readWallet(tx, actor, 'sandbox')};
  });
  response.json(result);
});
app.post('/api/payments/deposit', async (request, response) => {
  const actor = user(request);
  const body = payload(request);
  const mode = walletMode(body.mode);
  requireSandbox(mode);
  allowSandbox(request);
  response.json(await requestPayment(actor, mode, 'deposit', body));
});
app.post('/api/payments/withdrawal', async (request, response) => {
  const actor = user(request);
  const body = payload(request);
  const mode = walletMode(body.mode);
  requireSandbox(mode);
  allowSandbox(request);
  response.json(await requestPayment(actor, mode, 'withdrawal', body));
});
app.get('/api/rounds', async (request, response) => {
  const actor = user(request);
  response.json(await scope(actor, 'player', tx => roundHistory(tx, actor.id, walletMode(request.query.mode))));
});
app.post('/api/rounds/commit', async (request, response) => {
  const actor = user(request);
  const body = payload(request);
  allowSandbox(request);
  response.json(await scope(actor, 'player', tx => createCommitment(tx, actor, walletMode(body.mode), body.game)));
});
app.post('/api/rounds/settle', async (request, response) => {
  const actor = user(request);
  const body = payload(request);
  allowSandbox(request);
  response.json(await scope(actor, 'player', tx => settleRound(tx, actor, walletMode(body.mode), body)));
});
app.post('/api/rounds/verify', async (request, response) => {
  const actor = user(request);
  const body = payload(request);
  const id = uuid(body.id);
  const mode = walletMode(body.mode);
  const row = await scope(actor, 'player', async tx => (await tx.select().from(rounds).where(and(eq(rounds.id, id), eq(rounds.userId, actor.id), eq(rounds.mode, mode), isNotNull(rounds.settledAt))))[0]);
  if (!row || !row.selection || !row.clientSeed) return fail(404, 'Settled round not found.');
  const recalculated = resolveRound(row.game, row.selection, row.stake, row.serverSeed, row.clientSeed, id);
  const expected = row.outcome as typeof recalculated;
  const originalHash = JSON.stringify(expected?.result, Object.keys(recalculated.result).sort());
  const recalculatedHash = JSON.stringify(recalculated.result, Object.keys(recalculated.result).sort());
  response.json({verified: commitment(row.serverSeed) === row.commitment && row.payout === recalculated.payout && recalculated.multiplier === expected?.multiplier && originalHash === recalculatedHash, ...roundView(row)});
});

app.get('/api/admin/banking', async (request, response) => response.json(await listBankAccounts(staff(request, 'volta-admin'), true, bankMode(request))));
app.post('/api/admin/banking', async (request, response) => response.json(await changeBankAccount(staff(request, 'volta-admin'), true, bankMode(request), payload(request))));
app.get('/api/banking', async (request, response) => response.json(await listBankAccounts(user(request), false, bankMode(request))));
app.post('/api/banking', async (request, response) => response.json(await changeBankAccount(user(request), false, bankMode(request), payload(request))));

app.get('/api/admin', async (request, response) => {
  const actor = staff(request, 'volta-finance','volta-risk','volta-games','volta-auditor');
  const mode = walletMode(request.query.mode);
  const result = await scope(actor, 'staff', async tx => {
    const finance = can(actor,'volta-finance','volta-auditor');
    const risk = can(actor,'volta-risk','volta-auditor');
    const games = can(actor,'volta-games','volta-auditor');
    const [requestRows, roundRows, playerRows, report, config, logs, alerts, payoutRows] = await Promise.all([
      finance ? tx.select().from(payments).where(eq(payments.mode, mode)).orderBy(desc(payments.createdAt)).limit(75) : [],
      games || risk || finance ? tx.select().from(rounds).where(and(eq(rounds.mode, mode), isNotNull(rounds.settledAt))).orderBy(desc(rounds.settledAt)).limit(50) : [],
      risk ? tx.select().from(players).orderBy(desc(players.createdAt)).limit(50) : [],
      finance ? ledgerReport(tx, mode) : null,
      games ? tx.select().from(gameConfig).where(eq(gameConfig.mode, mode)) : [],
      can(actor,'volta-auditor') ? tx.select().from(auditLog).where(eq(auditLog.mode, mode)).orderBy(desc(auditLog.createdAt)).limit(75) : [],
      risk ? tx.select({userId:payments.userId, count:count(), total:sql<string>`sum(${payments.amount})::text`}).from(payments)
        .where(and(eq(payments.mode,mode),eq(payments.kind,'withdrawal'),gte(payments.createdAt,new Date(Date.now()-86400000))))
        .groupBy(payments.userId).having(sql`count(*) >= 3 or sum(${payments.amount}) >= 50000`).limit(50) : [],
      finance ? tx.select().from(journal).where(and(eq(journal.mode,mode),eq(journal.kind,'game_payout'))).orderBy(desc(journal.createdAt)).limit(50) : [],
    ]);
    return {mode, roles:actor.roles, account:actor.id, payments:requestRows.map(row => ({...paymentView(row),
      ...(row.mode === 'sandbox' && !sandboxEnabled(request) ? {currency:null, unit:'test_units', checkout:null} : {}),
      userId:row.userId, requestedBy:row.requestedBy})),
      rounds:roundRows.map(row => ({...roundView(row), userId:row.userId})), players:playerRows, report,
      games:games ? catalogue.map(game => ({id:game.id, name:game.name, enabled:config.find(item => item.game === game.id)?.enabled ?? true, maximum:config.find(item => item.game === game.id)?.maximum ?? 10000})) : [],
      logs, alerts, payouts:payoutRows};
  });
  response.json(result);
});

app.post('/api/admin/players/:id', async (request, response) => {
  const actor = staff(request, 'volta-risk');
  const id = uuid(request.params.id);
  const {suspended} = payload(request);
  if (typeof suspended !== 'boolean' || id === actor.id) return fail(400, 'Invalid account restriction.');
  response.json(await scope(actor, 'staff', async tx => {
    const [row] = await tx.update(players).set({suspended}).where(eq(players.userId, id)).returning();
    if (!row) fail(404, 'Player not found.');
    await audit(tx, actor, 'sandbox', 'account_restriction_changed', id, {suspended});
    return row;
  }));
});
app.post('/api/admin/games/:id', async (request, response) => {
  const actor = staff(request, 'volta-games');
  allowSandbox(request);
  const body = payload(request);
  const mode = walletMode(body.mode);
  const id = request.params.id;
  if (mode !== 'sandbox' || typeof body.enabled !== 'boolean' || !catalogue.some(game => game.id === id)) return fail(400, 'Invalid sandbox game configuration.');
  const enabled = body.enabled;
  const maximum = amountCents(body.maximum, 10000);
  response.json(await scope(actor, 'staff', async tx => {
    await tx.insert(gameConfig).values({game:id, mode, enabled, maximum}).onConflictDoUpdate({target:[gameConfig.game, gameConfig.mode],set:{enabled, maximum}});
    await audit(tx, actor, 'sandbox', 'game_configuration_changed', id, {enabled, maximum});
    return {id, enabled, maximum};
  }));
});
app.post('/api/admin/payments/:id/:action', async (request, response) => {
  const actor = staff(request, 'volta-finance');
  const id = uuid(request.params.id);
  const body = payload(request);
  const mode = walletMode(body.mode);
  const action = request.params.action;
  requireSandbox(mode);
  allowSandbox(request);
  if (action === 'approve' || action === 'reject') return response.json(await reviewPayment(actor, mode, id, action));
  if (action === 'refund') return response.json(await requestRefund(actor, mode, id));
  const row = await scope(actor, 'staff', tx => lockPayment(tx, id, mode));
  if (row.userId === actor.id) return fail(403, 'You cannot process payments for your own account.');
  if (action === 'dispatch') return response.json(await dispatch(row));
  if (action === 'reconcile') return response.json(await reconcile(row));
  return fail(404, 'Unknown payment operation.');
});

app.get('/api/payments/upi/config', async (request, response) => {
  const actor = user(request);
  response.json(await readUpiConfig(actor, upiMode(request, request.query.mode)));
});
app.get('/api/payments/upi/wallet', async (request, response) => {
  const actor = user(request);
  response.json(await readUpiWallet(actor, upiMode(request, request.query.mode)));
});
app.post('/api/payments/upi/orders', async (request, response) => {
  const actor = user(request);
  const body = payload(request);
  const mode = upiMode(request, body.mode ?? (sandboxEnabled(request) ? 'sandbox' : 'live'));
  if (mode === 'live' && sandboxEnabled(request)) return fail(403, 'Live payments are unavailable in the sandbox preview.');
  response.json(await createUpiOrder(actor, {...body, mode}));
});
app.get('/api/payments/upi/orders/:id', async (request, response) => {
  const actor = user(request);
  response.json(await readUpiOrder(actor, uuid(request.params.id)));
});
app.post('/api/payments/upi/orders/:id/verify', async (request, response) => {
  const actor = user(request);
  response.json(await verifyUpiOrder(actor, uuid(request.params.id)));
});
app.post('/api/payments/upi/orders/:id/refund-requests', async (request, response) => {
  const actor = user(request);
  response.json(await requestUpiRefund(actor, uuid(request.params.id), payload(request)));
});
app.get('/api/payments/upi/receipts/:orderId', async (request, response) => {
  const actor = user(request);
  response.json(await readUpiReceipt(actor, uuid(request.params.orderId)));
});

app.get('/api/admin/finance', async (request, response) => {
  const actor = staff(request, 'volta-finance', 'volta-auditor', 'volta-admin');
  const mode = upiMode(request, request.query.mode);
  response.json(await readFinance(actor, mode));
});
app.get('/api/admin/finance/reconciliation', async (request, response) => {
  const actor = staff(request, 'volta-finance', 'volta-auditor', 'volta-admin');
  const mode = upiMode(request, request.query.mode);
  const date = typeof request.query.date === 'string' ? request.query.date : undefined;
  response.json(await readUpiReconciliation(actor, mode, date));
});
app.post('/api/admin/finance/settings', async (request, response) => {
  const actor = staff(request, 'volta-admin');
  response.json(await updateFinanceSettings(actor, payload(request)));
});
app.post('/api/admin/finance/refunds/:id/review', async (request, response) => {
  const actor = staff(request, 'volta-finance');
  const body = payload(request);
  response.json(await reviewUpiRefund(actor, uuid(request.params.id), String(body.decision ?? ''), typeof body.note === 'string' ? body.note : undefined));
});
app.post('/api/admin/finance/refunds/:id/process', async (request, response) => {
  const actor = staff(request, 'volta-finance');
  response.json(await processUpiRefund(actor, uuid(request.params.id)));
});
app.post('/api/admin/finance/reconcile', async (request, response) => {
  const actor = staff(request, 'volta-finance', 'volta-auditor', 'volta-admin');
  const body = payload(request);
  const mode = upiMode(request, body.mode ?? (sandboxEnabled(request) ? 'sandbox' : 'live'));
  response.json(await reconcileUpiPayments(actor, mode));
});

app.use((_request, response) => response.status(404).json({error:'Endpoint not found.'}));
app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
  if (error instanceof DomainError) return response.status(error.status).json({error:error.message});
  const status = (error as {status?: number})?.status;
  if (status === 400 || status === 413 || status === 415) return response.status(status).json({error:'Invalid or oversized request.'});
  console.error('VOLTA API: operation failed', (error as {name?: string})?.name ?? 'UnknownError');
  response.status(500).json({error:'The operation could not be completed. Please try again.'});
});
