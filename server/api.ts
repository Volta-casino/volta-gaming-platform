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
import { listPayAccounts, readPayAccount } from './pay-accounts.ts';
import { sandboxProvider } from './payment-provider.ts';
import { changeReward, getRewards, manageRewards, requestReward, rewardOperations } from './rewards.ts';
import { sandboxGatewayCurrency } from '../src/wallet-policy.js';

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
function payload(request: Request): Record<string, unknown> {
  if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) fail(400, 'A JSON object is required.');
  return request.body;
}

app.post(['/api/payments/webhook', `/api/payments/webhooks/${sandboxProvider}`], express.raw({type:'application/json', limit:'24kb', inflate:false}), async (request, response) => {
  allowSandbox(request);
  response.json(await handleWebhook(request.body, request.get('x-volta-timestamp'), request.get('x-volta-signature')));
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
  const wallet = await scope(actor, 'player', tx => readWallet(tx, actor, mode));
  response.json({...wallet, currency:mode === 'sandbox' ? sandboxGatewayCurrency : walletCurrency,
    ...(mode === 'live' ? {account:await readPayAccount(actor)} : {})});
});
app.post('/api/wallet/account', async (request,response) => response.json(await readPayAccount(user(request),true)));
app.get('/api/wallet/transactions', async (request,response) => {
  const actor = user(request);
  const mode = walletMode(request.query.mode ?? (sandboxEnabled(request) ? 'sandbox' : 'live'));
  if (mode === 'sandbox') allowSandbox(request);
  const entries = await scope(actor,'player',tx => tx.select().from(journal).where(and(eq(journal.userId,actor.id),eq(journal.mode,mode)))
    .orderBy(desc(journal.createdAt),desc(journal.id)).limit(100));
  response.json({mode,currency:mode === 'live' ? walletCurrency : sandboxGatewayCurrency,entries});
});
app.post('/api/payments/orders', async (request,response) => {
  const actor = user(request);
  const body = payload(request);
  requireSandbox(walletMode(body.mode ?? 'live'));
  allowSandbox(request);
  if (body.currency !== sandboxGatewayCurrency) return fail(400,'The test gateway accepts USD test units only.');
  response.json(await requestPayment(actor,'sandbox','deposit',{amount:body.amountMinor,requestKey:body.requestKey}));
});
app.get('/api/payments/orders/:id', async (request,response) => {
  const actor = user(request);
  const mode = walletMode(request.query.mode ?? (sandboxEnabled(request) ? 'sandbox' : 'live'));
  if (mode === 'sandbox') allowSandbox(request);
  const id = uuid(request.params.id);
  return response.json(await scope(actor,'player',async tx => {
    const [row] = await tx.select().from(payments).where(and(eq(payments.id,id),eq(payments.userId,actor.id),eq(payments.mode,mode),eq(payments.kind,'deposit')));
    if (!row) return fail(404,'Payment order not found.');
    return paymentView(row);
  }));
});
app.get('/api/payments/history', async (request,response) => {
  const actor = user(request);
  const mode = walletMode(request.query.mode ?? (sandboxEnabled(request) ? 'sandbox' : 'live'));
  if (mode === 'sandbox') allowSandbox(request);
  const rows = await scope(actor,'player',tx => tx.select().from(payments).where(and(eq(payments.userId,actor.id),eq(payments.mode,mode)))
    .orderBy(desc(payments.createdAt),desc(payments.id)).limit(100));
  response.json({mode,currency:mode === 'live' ? walletCurrency : sandboxGatewayCurrency,payments:rows.map(paymentView)});
});
app.post('/api/payments/refunds', async (request,response) => {
  const actor = staff(request,'volta-finance');
  const body = payload(request);
  requireSandbox(walletMode(body.mode ?? 'live'));
  allowSandbox(request);
  response.json(await requestRefund(actor,'sandbox',uuid(body.orderId)));
});
app.get('/api/rewards', async (request,response) => response.json(await getRewards(user(request))));
app.post('/api/rewards/redemptions', async (request,response) => response.json(await requestReward(user(request),payload(request))));
app.post('/api/rewards/redemptions/:id/cancel', async (request,response) => response.json(await changeReward(user(request),uuid(request.params.id),'cancel')));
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

app.get('/api/admin/pay', async (request,response) => {
  const actor = staff(request,'volta-finance','volta-auditor');
  const mode = walletMode(request.query.mode ?? 'live');
  const search = request.query.id === undefined ? undefined : uuid(request.query.id);
  const [accounts, records] = await Promise.all([listPayAccounts(actor),scope(actor,'staff',async tx => {
    const [report, matches, security] = await Promise.all([
      ledgerReport(tx,mode),
      search ? tx.select().from(payments).where(and(eq(payments.mode,mode),sql`(${payments.id} = ${search} or ${payments.userId} = ${search})`))
        .orderBy(desc(payments.createdAt)).limit(75) : [],
      can(actor,'volta-auditor') ? tx.select().from(auditLog).where(and(eq(auditLog.mode,mode),sql`(${auditLog.action} like 'pay\\_%' or
        ${auditLog.action} like 'payment\\_%' or ${auditLog.action} like 'reward\\_%' or ${auditLog.action} like 'bank\\_%')`))
        .orderBy(desc(auditLog.createdAt)).limit(50) : [],
    ]);
    return {report,matches:matches.map(row => ({id:row.id,userId:row.userId,kind:row.kind,status:row.status,amount:row.amount,createdAt:row.createdAt})),
      security:security.map(row => ({id:row.id,actor:row.actor,action:row.action,target:row.target,createdAt:row.createdAt}))};
  })]);
  response.json({accounts,...records,provider:{id:sandboxProvider,testConfigured:sandboxEnabled(request) && gatewayConfigured(),liveEnabled:false}});
});
app.get('/api/admin/rewards', async (request,response) => response.json(await rewardOperations(staff(request,'volta-admin'))));
app.post('/api/admin/rewards', async (request,response) => response.json(await manageRewards(staff(request,'volta-admin'),payload(request))));
app.post('/api/admin/rewards/redemptions/:id', async (request,response) => {
  const actor = staff(request,'volta-admin');
  const body = payload(request);
  if (body.action === 'cancel') return fail(400,'Use reject for administrator review.');
  response.json(await changeReward(actor,uuid(request.params.id),body.action,body.deliveryReference));
});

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
  if (action === 'reconcile') return response.json(await reconcile(row,actor));
  return fail(404, 'Unknown payment operation.');
});

app.use((_request, response) => response.status(404).json({error:'Endpoint not found.'}));
app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
  if (error instanceof DomainError) return response.status(error.status).json({error:error.message});
  const status = (error as {status?: number})?.status;
  if (status === 400 || status === 413 || status === 415) return response.status(status).json({error:'Invalid or oversized request.'});
  console.error('VOLTA API: operation failed', (error as {name?: string})?.name ?? 'UnknownError');
  response.status(500).json({error:'The operation could not be completed. Please try again.'});
});
