import { getUser, login, logout } from '@netlify/identity';
import { authErrorText, processAuthCallback } from './auth.js';
import { api, brand, cents, date, errorText, escapeHtml as escape, human, icon, money as formatAmount, notice } from './shared.js';
import { bankData, bankForm, bankPreview, bankRecords, bankVerificationNote, bankingUnavailable } from './banking.js';
import { formatInr } from './wallet-policy.js';

const root = document.querySelector('#admin-app');
const tabs = [['overview','Overview'],['finance','Financial Management'],['payments','Transactions & refunds'],['banking','My Bank Accounts'],['user-banking','User Bank Accounts'],['players','Players'],['rounds','Betting'],['payouts','Payouts'],['games','Game configuration'],['risk','Fraud alerts'],['audit','Audit logs']];
let data;
let status;
let banking;
let finance;
let financeDay;
let bankEditor;
let tab='overview';
let mode='live';
let generation=0;
const has = (...roles) => data?.roles?.includes('volta-admin') || roles.some(role=>data?.roles?.includes(role));
const shell = (contents, controls = '') => `<header class="ops-header"><a href="/" class="brand" aria-label="VOLTA lobby">${brand}</a><span class="ops-label">OPERATIONS</span><div>${controls}</div></header><main class="ops-main">${contents}</main>`;
const heading = (name, description) => `<div class="eyebrow">VOLTA OPERATIONS</div><h1>${name}</h1><p class="dialog-intro">${description}</p>`;
const alert = '<p class="notice" id="ops-notice" role="status" hidden></p>';
const none = (text) => `<div class="empty">${text}</div>`;
const record = (head, sub, tail='') => `<div class="record"><div><strong>${head}</strong><small>${sub}</small></div><div>${tail}</div></div>`;
const records = (items, empty) => items.length?`<div class="record-list">${items.join('')}</div>`:none(empty);
const button = (action, text, attrs='')=>`<button class="button secondary small" data-act="${action}" ${attrs}>${text}</button>`;
const badge = (text) => `<span class="state-tag">${escape(text)}</span>`;
const money = (value) => formatAmount(value, mode);

function allowedTabs() {
  const flags = {
    overview:true, finance:has('volta-finance','volta-auditor','volta-admin'), payments:has('volta-finance','volta-auditor'), banking:has('volta-admin'), 'user-banking':has('volta-admin'), players:has('volta-risk','volta-auditor'),
    rounds:has('volta-games','volta-finance','volta-risk','volta-auditor'), payouts:has('volta-finance','volta-auditor'),
    games:has('volta-games','volta-auditor'), risk:has('volta-risk','volta-auditor'), audit:has('volta-auditor'),
  };
  return tabs.filter(([key])=>flags[key]);
}

function bankingScreen() {
  const playerView = tab === 'user-banking';
  return `<div class="bank-heading"><div><div class="eyebrow">FINANCIAL MANAGEMENT</div><h2>${playerView?'User Bank Accounts':'My Bank Accounts'}</h2></div>
    ${!playerView&&banking?.encryptionReady&&!bankEditor?button('bank:add','Add bank account'):''}</div>
    <p class="dialog-intro">${playerView?'Read-only review of the latest 75 masked player payout destinations.':'Manage administrator settlement accounts. Choosing a primary account does not verify its ownership or enable settlement.'}</p>
    ${banking?.mode==='sandbox'?bankPreview:''}${!banking?none('Banking could not be loaded. Refresh to try again.'):''}
    ${banking&&!banking.encryptionReady&&!playerView?bankingUnavailable:''}
    ${bankEditor&&!playerView?bankForm(bankEditor,'data-act',true):''}
    ${banking?bankRecords(playerView?banking.playerAccounts:banking.accounts,'data-act',{admin:true,readOnly:playerView,canEdit:banking.encryptionReady}):''}
    ${bankVerificationNote}<p class="notice info">Bank verification, INR payments, UPI processing, and settlements are disabled.</p>`;
}

