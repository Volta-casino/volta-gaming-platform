import assert from 'node:assert/strict';
import { createDecipheriv, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import serverless from 'serverless-http';
import { app } from '../server/api.ts';
import { bankAAD, encryptionKey, sealBankDetails, validateBankDetails } from '../server/banking.ts';
import { parseRemote } from '../server/payments.ts';
import { formatAmount, toMinorUnits } from '../src/wallet-policy.js';

const handler = serverless(app);
const actor = '04cad80d-ca3b-487a-b5fb-4efdff915269';
const fixture = {method:'bank',bankName:'Example Bank',accountNumber:'9012345678',ifsc:'test0001234',accountHolder:'Test Person',branch:'Test Branch'};

function call(path, {roles, production = true, sandbox = false, body, query = ''} = {}) {
  return handler({version:'2.0', rawPath:path, rawQueryString:query,
    requestContext:{http:{method:body?'POST':'GET', sourceIp:'127.0.0.1'}},
    headers:body?{'content-type':'application/json'}:{}, body:body?JSON.stringify(body):undefined,
    voltaActor:roles ? {id:actor, email:'admin@example.test', roles} : null,
    voltaProduction:production, voltaSandbox:sandbox}, {});
}

test('settlement bank reads and writes require an authenticated administrator', async () => {
  for (const body of [undefined,{...fixture,action:'add'}]) {
    assert.equal((await call('/api/admin/banking',{body})).statusCode,401);
    for (const roles of [[],['volta-finance'],['volta-auditor'],['volta-finance','volta-auditor']]) {
      const denied = await call('/api/admin/banking',{roles,body});
      assert.equal(denied.statusCode,403);
      assert.equal(denied.headers['cache-control'],'no-store');
      assert.ok(!denied.body.includes(fixture.accountNumber));
    }
  }
  assert.equal((await call('/api/banking')).statusCode,401);
  assert.equal((await call('/api/admin/banking',{roles:['volta-admin'],production:false})).statusCode,403);
});

test('bank details validate and mask identifiers without returning rejected input', () => {
  const bank = validateBankDetails(fixture,true);
  assert.equal(bank.mask,'•••• 5678');
  assert.equal(bank.details.ifsc,'TEST0001234');
  const upi = validateBankDetails({method:'upi',upi:'dummy.name@testbank'},false);
  assert.equal(upi.mask,'••••@testbank');
  assert.throws(()=>validateBankDetails({method:'upi',upi:'dummy.name@testbank'},true),/account type/);
  for (const input of [{ifsc:'TEST1001234'},{accountNumber:'123'},{accountHolder:' '},{upi:'not a upi id'},{branch:'\nTest'}]) {
    assert.throws(()=>validateBankDetails({...fixture,...input},false));
  }
});

test('AES-GCM uses unique nonces and authenticates ciphertext, account, revision and environment', () => {
  const key = randomBytes(32);
  assert.deepEqual(encryptionKey(key.toString('hex')),key);
  assert.equal(encryptionKey('invalid'),null);
  const details = validateBankDetails(fixture,false).details;
  const aad = bankAAD(actor,actor,'bank',1,'live');
  const sealed = sealBankDetails(details,key,aad);
  assert.notEqual(sealed,sealBankDetails(details,key,aad));
  assert.ok(!sealed.includes(fixture.accountNumber));
  const [version, nonce, tag, body] = sealed.split('.');
  assert.equal(version,'v1');
  function open(context, data = Buffer.from(body,'base64url')) {
    const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(nonce,'base64url'));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(Buffer.from(tag,'base64url'));
    return JSON.parse(Buffer.concat([decipher.update(data),decipher.final()]));
  }
  assert.deepEqual(open(aad),details);
  for (const substituted of [bankAAD(actor,null,'bank',1,'live'),bankAAD(actor,actor,'bank',2,'live'),bankAAD(actor,actor,'bank',1,'sandbox')]) assert.throws(()=>open(substituted));
  const tampered=Buffer.from(body,'base64url');
  tampered[0]^=1;
  assert.throws(()=>open(aad,tampered));
});

test('INR uses exact paise inputs and Indian grouping without converting test units', () => {
  assert.equal(toMinorUnits('0.01'),1);
  assert.equal(toMinorUnits('1000.10'),100010);
  assert.equal(formatAmount(12345678,'live'),'₹1,23,456.78');
  assert.equal(formatAmount(12345678,'sandbox'),'1,23,456.78 test units');
  for (const value of ['9.001','1e3','-5','12,000']) assert.throws(()=>toMinorUnits(value));
});

test('gateway reads must agree with immutable reference, kind, amount, currency and provider ID', () => {
  const row = {id:actor,kind:'deposit',amount:100000,currency:'USD',providerId:'sandbox-id'};
  const result = {id:row.providerId,reference:row.id,environment:'sandbox',kind:row.kind,amount:row.amount,currency:row.currency,status:'succeeded'};
  assert.equal(parseRemote(result,row,null).status,'succeeded');
  for (const alteration of [{reference:'other'},{environment:'live'},{amount:1},{kind:'refund'},{currency:'INR'},{id:'duplicate-id'},{status:'confirmed-by-user'}]) {
    assert.throws(()=>parseRemote({...result,...alteration},row,null),/inconsistent/);
  }
});

test('live payments remain forbidden and production rejects sandbox writes and balances', async () => {
  const options = {roles:['volta-admin'],sandbox:true};
  const live = await call('/api/payments/deposit',{...options,body:{mode:'live', amount:100000}});
  assert.equal(live.statusCode,403);
  assert.match(live.body,/Live money is locked/);
  for (const path of ['/api/wallet/sandbox-grant','/api/payments/deposit','/api/payments/withdrawal','/api/payments/webhook',
    '/api/rounds/commit','/api/rounds/settle',`/api/admin/payments/${actor}/refund`]) {
    assert.equal((await call(path,{...options,body:{mode:'sandbox'}})).statusCode,403);
  }
  assert.equal((await call('/api/wallet',{...options,query:'mode=sandbox'})).statusCode,403);
  assert.deepEqual(JSON.parse((await call('/api/status',options)).body),{liveEnabled:false,sandboxEnabled:false,sandboxPayments:false,permittedMarkets:[],currency:'INR'});
});
