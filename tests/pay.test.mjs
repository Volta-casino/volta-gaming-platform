import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { providerWebhookPath } from '../server/payment-provider.ts';
import { verifySignature } from '../server/security.ts';

test('only the configured sandbox webhook path can bypass the Identity boundary', () => {
  assert.equal(providerWebhookPath.test('/api/payments/webhooks/sandbox'),true);
  assert.equal(providerWebhookPath.test('/api/payments/webhooks/unknown'),false);
  assert.equal(providerWebhookPath.test('/api/payments/webhooks/sandbox/log'),false);
  assert.equal(providerWebhookPath.test('/api/payments/orders'),false);
});

test('webhook verification binds both the timestamp and the exact payload bytes', () => {
  const time=Date.now();
  const timestamp=String(Math.floor(time/1000));
  const key=randomBytes(32).toString('hex');
  const raw=Buffer.from('{"test":true}');
  const signature=createHmac('sha256',key).update(`${timestamp}.`).update(raw).digest('hex');
  assert.equal(verifySignature(raw,timestamp,signature,key,time),true);
  assert.equal(verifySignature(Buffer.concat([raw,Buffer.from(' ')]),timestamp,signature,key,time),false);
  assert.equal(verifySignature(raw,timestamp,signature,key,time+301000),false);
});