function financeScreen() {
  if (!finance) return `${heading('Financial Management','Non-gaming UPI payments in INR.')}${none('Financial data could not be loaded for this account. Refresh to try again.')}`;
  const provider = finance.provider;
  const settings = finance.settings;
  const admin = has('volta-admin');
  const financeRole = has('volta-finance');
  const report = financeDay?.mode===mode ? financeDay.report : finance.reconciliation.today;
  const stamp = (value) => value ? date(value) : '—';
  const short = (value) => String(value ?? '').slice(0, 8);
  const refundActions = (row) => {
    if (!financeRole) return '';
    if (row.status==='requested') return button(`finance:refundapprove:${row.id}`,'Approve')+button(`finance:refundreject:${row.id}`,'Reject');
    if (['approved','processing','failed'].includes(row.status)) return button(`finance:refundprocess:${row.id}`,'Process refund');
    return '';
  };
  const providerBox = `<div class="finance-box">
    <h3>Payment provider</h3>
    <p class="finance-meta">${escape(provider.provider)} · ${provider.environment==='live'?badge('Live'):badge('Sandbox')} · ${provider.configured?badge('Credentials configured'):badge('Credentials missing')} · ${provider.webhookConfigured?badge('Webhook secret set'):badge('Webhook secret missing')}</p>
    <p class="finance-meta">${provider.liveAllowed?badge('Live mode approved on server'):badge('Live mode locked')} · UPI purpose: ${escape(provider.purpose)} · minimum ${formatInr(provider.minAmounts.sandbox)} sandbox / ${formatInr(provider.minAmounts.live)} live, maximum ₹1,00,000.00.</p>
    <p class="finance-meta">Processing: ${settings.processingEnabled?badge('Enabled'):badge('Disabled')} · Live processing: ${settings.liveProcessingEnabled?badge('Enabled'):badge('Disabled')}</p>
    ${admin?`<div class="upi-row-actions">${button(`finance:processing:${settings.processingEnabled?'off':'on'}`,settings.processingEnabled?'Disable processing':'Enable processing')}${provider.liveAllowed?button(`finance:live:${settings.liveProcessingEnabled?'off':'on'}`,settings.liveProcessingEnabled?'Disable live processing':'Enable live processing'):''}</div>`:''}
    <p class="finance-note">Provider secrets, signing keys and bank credentials stay on the server and are never shown here. Live processing requires server configuration plus the environment approval flag.</p>
  </div>`;
  const reportBox = `<div class="finance-box">
    <h3>Daily reconciliation · ${escape(report.date)}</h3>
    <p class="finance-meta">Paid orders: ${report.ordersPaid} (${formatInr(report.paidPaise)}) · Settled refunds: ${report.refundsSucceeded} (${formatInr(report.refundedPaise)}) · Net: ${formatInr(report.netPaise)}</p>
    <p class="finance-meta">Ledger postings: ${report.ledgerPostings} · Customer available balance: ${formatInr(report.ledgerAvailablePaise)} · Clearing: ${formatInr(report.ledgerClearingPaise)} · Receipts: ${report.receipts} · Refund entries: ${report.refundEntries}</p>
    <p class="finance-meta">${report.balanced?badge('Ledger balanced'):badge('Ledger issue')}${report.issues?.length?` ${report.issues.map(issue=>`<span class="notice error">${escape(issue)}</span>`).join(' ')}`:''}</p>
    <form id="finance-day-form" data-mode="${escape(mode)}" class="finance-day-form"><label>Report date <input type="date" name="date" value="${escape(report.date)}" required></label><button type="submit" class="button secondary small">View day</button>${financeRole||has('volta-auditor')||admin?button('finance:reconcile:now','Reconcile pending'):''}</form>
    ${records(finance.reconciliation.last7.map(day=>record(`${escape(day.date)} · net ${formatInr(day.netPaise)}`,`Paid ${day.ordersPaid} orders (${formatInr(day.paidPaise)}) · ${day.refundsSucceeded} refunds (${formatInr(day.refundedPaise)}) · ${day.ledgerPostings} ledger postings`)),'No reconciliation history yet.')}
  </div>`;
  const orderRows = records(finance.orders.slice(0,40).map(row=>record(
    `${formatInr(row.amount)} · ${escape(human(row.status))}`,
    `Order ${escape(row.id)} · user ${escape(short(row.userId))} · ${escape(row.channel)} · provider ${escape(row.providerOrderId ?? '—')} · ${stamp(row.createdAt)}`,
    `${row.providerPaymentId?`<small>Payment ${escape(row.providerPaymentId)}</small>`:''}${badge(human(row.status))}`
  )),'No UPI payment orders in this mode yet.');
  const refundRows = records(finance.refunds.slice(0,40).map(row=>record(
    `${formatInr(row.amount)} · ${escape(human(row.status))}`,
    `Refund ${escape(row.id)} · order ${escape(row.orderId)} · ${escape(row.reason)} · ${stamp(row.createdAt)}`,
    `${badge(human(row.status))}${refundActions(row)}`
  )),'No refund requests in this mode yet.');
  const payoutRows = records(finance.payouts.slice(0,40).map(row=>record(
    `${formatInr(row.amount)} · ${escape(human(row.status))}`,
    `Payout ${escape(row.id)} · refund ${escape(row.refundId)} · provider refund ${escape(row.providerRefundId ?? row.merchantRefundId)} · ${stamp(row.createdAt)}`,
    `${badge(human(row.status))}`
  )),'No refund payouts in this mode yet.');
  const failedRows = records(finance.failedOrders.slice(0,30).map(row=>record(
    `${formatInr(row.amount)} · ${escape(human(row.status))}`,
    `Order ${escape(row.id)} · ${escape(row.providerOrderId ?? '—')} · ${escape(row.failureReason ?? 'No provider reason recorded.')} · ${stamp(row.createdAt)}`,
    badge(human(row.status))
  )),'No failed or expired UPI payments in this mode.');
  const webhookRows = records(finance.webhookEvents.slice(0,40).map(row=>record(
    `${escape(row.outcome)} · ${escape(row.eventType)}`,
    `${escape(row.id)} · order ${escape(row.providerOrderId ?? '—')} · payment ${escape(row.providerPaymentId ?? '—')} · signature ${row.signatureVerified?'verified':'unverified'} · ${stamp(row.receivedAt)}`,
    `${badge(row.outcome)}<small>${escape(JSON.stringify(row.summary).slice(0,160))}</small>`
  )),'No webhook events recorded in this mode yet.');
  const auditRows = records(finance.audit.slice(0,50).map(row=>record(
    escape(row.action),
    `${stamp(row.createdAt)} · actor ${escape(short(row.actor))} · target ${escape(row.target)}`,
    `<small>${escape(JSON.stringify(row.detail).slice(0,160))}</small>`
  )),'No payment audit entries in this mode yet.');
  return `${heading('Financial Management','Non-gaming UPI payments, refunds, reconciliation and audit history in INR. Customer payment balances are separate from VOLTA gameplay and can never fund stakes or winnings.')}
    ${mode==='sandbox'?'<p class="notice info">Sandbox mode: test payments only. The ₹1 test minimum applies only to sandbox; live mode requires a ₹500 minimum.</p>':''}
    <div class="finance-grid">${providerBox}${reportBox}</div>
    <section class="finance-section"><h3>Payment transaction history</h3>${orderRows}</section>
    <section class="finance-section"><h3>Refund management</h3>${refundRows}</section>
    <section class="finance-section"><h3>Refund payout status</h3>${payoutRows}</section>
    <section class="finance-section"><h3>Failed transaction monitoring</h3>${failedRows}</section>
    <section class="finance-section"><h3>Webhook event logs</h3>${webhookRows}</section>
    <section class="finance-section"><h3>Audit history</h3>${auditRows}</section>`;
}

