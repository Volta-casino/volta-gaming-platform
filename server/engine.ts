import { createHash, createHmac, randomBytes } from 'node:crypto';
import { catalogue } from '../src/catalogue.js';

export class DomainError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export const fail = (status: number, reason: string): never => { throw new DomainError(status, reason); };
export type Mode = 'sandbox' | 'live';
export function walletMode(value: unknown): Mode {
  if (value !== 'sandbox' && value !== 'live') return fail(400, 'Choose a valid wallet.');
  return value;
}
export function requireSandbox(mode: Mode) {
  if (mode !== 'sandbox') fail(403, 'Live money is locked. No operating jurisdiction or payment provider is approved.');
}
export function amountCents(value: unknown, max = 100000, min = 100) {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) return fail(400, 'Amount is outside the allowed range.');
  return Number(value);
}
export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) return fail(400, 'Invalid request or transaction ID.');
  return value.toLowerCase();
}
export const commitment = (seed: string) => createHash('sha256').update(seed, 'utf8').digest('hex');
export const generateSeed = () => randomBytes(32).toString('hex');

export function payoutPosting(kind: 'deposit' | 'withdrawal' | 'refund', state: 'pending' | 'succeeded' | 'failed', amount: number) {
  if (state === 'pending') return null;
  if (kind === 'deposit') return state === 'succeeded' ? {available: amount, pending: 0, suffix: 'settled', kind: 'deposit_settled'} : null;
  if (state === 'succeeded') return {available: 0, pending: -amount, suffix: 'settled', kind: `${kind}_settled`};
  return {available: amount, pending: -amount, suffix: 'release', kind: `${kind}_released`};
}

export function resolveRound(gameId: string, selection: string, stake: number, serverSeed: string, clientSeed: string, roundId: string) {
  const game = catalogue.find((item) => item.id === gameId);
  if (!game || !game.choices.some(([choice]) => choice === selection)) fail(400, 'Invalid selection for this game.');
  if (!/^[a-zA-Z0-9._-]{8,80}$/.test(clientSeed)) fail(400, 'Client seed must be 8–80 letters, numbers, dots, hyphens or underscores.');
  let counter = 0;
  const draw = (range: number) => {
    const limit = 2 ** 32 - (2 ** 32 % range);
    while (true) {
      const value = createHmac('sha256', Buffer.from(serverSeed, 'hex')).update(`volta:v1:${roundId}:${gameId}:${clientSeed}:${counter++}`).digest().readUInt32BE();
      if (value < limit) return value % range;
    }
  };
  let multiplier = 0;
  let result: Record<string, unknown> = {};
  switch (gameId) {
    case 'aviator': {
      const crash = Math.max(100, Math.min(10000, Math.floor(97000000 / (draw(1000000) + 1))));
      multiplier = crash >= Number(selection) ? Number(selection) : 0;
      result = { crash: `${(crash / 100).toFixed(2)}×` };
      break;
    }
    case 'mines': {
      const tiles = Array.from({length: 9}, (_, index) => index);
      const mines = Array.from({length: 3}, () => tiles.splice(draw(tiles.length), 1)[0]);
      multiplier = mines.includes(Number(selection)) ? 0 : 145;
      result = { mines: mines.map(tile => tile + 1), chosen: Number(selection) + 1 };
      break;
    }
    case 'plinko': {
      const path = Array.from({length: 8}, () => draw(2));
      const slot = path.reduce((sum, step) => sum + step, 0);
      multiplier = [1200, 300, 125, 70, 40, 70, 125, 300, 1200][slot];
      result = { slot: slot + 1, path: path.map(step => step ? 'R' : 'L').join('') };
      break;
    }
    case 'chicken-road': {
      const target = Number(selection);
      let cleared = 0;
      while (cleared < target && draw(100) < 81) cleared++;
      multiplier = cleared === target ? [0, 120, 148, 182, 224, 277][target] : 0;
      result = { cleared, target };
      break;
    }
    case 'fortune-gems': {
      const gems = Array.from({length: 3}, () => ['Ruby', 'Topaz', 'Jade', 'Amethyst', 'Sapphire'][draw(5)]);
      const distinct = new Set(gems).size;
      multiplier = distinct === 1 ? 1200 : distinct === 2 ? 100 : 0;
      result = { gems };
      break;
    }
    case 'vortex': {
      const sector = draw(6) + 1;
      multiplier = sector === Number(selection) ? 580 : 0;
      result = { sector };
      break;
    }
    case 'wingo': {
      const digit = draw(10);
      const color = digit % 2 === 0 ? 'red' : 'green';
      multiplier = color === selection ? 194 : 0;
      result = { digit, color };
      break;
    }
    case 'k3': {
      const dice = Array.from({length: 3}, () => draw(6) + 1);
      const total = dice.reduce((sum, value) => sum + value, 0);
      multiplier = selection === (total < 11 ? 'low' : 'high') ? 194 : 0;
      result = { dice, total };
      break;
    }
    case '5d': {
      const digits = Array.from({length: 5}, () => draw(10));
      multiplier = digits[0] === Number(selection) ? 970 : 0;
      result = { digits };
      break;
    }
    case 'coin-flip': {
      const side = draw(2) === 0 ? 'heads' : 'tails';
      multiplier = selection === side ? 194 : 0;
      result = { side };
      break;
    }
  }
  return { result, multiplier, payout: Math.floor(stake * multiplier / 100) };
}
