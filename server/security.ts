import { createHmac, timingSafeEqual } from 'node:crypto';

export type Principal = { id: string; email: string; roles: string[] };

export const can = (principal: Principal, ...roles: string[]) => principal.roles.includes('volta-admin') || roles.some(role => principal.roles.includes(role));
export const independentReviewer = (actor: string, owner: string, requester: string | null) => actor !== owner && actor !== requester;

export function verifySignature(raw: Buffer, timestamp: unknown, signature: unknown, secret: string, now = Date.now()) {
  if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > 300000 ||
      typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
