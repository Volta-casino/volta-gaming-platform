import { date, escapeHtml as escape, human, money } from './shared.js';

const records = (rows, empty) => rows.length ? `<div class="record-list">${rows.join('')}</div>` : `<div class="empty">${empty}</div>`;
const state = (value) => `<span class="state-tag">${escape(human(value))}</span>`;
const row = (name, detail, aside='') => `<div class="record"><div><strong>${escape(name)}</strong><small>${escape(detail)}</small></div><div>${aside}</div></div>`;
const submit = (label) => `<button class="button secondary small">${label}</button>`;
const reference = (label,name='reference') => `<label>${label}<input name="${name}" maxlength="96" required></label>`;
const points = (maximum) => `<label>Points<input name="points" type="number" min="1" max="${maximum}" step="1" required></label>`;

export function payScreen(data, mode, query) {
  if (!data) return '<h2>VOLTA Pay</h2><div class="empty">Loading financial records…</div>';
  return `<div class="eyebrow">FINANCIAL OPERATIONS</div><h2>VOLTA Pay</h2>
    <p class="dialog-intro">Live INR processing is disabled. Sandbox records are never counted as INR funds.</p>
    <div class="ops-kpis"><div><span>Ledger agreement</span><strong>${data.report.balanced?'Balanced':'Review needed'}</strong><small>${data.report.entries} postings</small></div>
      <div><span>Sandbox provider</span><strong>${data.provider.testConfigured?'Configured':'Unavailable'}</strong><small>External settlement not verified here</small></div></div>
    <h3>Search payment records</h3><form class="form-stack" data-pay-search><label>Order or user UUID<input name="id" value="${escape(query)}" maxlength="36" required></label>${submit('Search selected records')}</form>
    ${query?records(data.matches.map(item=>row(`${human(item.kind)} · ${money(item.amount,mode)}`,`${item.id} · ${item.userId} · ${date(item.createdAt)}`,state(item.status))),'No matches in this ledger.'):''}
    <h3>Registered INR accounts</h3>${records(data.accounts.map(account=>row(account.userId,`INR · Registered ${date(account.openedAt)}`,state(account.restricted?'restricted':'locked'))),'No INR accounts registered.')}
    <h3>Recent financial control events</h3>${records(data.security.map(event=>row(human(event.action),`${event.target} · ${event.actor??'Provider'} · ${date(event.createdAt)}`)),'No matching audit events visible for this role and ledger.')}`;
}

export function rewardScreen(data, actorId) {
  if (!data) return '<h2>Promotional rewards</h2><div class="empty">Loading reward operations…</div>';
  const itemOptions = data.catalogue.map(item=>`<option value="${escape(item.id)}">${escape(item.title)}</option>`).join('');
  const form = (action, body, label) => `<form class="form-stack" data-reward-admin="${action}">${body}${submit(label)}</form>`;
  const review = (id,action,label) => `<form class="form-stack" data-reward-admin="review" data-id="${escape(id)}"><input type="hidden" name="action" value="${action}">${action==='record_delivery'?reference('Verified supplier delivery reference','deliveryReference'):''}${submit(label)}</form>`;
  return `<div class="eyebrow">PROMOTIONAL PROGRAM</div><h2>Promotional rewards</h2>
    <p class="dialog-intro">Record inventory only from approved suppliers. Enter non-secret references, never redeem codes. Delivery is recorded only after independently confirming it with the supplier.</p>
    <div class="pay-admin-forms">
      <details><summary>Grant achievement points</summary>${form('achievement',`<label>Player UUID<input name="userId" maxlength="36" required></label>${reference('Achievement reference')}${points(10000)}`,'Record points')}</details>
      <details><summary>Add catalogue item</summary>${form('catalogue',`<label>Gift card name<input name="title" maxlength="100" required></label><label>Approved supplier<input name="supplier" maxlength="100" required></label>${points(1000000)}`,'Create unlisted item')}</details>
      ${itemOptions?`<details><summary>Register gift-card inventory</summary>${form('inventory',`<label>Catalogue item<select name="itemId">${itemOptions}</select></label>${reference('Supplier inventory reference')}<label>Expires at (local time)<input name="expiresAt" type="datetime-local" required></label>`,'Register supplier unit')}</details>`:''}
    </div>
    <h3>Catalogue</h3>${records(data.catalogue.map(item=>row(item.title,`${item.supplier} · ${item.cost} points · ${item.enabled?'Listed':'Unlisted'}`,
      form('availability',`<input type="hidden" name="itemId" value="${escape(item.id)}"><input type="hidden" name="enabled" value="${!item.enabled}">`,item.enabled?'Unlist':'List item'))),'No catalogue items.')}
    <h3>Redemption review</h3>${records(data.requests.map(request=>row(request.title,`${request.userId} · ${request.cost} points · ${request.id} · ${date(request.expiresAt)}`,
      `${state(request.status)}${request.deliveryReference?`<small>${escape(request.deliveryReference)}</small>`:''}${request.userId===actorId?'':request.status==='requested'?new Date(request.expiresAt)<=new Date()?
        review(request.id,'expire','Expire and release points'):`${review(request.id,'approve','Approve and reserve unit')}${review(request.id,'reject','Reject request')}`:
        request.status==='approved'?review(request.id,'record_delivery','Record confirmed delivery'):''}`)),'No redemption requests.')}
    <h3>Supplier inventory</h3>${records(data.inventory.map(unit=>row(unit.reference,`${data.catalogue.find(item=>item.id===unit.itemId)?.title??unit.itemId} · Expires ${date(unit.expiresAt)}${unit.assignedTo?` · Request ${unit.assignedTo}`:''}`,
      state(unit.assignedTo?'assigned':new Date(unit.expiresAt)<=new Date()?'expired':'unassigned'))),'No supplier units registered.')}`;
}
