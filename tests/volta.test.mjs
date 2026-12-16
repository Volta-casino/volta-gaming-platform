import { createHmac, randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogue } from '../src/catalogue.js';
import { amountCents, commitment, generateSeed, payoutPosting, requireSandbox, resolveRound, walletMode } from '../server/engine.ts';
import { can, independentReviewer, verifySignature } from '../server/security.ts';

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