function screen() {
  switch(tab) {
    case 'finance': return financeScreen();
    case 'banking': return bankingScreen();
    case 'user-banking': return bankingScreen();
    case 'payments': return `<h2>Payment requests</h2><p class="dialog-intro">Latest 75 requests. Approval does not send money; dispatch and verified settlement are separate actions.</p>${records(data.payments.map(row=>{
      const mutable = mode==='sandbox'&&status?.sandboxEnabled&&has('volta-finance')&&row.userId!==data.account;
      const action = (key,label)=>button(`payment:${row.id}:${key}`,label);
      const actions = !mutable ? '' : [
        row.status==='requested'&&row.kind!=='deposit'&&row.requestedBy!==data.account ? (status?.sandboxPayments?action('approve','Approve'):'')+action('reject','Reject') : '',
        status?.sandboxPayments&&(row.status==='approved'||(row.status==='requested'&&row.kind==='deposit'))?action('dispatch','Dispatch'):'',
        status?.sandboxPayments&&(['pending','succeeded','failed','approved'].includes(row.status)||row.kind==='deposit')?action('reconcile','Reconcile'):'',
        status?.sandboxPayments&&row.status==='succeeded'&&row.kind==='deposit'?action('refund','Request refund'):'',
      ].join('');
      return record(`${escape(human(row.kind))} · ${money(row.amount)}`,`${escape(row.id)} · ${date(row.createdAt)}${row.providerId?` · Provider ${escape(row.providerId)}`:''}`,`${badge(row.status)}${actions?`<div class="ops-actions">${actions}</div>`:''}`);
    }),'No payment requests in this mode.')}`;
    case 'players': return `<h2>Player management</h2><p class="dialog-intro">Restrict or restore app access for player profiles. Staff roles are managed in Identity.</p>${records(data.players.map(player=>record(escape(player.email),`${escape(player.userId)} · ${escape(human(player.verification))} · ${player.birthDateVerified?'Age verified':'Age not verified'}`,`${badge(player.suspended?'Restricted':'Active')} ${mode==='sandbox'&&has('volta-risk')&&player.userId!==data.account?button(`player:${player.userId}:${!player.suspended}`,player.suspended?'Restore':'Restrict'):''}`)),'No player profiles have signed in.')}`;
    case 'rounds': return `<h2>Betting activity</h2><p class="dialog-intro">Latest 50 settled rounds and recorded stakes.</p>${records(data.rounds.map(row=>record(`${escape(human(row.game.replaceAll('-',' ')))} · ${money(row.stake)} stake`,`${escape(row.id)} · ${date(row.settledAt)}`,`${money(row.payout)} paid`)),'No settled rounds in this mode.')}`;
    case 'payouts': return `<h2>Payout ledger</h2><p class="dialog-intro">Latest 50 credits from settled game rounds.</p>${records(data.payouts.map(row=>record(money(row.available),`${escape(row.id)} · ${date(row.createdAt)}`,`<code>${escape(row.reference)}</code>`)),'No game payouts in this mode.')}`;
    case 'games': {
      const disabled = mode!=='sandbox'||!status?.sandboxEnabled||!has('volta-games')?'disabled':'';
      return `<h2>Game configuration</h2><p class="dialog-intro">Game changes are available only in the isolated test environment.</p>${data.games.map(game=>`<form class="ops-game" data-game="${escape(game.id)}"><strong>${escape(game.name)}</strong><label><input name="enabled" type="checkbox" ${game.enabled?'checked':''} ${disabled}> Enabled</label><label class="inline-field">Test stake limit<input name="maximum" inputmode="decimal" value="${(game.maximum/100).toFixed(2)}" required ${disabled}></label><button class="button secondary small" ${disabled}>Save</button></form>`).join('')}`;
    }
    case 'risk': return `<h2>Fraud alerts</h2><p class="dialog-intro">Review accounts with at least three withdrawal requests or ${money(50000)} in requested withdrawals over the past 24 hours. These are review signals, not determinations of fraud.</p>${records(data.alerts.map(row=>record('Withdrawal activity',escape(row.userId),`${row.count} requests · ${money(row.total)}`)),'No accounts match the current review rule.')}`;
    case 'audit': return `<h2>Audit logs</h2><p class="dialog-intro">Latest 75 payment, account, and configuration audit events.</p>${records(data.logs.map(row=>record(escape(human(row.action)),`${escape(row.target)} · ${escape(row.actor??'Gateway')} · ${date(row.createdAt)}`,badge(row.mode))),'No audit events in this mode.')}`;
    default: return `<h2>Financial controls</h2><p class="dialog-intro">Totals are calculated from ledger postings and checked against each wallet balance.</p>${data.report?`<div class="ops-kpis"><div><span>Available liabilities</span><strong>${money(data.report.available)}</strong></div><div><span>Pending outflows</span><strong>${money(data.report.pending)}</strong></div><div><span>Clearing offset</span><strong>${money(data.report.clearing)}</strong></div><div><span>Ledger control</span><strong>${data.report.balanced?'Balanced':'Review needed'}</strong><small>${data.report.entries} postings</small></div></div>`:none('The financial report requires a finance or audit role.')}
      <h2>Payment & settlement status</h2><div class="detail-box"><div><span>Payment provider</span><strong>No live provider connected</strong></div><div><span>Currency</span><strong>INR (₹)</strong></div><div><span>UPI processing</span><strong>Disabled</strong></div><div><span>Eligible payouts & settlement</span><strong>Disabled</strong></div></div><p class="notice info">No live transactions or jurisdictions are enabled. ${status?.sandboxPayments?'A test gateway is configured; end-to-end settlement has not been verified.':''}</p>`;
  }
}

