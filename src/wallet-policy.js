export const walletCurrency = 'USD';
export const centsPerUnit = 100;
const maximum = 1_000 * centsPerUnit;

export const paymentLimits = {
  deposit: {min: 1_000 * centsPerUnit, max: maximum},
  withdrawal: {min: centsPerUnit, max: maximum},
};