test('VOLTA Pay with an isolated migrated database', {skip:process.env.VOLTA_PAY_DB_TEST!=='1'}, async testRun => {
  const connection = new URL(process.env.NETLIFY_DB_URL);
  assert.equal(connection.hostname,'127.0.0.1','Only run integration tests against a disposable local database.');
  assert.equal(connection.username,'volta_pay_test','Use a local non-BYPASSRLS test role.');
  assert.equal(process.env.NETLIFY_DB_DRIVER,'server');
  const {default:serverless}=await import('serverless-http');
  const {app}=await import('../server/api.ts');
  const {default:netlifyApi}=await import('../netlify/functions/api.mts');
  const {db}=await import('../db/index.ts');
  const {post,scope}=await import('../server/store.ts');
  const {sql}=await import('drizzle-orm');
  const [role]= (await db.execute(sql`select current_user as name, rolbypassrls, rolsuper from pg_roles where rolname = current_user`)).rows;
  assert.deepEqual(role,{name:'volta_pay_test',rolbypassrls:false,rolsuper:false});
  const handle=serverless(app);
  const principal=(...roles)=>({id:randomUUID(),email:'pay-test@example.invalid',roles});
  const player=principal(), other=principal(), finance=principal('volta-finance'), admin=principal('volta-admin');
  const key=randomBytes(32).toString('hex');
  process.env.VOLTA_SANDBOX_GATEWAY_ORIGIN='https://sandbox.example.invalid';
  process.env.VOLTA_SANDBOX_CHECKOUT_ORIGIN='https://sandbox.example.invalid';
  process.env.VOLTA_SANDBOX_GATEWAY_TOKEN=randomBytes(32).toString('hex');
  process.env.VOLTA_SANDBOX_WEBHOOK_SECRET=key;
  const providerRecords=new Map();
  let badVerification=false;
  let remoteFetches=0;
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (url, options) => {
    const target=new URL(url);
    assert.equal(target.origin,'https://sandbox.example.invalid');
    remoteFetches++;
    if (options.method==='POST') {
      const submitted=JSON.parse(options.body);
      assert.equal(submitted.reference,options.headers['Idempotency-Key']);
      if (!providerRecords.has(submitted.reference)) providerRecords.set(submitted.reference,{id:randomUUID(),reference:submitted.reference,
        kind:submitted.kind,amount:submitted.amount,currency:submitted.currency,environment:'sandbox',status:'succeeded'});
      return Response.json(providerRecords.get(submitted.reference));
    }
    const record=providerRecords.get(target.pathname.split('/').at(-1));
    return record ? Response.json(badVerification?{...record,amount:record.amount+1}:record) : new Response(null,{status:404});
  };
  testRun.after(async () => {globalThis.fetch=originalFetch;await db.$client.end();});
  async function call(actor, url, body, status=200, headers={}) {
    const [path,query='']=url.split('?');
    const result=await handle({version:'2.0',rawPath:path,rawQueryString:query,headers:{'content-type':'application/json',...headers},
      requestContext:{http:{method:body===undefined?'GET':'POST'}},body:typeof body==='string'?body:JSON.stringify(body),voltaActor:actor,voltaSandbox:true},{});
    const response=JSON.parse(result.body);
    assert.equal(result.statusCode,status,`${path}: ${response.error??result.statusCode}`);
    return response;
  }
  const sandboxWallet=actor=>call(actor,'/api/wallet?mode=sandbox');
  let deposit;
  await testRun.test('Netlify request adapter retains authentication and origin checks',async()=>{
    const context={cookies:{get:()=>undefined},deploy:{context:'deploy-preview'}};
    const status=await netlifyApi(new Request('https://volta.example.invalid/api/status'),context);
    assert.equal(status.status,200);
    assert.equal((await status.json()).liveEnabled,false);
    assert.equal((await netlifyApi(new Request('https://volta.example.invalid/api/wallet'),context)).status,401);
    assert.equal((await netlifyApi(new Request('https://volta.example.invalid/api/wallet/account',{method:'POST'}),context)).status,403);
    const hook=await netlifyApi(new Request('https://volta.example.invalid/api/payments/webhooks/sandbox',{
      method:'POST',headers:{'content-type':'application/json'},body:'{}'}),context);
    assert.equal(hook.status,401);
    assert.match((await hook.json()).error,/webhook signature/);
  });
  await testRun.test('INR account opening is idempotent and excludes historical USD postings',async()=>{
    assert.equal((await call(player,'/api/wallet?mode=live')).account.status,'not_opened');
    await call(player,'/api/wallet/sandbox-grant',{});
    const [original] = (await sandboxWallet(player)).entries;
    assert.equal((await call(player,'/api/wallet/account',{})).status,'locked');
    assert.equal((await call(player,'/api/wallet/account',{})).status,'locked');
    assert.equal((await call(player,'/api/wallet?mode=live')).account.availablePaise,0);
    assert.deepEqual((await call(player,'/api/wallet/transactions?mode=live')).entries,[]);
    assert.deepEqual((await call(player,'/api/wallet/transactions?mode=sandbox')).entries,[original]);
    assert.equal((await sandboxWallet(other)).available,0);
    const {rows:foreignAccounts}=await scope(other,'player',tx=>tx.execute(sql`select user_id from pay_accounts where user_id = ${player.id}`));
    assert.deepEqual(foreignAccounts,[]);
    await call(player,'/api/wallet',{available:999},404);
    await assert.rejects(scope(player,'player',tx=>post(tx,player.id,'live','test','test',1000,0)));
    assert.equal((await call(player,'/api/wallet/sandbox-grant',{})).added,false);
  });
  await testRun.test('payment order only posts after verified status; duplicate delivery does not repost',async()=>{
    const order={requestKey:randomUUID(),amountMinor:100000,mode:'sandbox',currency:'USD'};
    await call(player,'/api/payments/orders',{...order,mode:'live',currency:'INR'},403);
    await call(player,'/api/payments/orders',{...order,amountMinor:100000.01},400);
    badVerification=true;
    await call(player,'/api/payments/orders',order,502);
    assert.equal((await sandboxWallet(player)).available,100000);
    badVerification=false;
    deposit=await call(player,'/api/payments/orders',order);
    assert.equal(deposit.currency,'USD');
    assert.equal(deposit.status,'succeeded');
    assert.equal((await call(player,'/api/payments/orders',order)).id,deposit.id);
    assert.equal((await call(player,`/api/payments/orders/${deposit.id}`)).id,deposit.id);
    await call(other,`/api/payments/orders/${deposit.id}`,undefined,404);
    assert.deepEqual((await call(other,'/api/payments/history?mode=sandbox')).payments,[]);
    const raw=JSON.stringify({eventId:randomUUID(),reference:deposit.id,environment:'sandbox'});
    const timestamp=String(Math.floor(Date.now()/1000));
    const signature=createHmac('sha256',key).update(`${timestamp}.`).update(raw).digest('hex');
    await call(null,'/api/payments/webhooks/sandbox',raw,401);
    const headers={'x-volta-timestamp':timestamp,'x-volta-signature':signature};
    await call(null,'/api/payments/webhooks/sandbox',raw,200,headers);
    const fetches=remoteFetches;
    await call(null,'/api/payments/webhooks/sandbox',raw,200,headers);
    assert.equal(remoteFetches,fetches);
    assert.equal((await sandboxWallet(player)).available,200000);
  });
  await testRun.test('refund hold, independent review, settlement and reconciliation balance',async()=>{
    const request={mode:'sandbox',orderId:deposit.id};
    await call(player,'/api/payments/refunds',request,403);
    const refund=await call(finance,'/api/payments/refunds',request);
    assert.equal((await call(finance,'/api/payments/refunds',request)).id,refund.id);
    assert.equal((await sandboxWallet(player)).pending,100000);
    await call(finance,`/api/admin/payments/${refund.id}/approve`,{mode:'sandbox'},403);
    await call(admin,`/api/admin/payments/${refund.id}/approve`,{mode:'sandbox'});
    await call(admin,`/api/admin/payments/${refund.id}/dispatch`,{mode:'sandbox'});
    await call(admin,`/api/admin/payments/${refund.id}/reconcile`,{mode:'sandbox'});
    const wallet=await sandboxWallet(player);
    assert.equal(wallet.available,100000);
    assert.equal(wallet.pending,0);
    assert.ok(wallet.entries.every(entry=>entry.available+entry.pending+entry.house===0));
    const report=await call(admin,`/api/admin/pay?mode=sandbox&id=${deposit.id}`);
    assert.equal(report.report.balanced,true);
    assert.equal(report.matches[0].id,deposit.id);
    assert.ok(report.security.some(event=>event.action==='payment_reconciled'));
    await assert.rejects(scope(admin,'staff',tx=>tx.execute(sql`delete from journal`)));
  });
  await testRun.test('promotional redemption keeps points isolated and requires staff and inventory',async()=>{
    const management='/api/admin/rewards';
    await call(finance,management,undefined,403);
    const {id:itemId}=await call(admin,management,{action:'catalogue',title:'Supplier test item',supplier:'Test fixture',cost:100});
    await call(admin,management,{action:'availability',itemId,enabled:true});
    const award={action:'achievement',userId:player.id,reference:`test-${randomUUID()}`,points:300};
    await call(admin,management,award);
    await call(admin,management,award);
    const key=randomUUID();
    const redemption=await call(player,'/api/rewards/redemptions',{itemId,requestKey:key});
    assert.equal((await call(player,'/api/rewards/redemptions',{itemId,requestKey:key})).id,redemption.id);
    assert.equal((await call(player,'/api/rewards')).availablePoints,200);
    assert.deepEqual((await call(other,'/api/rewards')).requests,[]);
    await call(other,`/api/rewards/redemptions/${redemption.id}/cancel`,{},404);
    const review=`${management}/redemptions/${redemption.id}`;
    await call(player,review,{action:'approve'},403);
    await call(admin,review,{action:'approve'},409);
    await call(admin,management,{action:'inventory',itemId,reference:randomUUID(),expiresAt:new Date(Date.now()+86400000).toISOString()});
    assert.equal((await call(admin,review,{action:'approve'})).status,'approved');
    const delivered=await call(admin,review,{action:'record_delivery',deliveryReference:randomUUID()});
    assert.equal(delivered.status,'delivery_recorded');
    assert.equal('deliveryReference' in delivered,false);
    const pending=await call(player,'/api/rewards/redemptions',{itemId,requestKey:randomUUID()});
    assert.equal((await call(player,`/api/rewards/redemptions/${pending.id}/cancel`,{})).status,'cancelled');
    assert.equal((await call(player,'/api/rewards')).availablePoints,200);
    assert.equal((await sandboxWallet(player)).available,100000);
    await assert.rejects(scope(player,'player',tx=>tx.execute(sql`insert into reward_journal (user_id, reference, kind, delta) values (${player.id}, 'forged', 'achievement', 100)`)));
    await assert.rejects(scope(player,'player',tx=>tx.execute(sql`insert into reward_journal (user_id, reference, kind, delta) values (${player.id}, 'forged-release', 'release', 100)`)));
    await assert.rejects(scope(admin,'staff',tx=>tx.execute(sql`update reward_journal set delta = 10`)));
  });
});