function render() {
  if (!data) return;
  if (!allowedTabs().some(([key])=>key===tab)) tab='overview';
  root.innerHTML=shell(`${heading('Operations console','Review the VOLTA platform and keep sandbox and live records separate.')}
    <div class="ops-toolbar"><span class="sandbox-badge"><i></i> Live money locked</span><div class="filters"><button class="filter ${mode==='live'?'is-active':''}" data-act="mode:live" aria-pressed="${mode==='live'}">INR records</button><button class="filter ${mode==='sandbox'?'is-active':''}" data-act="mode:sandbox" aria-pressed="${mode==='sandbox'}">${status?.sandboxEnabled?'Test records':'Test archive'}</button></div>${button('refresh','Refresh')}</div>
    <nav class="filters" aria-label="Operations views">${allowedTabs().map(([key,label])=>`<button class="filter ${tab===key?'is-active':''}" data-act="tab:${key}" aria-pressed="${tab===key}">${label}</button>`).join('')}</nav>
    ${alert}<section class="ops-panel">${screen()}</section>`,`${button('logout','Sign out')} <a class="button secondary small" href="/">Game lobby ${icon('ArrowUpRight')}</a>`);
}

async function load() {
  const version=++generation;
  const [records, availability] = await Promise.all([api(`/admin?mode=${mode}`),api('/status')]);
  if (version!==generation) return;
  const bankStatus = records.roles.includes('volta-admin') ? await api('/admin/banking').catch(()=>null) : null;
  if (version!==generation) return;
  data=records;
  status=availability;
  banking=bankStatus;
  const financeAllowed = ['volta-admin','volta-finance','volta-auditor'].some(role=>data.roles.includes(role));
  finance = financeAllowed ? await api(`/admin/finance?mode=${mode}`).catch(()=>null) : null;
  if (version!==generation) return;
  financeDay = financeDay?.mode===mode ? financeDay : null;
  render();
}

