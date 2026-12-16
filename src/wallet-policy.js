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
