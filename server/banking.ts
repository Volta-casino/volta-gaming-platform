export function settlementBankStatus(production: boolean) {
  const disabled = {providerApproval: 'not_recorded', settlementEnabled: false};
  if (!production) return {...disabled, verification: 'production_only'};

  const secret = process.env.VOLTA_SETTLEMENT_BANK_ACCOUNT;
  if (!secret) return {...disabled, verification: 'not_configured'};

  let account: Record<string, unknown>;
  try { account = JSON.parse(secret); }
  catch { return {...disabled, verification: 'configuration_invalid'}; }

  if (!account || typeof account !== 'object' || Array.isArray(account) || Object.keys(account).length !== 4) {
    return {...disabled, verification: 'configuration_invalid'};
  }
  const {bankName, accountNumber, ifsc, accountHolder} = account;
  if (typeof bankName !== 'string' || !/^[\p{L}][\p{L} .,&'()-]{1,79}$/u.test(bankName) ||
      typeof accountNumber !== 'string' || !/^\d{8,18}$/.test(accountNumber) ||
      typeof ifsc !== 'string' || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc) ||
      typeof accountHolder !== 'string' || !accountHolder.trim() || accountHolder.length > 160 || /\p{C}/u.test(accountHolder)) {
    return {...disabled, verification: 'configuration_invalid'};
  }

  return {...disabled, verification: 'unverified', bankName, maskedAccount: `•••• ${accountNumber.slice(-4)}`};
}