function entry(text='') {
  root.innerHTML=shell(`${heading('Staff sign in','Access is limited to accounts with a VOLTA operations role.')}
    <form id="ops-login" class="form-stack ops-login"><label>Email address<input type="email" name="email" autocomplete="email" required></label><label>Password<input type="password" name="password" autocomplete="current-password" required></label><button class="button primary">Sign in ${icon('ArrowRight')}</button>${alert}</form>`,`<a class="button secondary small" href="/">Game lobby ${icon('ArrowUpRight')}</a>`);
  if (text) notice(document.querySelector('#ops-notice'),text);
}

root.addEventListener('submit', async event=>{
  const form=event.target;
  if (form.id!=='ops-login'&&form.id!=='finance-day-form'&&!form.dataset.game&&!form.dataset.bankForm) return;
  event.preventDefault();
  const submitter=event.submitter;
  submitter.disabled=true;
  const values=new FormData(form);
  try {
    if (form.id==='ops-login') {await login(values.get('email'),values.get('password'));await load();}
    else if (form.id==='finance-day-form') {
      const day = String(values.get('date')||'');
      const report = await api(`/admin/finance/reconciliation?mode=${form.dataset.mode}&date=${encodeURIComponent(day)}`);
      financeDay = {mode: form.dataset.mode, report};
      render();
      notice(document.querySelector('#ops-notice'), `Reconciliation loaded for ${report.date}.`, 'info');
    } else if (form.dataset.bankForm) {
      const account = bankEditor?.account;
      await api('/admin/banking',{...Object.fromEntries(values),action:bankEditor?.remove?'remove':account?'edit':'add',id:account?.id,revision:account?.revision});
      form.reset(); bankEditor=null; await load(); notice(document.querySelector('#ops-notice'),'Bank account updated.','info');
    } else {await api(`/admin/games/${form.dataset.game}`,{mode,enabled:values.has('enabled'),maximum:cents(values.get('maximum'))});await load();notice(document.querySelector('#ops-notice'),'Game configuration updated.','info');}
  } catch(error){notice(document.querySelector('#ops-notice'),form.id==='ops-login'?authErrorText(error):errorText(error));}
  finally{submitter.disabled=false;}
});

