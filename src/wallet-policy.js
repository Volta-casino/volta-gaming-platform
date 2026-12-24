export const walletCurrency = 'INR';
export const sandboxGatewayCurrency = 'USD';
export const centsPerUnit = 100;
const rupees = new Intl.NumberFormat('en-IN', {style:'currency', currency:walletCurrency});
const testUnits = new Intl.NumberFormat('en-IN', {minimumFractionDigits:2, maximumFractionDigits:2});
export const formatAmount = (minor, mode) => mode === 'sandbox' ? `${testUnits.format(Number(minor) / centsPerUnit)} test units` : rupees.format(Number(minor) / centsPerUnit);

export function toMinorUnits(value) {
  const match = /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) throw new Error('Enter a valid amount with up to two decimals.');
  return Number(match[1]) * centsPerUnit + Number((match[2] ?? '').padEnd(2, '0'));
}
const maximum = 1_000 * centsPerUnit;

export const paymentLimits = {
  deposit: {min: 1_000 * centsPerUnit, max: maximum},
  withdrawal: {min: centsPerUnit, max: maximum},
};

export const upiPurpose = 'non_gaming_purchase';
export const upiChannels = ['qrcode', 'intent'];
export const upiMaximum = 100_000 * centsPerUnit;
export const upiLimits = {
  sandbox: {min: 1 * centsPerUnit, max: upiMaximum},
  live: {min: 500 * centsPerUnit, max: upiMaximum},
};
export const formatInr = (minor) => rupees.format(Number(minor) / centsPerUnit);

export function checkUpiAmount(mode, amountPaise) {
  if (mode !== 'sandbox' && mode !== 'live') return 'Choose a valid payment mode.';
  if (!Number.isInteger(amountPaise) || amountPaise < upiLimits[mode].min) {
    return mode === 'sandbox' ? 'The minimum UPI test payment is ₹1.00.' : 'The minimum UPI top-up is ₹500.00.';
  }
  if (amountPaise > upiLimits[mode].max) return 'The maximum UPI payment is ₹1,00,000.00.';
  return null;
}
