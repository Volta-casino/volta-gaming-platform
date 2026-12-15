import { getUser, login, logout } from '@netlify/identity';
import { processAuthCallback } from './auth.js';
import { api, brand, cents, date, errorText, escapeHtml as escape, human, icon, money, notice } from './shared.js';

const root = document.querySelector('#admin-app');
const tabs = [['overview','Overview'],['payments','Payments'],['banking','Settlement banking'],['players','Players'],['rounds','Betting'],['payouts','Payouts'],['games','Game configuration'],['risk','Fraud alerts'],['audit','Audit logs']];
let data;
let status;
let banking;
let tab='overview';
let mode='sandbox';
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

function allowedTabs() {
  const flags = {
    overview:true, payments:has('volta-finance','volta-auditor'), banking:has('volta-admin'), players:has('volta-risk','volta-auditor'),
    rounds:has('volta-games','volta-finance','volta-risk','volta-auditor'), payouts:has('volta-finance','volta-auditor'),
    games:has('volta-games','volta-auditor'), risk:has('volta-risk','volta-auditor'), audit:has('volta-auditor'),
  };
  return tabs.filter(([key])=>flags[key]);
}

function bankingScreen() {
  const messages = {
    production_only:'Real settlement banking details are not available in previews or other unpublished deployments.',
    not_configured:'No settlement bank account is configured.',
    configuration_invalid:'The secure banking configuration is incomplete or invalid.',
  };
  const account = banking?.verification==='unverified'
    ? record(escape(banking.bankName), escape(banking.maskedAccount), badge('Unverified'))
    : none(messages[banking?.verification] ?? 'Banking status could not be loaded. Refresh to try again.');
  return `<h2>Settlement banking</h2><p class="dialog-intro">Administrator only. Settlement details are separate from player withdrawals and never used for sandbox payments.</p>
    ${account}<p class="notice info">Bank verification and payment-provider approval have not been recorded. Settlement and live transactions remain disabled.</p>`;
}