root.addEventListener('click',async event=>{
  const target=event.target.closest('[data-act]');
  if (!target) return;
  const [action,id,operation]=target.dataset.act.split(':');
  if (action==='tab') {tab=id;bankEditor=null;render();return;}
  const previousMode=mode;
  target.disabled=true;
  try{
    if(action==='logout'){generation++;await logout();data=null;banking=null;finance=null;financeDay=null;bankEditor=null;entry();return;}
    if(action==='bank'){
      const account=banking.accounts.find(item=>item.id===target.dataset.bankId);
      if (id==='verify'||id==='primary') {
        await api('/admin/banking',{action:id,...bankData(target)}); bankEditor=null; await load();
        notice(document.querySelector('#ops-notice'),id==='verify'?'Verification request recorded. No provider has received it.':'Primary account updated. Settlement remains disabled.','info');
      } else {
        bankEditor=id==='cancel'?null:{account,remove:id==='remove'}; render();
        root.querySelector('.bank-form input:not([type="hidden"]), .bank-form button')?.focus();
      }
      return;
    }
    if(action==='finance'){
      if(id==='processing'||id==='live'){
        await api('/admin/finance/settings',id==='processing'?{processingEnabled:operation==='on'}:{liveProcessingEnabled:operation==='on'});
        await load();notice(document.querySelector('#ops-notice'),'Payment processing settings updated.','info');return;
      }
      if(id==='refundapprove'||id==='refundreject'){
        const reviewed=await api(`/admin/finance/refunds/${operation}/review`,{decision:id==='refundapprove'?'approve':'reject'});
        await load();
        const warning=reviewed?.warning?` ${reviewed.warning}`:'';
        notice(document.querySelector('#ops-notice'),`Refund ${id==='refundapprove'?'approved':'rejected'}.${warning}`,warning?'error':'info');return;
      }
      if(id==='refundprocess'){
        const processed=await api(`/admin/finance/refunds/${operation}/process`,{});
        await load();
        const warning=processed?.warning||'';
        notice(document.querySelector('#ops-notice'),warning||`Refund status: ${human(processed?.refund?.status)}.`,warning?'error':'info');return;
      }
      if(id==='reconcile'){
        const run=await api('/admin/finance/reconcile',{mode});
        await load();
        notice(document.querySelector('#ops-notice'),`Reconciled ${run.ordersChecked} orders and ${run.refundsChecked} refunds; ${run.errors.length} provider errors.`,run.errors.length?'error':'info');return;
      }
    }
    if(action==='mode')mode=id;
    const result=action==='payment'?await api(`/admin/payments/${id}/${operation}`,{mode}):action==='player'?await api(`/admin/players/${id}`,{suspended:operation==='true'}):null;
    await load();
    if(result) notice(document.querySelector('#ops-notice'),result.status?`${human(result.kind)} ${result.id}: ${result.status}.`:'Player restriction updated.','info');
  }catch(error){if (action==='mode') mode=previousMode;notice(document.querySelector('#ops-notice'),errorText(error));}
  finally{target.disabled=false;}
});

entry();
try {const callback=await processAuthCallback();if(callback?.user || await getUser()) await load();}
catch(error){entry(authErrorText(error));}
