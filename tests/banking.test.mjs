import assert from 'node:assert/strict';
import { test } from 'node:test';
import serverless from 'serverless-http';
import { app } from '../server/api.ts';

const handler = serverless(app);
const fixture = {bankName:'Example Bank', accountNumber:'9012345678', ifsc:'TEST0001234', accountHolder:'Sandbox Account'};

function call(path, {roles, production = true, body} = {}) {
  return handler({version:'2.0', rawPath:path, rawQueryString:'',
    requestContext:{http:{method:body?'POST':'GET', sourceIp:'127.0.0.1'}},
    headers:body?{'content-type':'application/json'}:{}, body:body?JSON.stringify(body):undefined,
    voltaActor:roles ? {id:'04cad80d-ca3b-487a-b5fb-4efdff915269', email:'admin@example.test', roles} : null,
    voltaProduction:production}, {});
}

test('banking status requires an administrator and never exposes complete details or enables settlement', async context => {
  const key = 'VOLTA_SETTLEMENT_BANK_ACCOUNT';
  const before = process.env[key];
  context.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  process.env[key] = JSON.stringify(fixture);

  assert.equal((await call('/api/admin/banking')).statusCode, 401);
  for (const roles of [[], ['volta-finance'], ['volta-auditor'], ['volta-finance','volta-auditor']]) {
    const denied = await call('/api/admin/banking', {roles});
    assert.equal(denied.statusCode, 403);
    assert.ok(!denied.body.includes(fixture.accountNumber.slice(-4)));
  }

  const admin = {roles:['volta-admin']};
  const result = await call('/api/admin/banking', admin);
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(result.body), {providerApproval:'not_recorded', settlementEnabled:false,
    verification:'unverified', bankName:fixture.bankName, maskedAccount:'•••• 5678'});
  for (const field of ['accountNumber','ifsc','accountHolder']) assert.ok(!result.body.includes(fixture[field]));

  const preview = await call('/api/admin/banking', {...admin, production:false});
  assert.deepEqual(JSON.parse(preview.body), {providerApproval:'not_recorded', settlementEnabled:false, verification:'production_only'});
  const publicStatus = JSON.parse((await call('/api/status')).body);
  assert.equal(publicStatus.liveEnabled, false);
  assert.ok(!JSON.stringify(publicStatus).includes(fixture.bankName));

  for (const invalid of ['not JSON', JSON.stringify({...fixture, accountHolder:' '}), JSON.stringify({...fixture, verification:'verified'})]) {
    process.env[key] = invalid;
    assert.deepEqual(JSON.parse((await call('/api/admin/banking', admin)).body), {
      providerApproval:'not_recorded', settlementEnabled:false, verification:'configuration_invalid'});
  }
  delete process.env[key];
  assert.equal(JSON.parse((await call('/api/admin/banking', admin)).body).verification, 'not_configured');
});

test('a live deposit remains forbidden before any gateway or database action', async () => {
  const result = await call('/api/payments/deposit', {roles:['volta-admin'], body:{mode:'live', amount:100000}});
  assert.equal(result.statusCode, 403);
  assert.match(result.body, /Live money is locked/);
});
