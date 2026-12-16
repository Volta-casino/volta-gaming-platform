import { createCipheriv, randomBytes } from 'node:crypto';
import { fail } from './engine.ts';

type Input = Record<string, unknown>;
const upiPattern = /^[a-z0-9][a-z0-9._-]{1,127}@[a-z][a-z0-9]{1,63}$/i;
const bankNamePattern = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,&'()-]{1,79}$/u;

function field(input: Input, name: string, maximum: number) {
  const value = input[name];
  if (typeof value !== 'string' || value.length > maximum || /\p{C}/u.test(value)) return '';
  return value.trim();
}

export function validateBankDetails(input: Input, settlement: boolean) {
  const method = input.method;
  if (method === 'upi' && !settlement) {
    const upi = field(input, 'upi', 193);
    if (!upiPattern.test(upi)) return fail(400, 'Enter a valid UPI ID.');
    return {method, label:'UPI ID', mask:`••••@${upi.split('@')[1].toLowerCase()}`, details:{upi}};
  }
  if (method !== 'bank') return fail(400, 'Choose an accepted account type.');
  const bankName = field(input, 'bankName', 80);
  const accountHolder = field(input, 'accountHolder', 120);
  const accountNumber = field(input, 'accountNumber', 18);
  const ifsc = field(input, 'ifsc', 11).toUpperCase();
  const branch = field(input, 'branch', 120);
  const upi = field(input, 'upi', 193);
  if (!bankNamePattern.test(bankName) || !/\p{L}/u.test(accountHolder) || !/^\d{8,18}$/.test(accountNumber) || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
    return fail(400, 'Enter the bank name, account holder, an 8–18 digit account number and a valid IFSC.');
  }
  if ((input.branch && !branch) || (input.upi && !upiPattern.test(upi))) return fail(400, 'Enter a valid branch or optional UPI ID.');
  return {method, label:bankName, mask:`•••• ${accountNumber.slice(-4)}`, details:{bankName, accountHolder, accountNumber, ifsc, branch, upi}};
}

export function encryptionKey(value = process.env.VOLTA_BANK_ENCRYPTION_KEY) {
  return value && /^[a-f0-9]{64}$/i.test(value) ? Buffer.from(value, 'hex') : null;
}

export function bankAAD(id: string, owner: string | null, method: string, revision: number, mode: string) {
  return `volta-bank:v1:${mode}:${id}:${owner ?? 'settlement'}:${method}:${revision}`;
}

export function sealBankDetails(details: object, key: Buffer, aad: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(JSON.stringify(details), 'utf8'), cipher.final()]);
  return ['v1', nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}
