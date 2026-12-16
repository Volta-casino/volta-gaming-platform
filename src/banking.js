import { date, escapeHtml as escape, icon } from './shared.js';

export const bankData = (button) => ({id:button.dataset.bankId, revision:Number(button.dataset.bankRevision)});
const requestStatus = (account) => account.requestedAt ? 'Requested · not sent' : 'Unverified';

export function bankRecords(accounts, actionAttribute, {admin = false, readOnly = false, canEdit = true} = {}) {
  if (!accounts.length) return '<div class="empty">No accounts saved.</div>';
  return `<div class="record-list bank-records">${accounts.map(account => {
    const attributes = `data-bank-id="${escape(account.id)}" data-bank-revision="${account.revision}"`;
    const action = (name, label) => `<button type="button" class="button secondary small" ${actionAttribute}="bank:${name}" ${attributes}>${label}</button>`;
    return `<div class="record bank-record"><div><strong>${escape(account.label)} <span class="bank-mask">${escape(account.mask)}</span></strong>
      <small>${escape(requestStatus(account))}${account.requestedAt?` · ${date(account.requestedAt)}`:''}${readOnly?` · Player ${escape(account.ownerId)}`:''}</small></div>
      <div class="ops-actions">${account.primary?'<span class="state-tag">Primary</span>':''}${readOnly?'':`${canEdit?action('edit','Edit'):''}${action('remove','Remove')}${account.requestedAt?'':action('verify','Request verification')}${admin&&!account.primary?action('primary','Set primary'):''}`}</div></div>`;
  }).join('')}</div>`;
}

export function bankForm({method = 'bank', account = null, remove = false}, actionAttribute, admin) {
  if (remove) return `<form class="form-stack bank-form" data-bank-form="remove" method="post"><h3>Remove ${escape(account.label)}?</h3><p class="dialog-intro">This deletes the saved bank details. An audit entry without bank details remains.</p><div class="wallet-actions"><button class="button primary" type="submit">Confirm removal</button><button type="button" class="button secondary" ${actionAttribute}="bank:cancel">Cancel</button></div></form>`;
  return `<form class="form-stack bank-form" data-bank-form="save" method="post" autocomplete="off">
    <h3>${account?'Replace account details':method==='upi'?'Add UPI ID':'Add bank account'}</h3>
    ${account?'<p class="dialog-intro">Re-enter the complete details. Any previous verification request no longer applies to the new details.</p>':''}
    <input type="hidden" name="method" value="${method==='upi'?'upi':'bank'}">
    ${method==='upi'?'<label>UPI ID<input name="upi" maxlength="193" autocapitalize="none" spellcheck="false" required></label>':`
      <div class="field-grid"><label>Bank name<input name="bankName" maxlength="80" required></label><label>Account holder<input name="accountHolder" maxlength="120" required></label></div>
      <div class="field-grid"><label>Account number<input name="accountNumber" inputmode="numeric" pattern="[0-9]{8,18}" maxlength="18" required></label><label>IFSC<input name="ifsc" minlength="11" maxlength="11" autocapitalize="characters" spellcheck="false" required></label></div>
      <label>Home branch (optional)<input name="branch" maxlength="120"></label>${admin?'<label>Linked UPI ID (optional)<input name="upi" maxlength="193" autocapitalize="none" spellcheck="false"></label>':''}`}
    <p class="dialog-intro">Never enter a PIN, OTP, card credential, or banking password.</p>
    <div class="wallet-actions"><button class="button primary" type="submit">${account?'Update details':'Save details'} ${icon('ArrowRight')}</button><button type="button" class="button secondary" ${actionAttribute}="bank:cancel">Cancel</button></div></form>`;
}

export const bankingUnavailable = '<p class="notice info">Encrypted storage hasn’t been configured on this deployment. New or updated details can’t be saved.</p>';
export const bankPreview = '<p class="notice info">Test environment. Use fictional bank details only. These records are separate from production.</p>';
export const bankVerificationNote = '<p class="dialog-intro">Verification requests are recorded here but not sent to a provider. Unverified accounts can’t receive payouts or settlements.</p>';