function screen() {
  switch(tab) {
    case 'banking': return bankingScreen();
    case 'payments': return `<h2>Payment requests</h2><p class="dialog-intro">Latest 75 requests. Approval does not send money; dispatch and verified settlement are separate actions.</p>${records(data.payments.map(row=>{
      const mutable = mode==='sandbox'&&has('volta-finance')&&row.userId!==data.account;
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
    case 'games': return `<h2>Game configuration</h2><p class="dialog-intro">Enable or pause a sandbox game and set the maximum stake. Live games cannot be enabled here.</p>${data.games.map(game=>`<form class="ops-game" data-game="${escape(game.id)}"><strong>${escape(game.name)}</strong><label><input name="enabled" type="checkbox" ${game.enabled?'checked':''} ${mode!=='sandbox'||!has('volta-games')?'disabled':''}> Enabled</label><label class="inline-field">Max. stake (USD)<input name="maximum" inputmode="decimal" value="${(game.maximum/100).toFixed(2)}" required ${mode!=='sandbox'||!has('volta-games')?'disabled':''}></label><button class="button secondary small" ${mode!=='sandbox'||!has('volta-games')?'disabled':''}>Save</button></form>`).join('')}`;
    case 'risk': return `<h2>Fraud alerts</h2><p class="dialog-intro">Review accounts with at least three withdrawal requests or $500 in requested withdrawals over the past 24 hours. These are review signals, not determinations of fraud.</p>${records(data.alerts.map(row=>record('Withdrawal activity',escape(row.userId),`${row.count} requests · ${money(row.total)}`)),'No accounts match the current review rule.')}`;
    case 'audit': return `<h2>Audit logs</h2><p class="dialog-intro">Latest 75 payment, account, and configuration audit events.</p>${records(data.logs.map(row=>record(escape(human(row.action)),`${escape(row.target)} · ${escape(row.actor??'Gateway')} · ${date(row.createdAt)}`,badge(row.mode))),'No audit events in this mode.')}`;
    default: return `<h2>Financial controls</h2><p class="dialog-intro">Totals are calculated from ledger postings and checked against each wallet balance.</p>${data.report?`<div class="ops-kpis"><div><span>Available liabilities</span><strong>${money(data.report.available)}</strong></div><div><span>Pending outflows</span><strong>${money(data.report.pending)}</strong></div><div><span>Clearing offset</span><strong>${money(data.report.clearing)}</strong></div><div><span>Ledger control</span><strong>${data.report.balanced?'Balanced':'Review needed'}</strong><small>${data.report.entries} postings</small></div></div>`:none('The financial report requires a finance or audit role.')}
      <h2>Launch status</h2><p class="notice info">Live transactions are locked. No jurisdictions are enabled. ${status?.sandboxPayments?'A sandbox gateway is configured; it still requires integration testing.':'No approved sandbox gateway is configured.'}</p>`;
  }
}

function render() {
  if (!data) return;
  if (!allowedTabs().some(([key])=>key===tab)) tab='overview';
  root.innerHTML=shell(`${heading('Operations console','Review the VOLTA platform and keep sandbox and live records separate.')}
    <div class="ops-toolbar"><span class="sandbox-badge"><i></i> Live money locked</span><div class="filters"><button class="filter ${mode==='sandbox'?'is-active':''}" data-act="mode:sandbox" aria-pressed="${mode==='sandbox'}">Sandbox records</button><button class="filter ${mode==='live'?'is-active':''}" data-act="mode:live" aria-pressed="${mode==='live'}">Live records</button></div>${button('refresh','Refresh')}</div>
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
  render();
}

function entry(text='') {
  root.innerHTML=shell(`${heading('Staff sign in','Access is limited to accounts with a VOLTA operations role.')}
    <form id="ops-login" class="form-stack ops-login"><label>Email address<input type="email" name="email" autocomplete="email" required></label><label>Password<input type="password" name="password" autocomplete="current-password" required></label><button class="button primary">Sign in ${icon('ArrowRight')}</button>${alert}</form>`,`<a class="button secondary small" href="/">Game lobby ${icon('ArrowUpRight')}</a>`);
  if (text) notice(document.querySelector('#ops-notice'),text);
}

root.addEventListener('submit', async event=>{
  const form=event.target;
  if (form.id!=='ops-login'&&!form.dataset.game) return;
  event.preventDefault();
  const submitter=event.submitter;
  submitter.disabled=true;
  const values=new FormData(form);
  try {
    if (form.id==='ops-login') {await login(values.get('email'),values.get('password'));await load();}
    else {await api(`/admin/games/${form.dataset.game}`,{mode,enabled:values.has('enabled'),maximum:cents(values.get('maximum'))});await load();notice(document.querySelector('#ops-notice'),'Game configuration updated.','info');}
  } catch(error){notice(document.querySelector('#ops-notice'),errorText(error));}
  finally{submitter.disabled=false;}
});

root.addEventListener('click',async event=>{
  const target=event.target.closest('[data-act]');
  if (!target) return;
  const [action,id,operation]=target.dataset.act.split(':');
  if (action==='tab') {tab=id;render();return;}
  const previousMode=mode;
  target.disabled=true;
  try{
    if(action==='logout'){generation++;await logout();data=null;banking=null;entry();return;}
    if(action==='mode')mode=id;
    const result=action==='payment'?await api(`/admin/payments/${id}/${operation}`,{mode}):action==='player'?await api(`/admin/players/${id}`,{suspended:operation==='true'}):null;
    await load();
    if(result) notice(document.querySelector('#ops-notice'),result.status?`${human(result.kind)} ${result.id}: ${result.status}.`:'Player restriction updated.','info');
  }catch(error){if (action==='mode') mode=previousMode;notice(document.querySelector('#ops-notice'),errorText(error));}
  finally{target.disabled=false;}
});

entry();
try {const callback=await processAuthCallback();if(callback?.user || await getUser()) await load();}
catch(error){entry(errorText(error));}
