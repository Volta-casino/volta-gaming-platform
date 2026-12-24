import { acceptInvite, getUser, login, logout, requestPasswordRecovery, signup, updateUser } from '@netlify/identity';
import { authErrorText, processAuthCallback } from './auth.js';
import { catalogue } from './catalogue.js';
import { api, brand, cents, clientRejected, date, errorText, escapeHtml as escape, human, icon, image, money as formatAmount, notice } from './shared.js';
import { bankData, bankForm, bankPreview, bankRecords, bankVerificationNote, bankingUnavailable } from './banking.js';
import { centsPerUnit, formatInr, paymentLimits } from './wallet-policy.js';

const app = document.querySelector('#app');
const filters = [['All games','Grid2X2'],['Crash','Flame'],['Instant','Zap'],['Slots','Dices'],['Draw','Crosshair']];
const sandbox = `<span class="sandbox-badge" id="environment-badge"><i></i> Payments disabled</span>`;
const money = (value) => formatAmount(value, 'sandbox');
const nav = (label, glyph, action, active = false) => `<button class="nav-item ${active ? 'is-active' : ''}" data-action="${action}">${icon(glyph)}<span>${label}</span>${active ? '<span class="nav-pip"></span>' : ''}</button>`;
let session = null;
let status = {sandboxEnabled:false,sandboxPayments:false};
let category = 'All games';
let viewVersion = 0;
let current = null;
let paymentAttempt = null;
let inviteToken = null;
let bankingView = null;
let upiWallet = null;
let upiOrder = null;
let upiAttempt = null;
let upiViewMode = 'sandbox';

app.innerHTML = `
  <aside class="sidebar" id="sidebar" aria-label="Main navigation">
    <a class="brand" href="/" aria-label="VOLTA home">${brand}</a>
    <div class="sidebar-scroll">
      <div class="nav-group"><div class="nav-caption">PLAY</div>
        ${nav('Game lobby','Grid2X2','lobby',true)}${nav('VOLTA Originals','Zap','originals')}
      </div>
      <div class="nav-group"><div class="nav-caption">CATEGORIES</div>
        ${filters.slice(1).map(([name,glyph])=>nav(name,glyph,`filter:${name}`)).join('')}
      </div>
      <div class="nav-group"><div class="nav-caption">ACCOUNT</div>
        ${nav('My wallet','Wallet','wallet')}${nav('Bank accounts','ShieldCheck','banking')}${nav('Round history','History','history')}
        <a class="nav-item staff-nav" href="/admin/" hidden>${icon('ShieldCheck')}<span>Operations</span></a>
      </div>
    </div>
    <div class="sidebar-footer"><button class="environment-card" data-action="status">${icon('LockKeyhole')}<span><strong>Live money locked</strong><small>No real-money transactions</small></span>${icon('ChevronRight','env-chevron')}</button></div>
  </aside>
  <div class="workspace">
    <header class="topbar">
      <div class="header-start"><button class="icon-button mobile-menu" type="button" data-action="menu" aria-label="Toggle navigation" aria-expanded="false">${icon('Menu')}</button><a href="/" class="mobile-brand" aria-label="VOLTA home">${brand}</a>
       <label class="search-box">${icon('Search')}<input type="search" id="game-search" placeholder="Search games" autocomplete="off" aria-label="Search games"><kbd aria-hidden="true">/</kbd></label>
      </div>
      <div class="header-end">${sandbox}<div class="session-actions"></div></div>
    </header>
    <main class="content" id="main">
      <section class="hero" aria-labelledby="hero-title">
        <picture><source media="(max-width:700px)" srcset="${image('aviator-hero',820)}"><img class="hero-image" src="${image('aviator-hero',1480)}" width="1493" height="640" alt="" fetchpriority="high"></picture>
        <div class="hero-content">
          <div class="hero-kicker"><span></span> THE VOLTA ARCADE</div>
          <h1 id="hero-title">THE GAME<br>IS <em>ON.</em></h1>
          <p>Ten original games. Every settled round server-verified.<br class="desktop-break"> Explore the VOLTA catalogue.</p>
          <div class="hero-actions"><button class="button primary" data-action="game:aviator">${icon('Zap')} View Aviator</button><button class="button ghost" data-action="originals">Explore games ${icon('ArrowRight')}</button></div>
        </div>
        <div class="hero-index"><span>01 / 10</span><strong>AVIATOR</strong></div>
      </section>
      <section class="feature-strip" aria-label="Platform features">
        <button data-action="fairness">${icon('ShieldCheck')}<span><strong>Provably fair rounds</strong><small>Verify the seed after every game</small></span></button>
        <button data-action="wallet">${icon('Wallet')}<span><strong>Transparent wallet</strong><small>Every movement recorded</small></span></button>
        <button data-action="status">${icon('LockKeyhole')}<span><strong>Platform status</strong><small>No live transactions enabled</small></span></button>
      </section>
      <section class="catalogue" id="games" aria-labelledby="game-title">
        <div class="section-head"><div><div class="eyebrow">THE GAME FLOOR</div><h2 id="game-title">VOLTA Originals</h2></div><span class="game-count" id="game-count" aria-live="polite"></span></div>
        <div class="filters" aria-label="Filter games"></div>
        <div class="game-grid"></div>
      </section>
      <footer class="footer"><a class="brand" href="/">${brand}</a><span>Original games · No real-money play</span><a href="/admin/">Operations</a><button class="text-button" data-action="status">Platform status</button></footer>
    </main>
  </div>
  <dialog id="panel" aria-labelledby="panel-title"><div class="dialog-shell"><button class="icon-button dialog-close" data-action="close" aria-label="Close dialog">${icon('X')}</button><div class="dialog-body"></div></div></dialog>`;

const panel = document.querySelector('#panel');
const dialogBody = panel.querySelector('.dialog-body');
const search = document.querySelector('#game-search');
const grid = document.querySelector('.game-grid');
const title = (label, heading, intro = '') => `<div class="eyebrow">${label}</div><h2 id="panel-title">${heading}</h2>${intro ? `<p class="dialog-intro">${intro}</p>` : ''}`;
const message = '<p class="notice" data-notice role="status" hidden></p>';
const detail = (label, body) => `<div class="detail-row"><span>${label}</span><strong>${body}</strong></div>`;
const modeLabel = (mode) => mode === 'sandbox' ? 'Sandbox' : 'Live money';

function renderSession() {
  document.querySelector('.session-actions').innerHTML = session ? `<button class="button secondary" data-action="wallet">${icon('Wallet')} <span>Wallet</span></button><button class="button subtle" data-action="logout">Sign out</button>`
    : `<button class="button subtle" data-action="login">Log in</button><button class="button primary small" data-action="signup">Sign up ${icon('ArrowUpRight')}</button>`;
  document.querySelector('.staff-nav').hidden = !session?.roles?.some(role=>/^volta-(admin|finance|risk|games|auditor)$/.test(role));
}

function renderGames() {
  const query = search.value.trim().toLowerCase();
  const games = catalogue.filter(game => (category === 'All games' || game.category === category) && (!query || `${game.name} ${game.category}`.toLowerCase().includes(query)));
  document.querySelector('.filters').innerHTML = filters.map(([name,glyph])=>`<button class="filter ${category===name?'is-active':''}" aria-pressed="${category===name}" data-action="filter:${name}">${icon(glyph)} ${name}</button>`).join('');
  document.querySelector('#game-count').textContent = `${games.length} ${games.length===1?'game':'games'}`;
  grid.innerHTML = games.length ? games.map(game => `<button class="game-card" data-action="game:${game.id}" style="--game-hue:${game.hue}">
    <div class="game-art"><img src="${image(game.id,360)}" alt="" width="264" height="374" loading="lazy"><span class="game-tag">${game.tag==='FEATURED' ? icon('Flame') : ''}${game.tag}</span><span class="game-play" aria-hidden="true">${icon('ArrowUpRight')}</span></div>
    <div class="game-label"><strong>${game.name}</strong><small><i></i>${game.category}</small></div></button>`).join('') : '<div class="empty">No games match your filters. Try another search.</div>';
  document.querySelectorAll('.sidebar .nav-item[data-action]').forEach(button=>button.classList.toggle('is-active', button.dataset.action === (category==='All games' ? 'lobby' : `filter:${category}`)));
}

function show(html) {
  viewVersion++;
  dialogBody.innerHTML = html;
  if (!panel.open) panel.showModal();
  dialogBody.scrollTop = 0;
  return viewVersion;
}

function showAuth(kind, next = null) {
  const registration = kind === 'signup';
  const recovery = kind === 'recover';
  const reset = kind === 'reset' || kind === 'invite';
  const heading = registration ? 'Create an account' : recovery ? 'Reset your password' : reset ? 'Choose a new password' : 'Log in to VOLTA';
  const signupIntro = 'Create a VOLTA account. Confirm your email before signing in. Confirmation links open the main VOLTA site.';
  show(`${title('VOLTA ACCOUNT',heading,registration ? signupIntro : '')}
    <form id="auth-form" data-kind="${kind}" data-next="${escape(next)}" class="form-stack">
      ${reset ? '' : '<label>Email address<input name="email" type="email" autocomplete="email" required></label>'}
      ${recovery ? '' : `<label>Password<input name="password" type="password" autocomplete="${registration||reset?'new-password':'current-password'}" ${registration||reset?'minlength="12"':''} required></label>`}
      <button type="submit" class="button primary">${registration ? 'Create account' : recovery ? 'Send recovery email' : reset ? 'Change password' : 'Log in'} ${icon('ArrowRight')}</button>${message}
    </form>${reset ? '' : `<div class="dialog-links"><button data-action="${registration||recovery?'login':'signup'}" class="text-button">${registration||recovery?'Back to log in':'Create an account'}</button>${!registration&&!recovery?'<button class="text-button" data-action="recover">Forgot password?</button>':''}</div>`}`);
}

function showStatus() {
  show(`${title('PLATFORM STATUS','Live money is locked',status.sandboxEnabled?'Test units have no cash value and cannot be converted to INR.':'Deposits, withdrawals, and paid play are unavailable.')}
    <div class="detail-box">${detail('Currency','INR (₹)')}${detail('Permitted live markets','None enabled')}${detail('Live payment processing','Disabled')}${status.sandboxEnabled?detail('Test gateway',status.sandboxPayments?'Configured · integration unverified':'Not configured'):''}</div>`);
}

function showFairness() {
  show(`${title('FAIRNESS','Verify your rounds','Before a stake is accepted, VOLTA returns a SHA-256 commitment to its randomly generated server seed. Your client seed contributes to each draw.')}
    <p class="dialog-intro">After settlement, the commitment, both seeds, the round ID and the result are available in Round History. The verifier recomputes the draw without changing your balance.</p>
    <button class="button primary" data-action="history">${icon('History')} Round history</button>`);
}

function renderUpiWallet(upi, mode) {
  if (!upi || upi.error) return `<section class="upi-panel" aria-label="INR UPI payments"><h3>INR UPI payments</h3><p class="notice error">${escape(upi?.error ?? 'UPI payments are unavailable.')}</p></section>`;
  const min = formatInr(upi.limits.min);
  const ready = Boolean(upi.provider.ready && upi.processingEnabled && !session.suspended && !(mode === 'live' && upi.liveLocked));
  const blocked = session.suspended ? 'This account is restricted.' : mode === 'live' && upi.liveLocked ? 'Live payments are locked until provider credentials and activation are approved.' : !upi.provider.ready ? 'Cashfree credentials are required for this environment.' : !upi.processingEnabled ? 'Payment processing is disabled by VOLTA finance.' : '';
  const featured = upiOrder && upiOrder.mode === mode && ['created', 'pending'].includes(upiOrder.status) ? upiOrder : null;
  const qr = featured?.qrImage && /^data:image\/(png|jpeg);base64,/i.test(featured.qrImage) ? `<img class="upi-qr" src="${escape(featured.qrImage)}" alt="UPI QR code for ${escape(formatInr(featured.amount))}" width="220" height="220">` : '';
  const intent = featured?.upiIntent ? `<a class="text-button upi-intent" href="${escape(featured.upiIntent)}" target="_blank" rel="noreferrer">Open UPI app / intent link</a>` : '';
  const recentStatus = upi.orders.slice(0, 5);
  return `<section class="upi-panel" aria-label="INR UPI payments">
    <div class="upi-heading"><div><div class="eyebrow">INR PAYMENTS</div><h3>Account balance</h3></div><span class="state-tag">${escape(upi.mode === 'live' ? 'Live mode' : 'Sandbox mode')}</span></div>
    <p class="dialog-intro">Separate from game test units and game balances. UPI payments cover permitted non-gaming purchases only; gaming credits, deposits and winnings cannot be cashed out here.</p>
    <div class="balance-grid"><div><span>Account balance</span><strong>${formatInr(upi.balance)}</strong></div><div><span>Minimum payment</span><strong>${min}</strong></div></div>
    <h3>Add Money</h3>
    <form id="upi-order-form" data-mode="${escape(mode)}" class="form-stack upi-form">
      <div class="upi-form-row">
        <label>Amount (INR)<input name="amount" type="text" inputmode="decimal" pattern="\\d+(\\.\\d{1,2})?" value="${mode === 'sandbox' ? '1.00' : '500.00'}" required ${ready ? '' : 'disabled'}></label>
        <label>UPI method<select name="channel" ${ready ? '' : 'disabled'}><option value="qrcode">UPI QR</option><option value="intent">UPI intent link</option></select></label>
      </div>
      <label>Mobile number (optional, for UPI)<input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="10-digit mobile number" ${ready ? '' : 'disabled'}></label>
      <button class="button primary" type="submit" ${ready ? '' : 'disabled'}>${icon('ArrowDownLeft')} Create UPI payment order</button>
      <p class="dialog-intro">${mode === 'sandbox' ? `Sandbox test payment, minimum ${min}. No real money is taken.` : `Live INR top-up, minimum ${min}.`} Status changes only after server-side verification or a signed webhook re-checked with Cashfree.</p>
      ${blocked ? `<p class="notice info">${escape(blocked)}</p>` : ''}
    </form>
    <h3>Payment Status</h3>
    ${featured ? `<div class="upi-box">
      <div><strong>${formatInr(featured.amount)} · ${escape(human(featured.status))}</strong><small>Order ${escape(featured.id)} · expires ${date(featured.expiresAt)}</small></div>
      ${qr}${intent}
      <div class="wallet-actions"><button class="button secondary" type="button" data-action="upi:verify" data-order="${escape(featured.id)}" data-mode="${escape(mode)}">${icon('ShieldCheck')} Verify payment</button><button class="text-button" type="button" data-action="wallet:${escape(mode)}">Refresh</button></div>
      <p class="dialog-intro">A redirect, screenshot or QR scan is not proof of payment. Your balance updates only after Cashfree confirms the payment server-side.</p>
    </div>` : ''}
    ${recentStatus.length ? `<div class="record-list">${recentStatus.map(order => `<div class="record"><div><strong>${formatInr(order.amount)} · ${escape(human(order.status))}</strong><small>${escape(order.id)} · ${date(order.createdAt)}${order.expired ? ' · expired' : ''}</small></div><div class="upi-row-actions">${['created', 'pending'].includes(order.status) ? `<button class="button secondary small" type="button" data-action="upi:verify" data-order="${escape(order.id)}" data-mode="${escape(mode)}">Verify</button>` : ''}</div></div>`).join('')}</div>` : '<div class="empty">No UPI payment orders yet.</div>'}
    <h3>Payment Methods</h3>
    <div class="record-list">${upi.methods.map(method => `<div class="record"><div><strong>${escape(method.label)} · ${escape(method.provider)}</strong><small>${escape(method.channels.join(' / '))} · ${escape(method.currency)} · Refunds: ${escape(method.refundDestination)}</small></div><span class="state-tag">${escape(method.status)}</span></div>`).join('')}</div>
    <h3>Transaction History</h3>
    ${upi.orders.length ? `<div class="record-list">${upi.orders.map(order => `<div class="record"><div><strong>${formatInr(order.amount)} · ${escape(human(order.status))}</strong><small>${escape(order.id)} · ${date(order.createdAt)}${order.receipt ? ` · Receipt ${escape(order.receipt.receiptNo)}` : ''}${order.refund ? ` · Refund ${escape(human(order.refund.status))}` : ''}</small></div><div class="upi-row-actions">${order.receipt ? `<button class="button secondary small" type="button" data-action="upi:receipt" data-order="${escape(order.id)}" data-mode="${escape(mode)}">Receipt</button>` : ''}${order.status === 'paid' && !order.refund ? `<button class="button secondary small" type="button" data-action="upi:refund" data-order="${escape(order.id)}" data-mode="${escape(mode)}">Request refund</button>` : ''}</div></div>`).join('')}</div>` : '<div class="empty">No UPI transactions yet.</div>'}
    <h3>Refund Requests</h3>
    ${upi.refunds.length ? `<div class="record-list">${upi.refunds.map(refund => `<div class="record"><div><strong>${formatInr(refund.amount)} · ${escape(human(refund.status))}</strong><small>${escape(refund.reason)} · ${date(refund.createdAt)}${refund.failureReason ? ` · ${escape(refund.failureReason)}` : ''}</small></div><span class="state-tag">${escape(human(refund.status))}</span></div>`).join('')}</div>` : '<div class="empty">No refund requests. Refunds are reviewed by finance and return only to the original UPI payment method.</div>'}
  </section>`;
}

function showUpiRefund(order, mode) {
  show(`${title('INR PAYMENTS', 'Request a refund', `Refund ${formatInr(order.amount)} for order ${escape(order.id)}. Refunds are admin-reviewed and return only to the original UPI payment method.`)}
    <form id="upi-refund-form" data-order="${escape(order.id)}" data-mode="${escape(mode)}" data-key="${crypto.randomUUID()}" class="form-stack">
      <label>Refund reason<textarea name="reason" required minlength="3" maxlength="500" rows="3" placeholder="Explain why this non-gaming purchase should be refunded"></textarea></label>
      <button type="submit" class="button primary">Submit refund request ${icon('ArrowRight')}</button>${message}
    </form><button class="text-button" type="button" data-action="wallet:${escape(mode)}">Back to wallet</button>`);
}

async function showUpiReceipt(orderId, mode) {
  const version = show(`${title('INR PAYMENTS', 'Payment receipt')}<div class="empty">Loading receipt…</div>`);
  try {
    const receipt = await api(`/payments/upi/receipts/${orderId}`);
    if (version !== viewVersion || !panel.open) return;
    dialogBody.innerHTML = `${title('INR PAYMENTS', 'Payment receipt', 'Receipt for a server-verified non-gaming UPI payment.')}
      <div class="detail-box">${detail('Receipt number', `<code>${escape(receipt.receiptNo)}</code>`)}${detail('Amount', formatInr(receipt.amount))}${detail('Payment reference', `<code>${escape(receipt.providerPaymentId)}</code>`)}${detail('Paid at', date(receipt.paidAt))}${detail('Purpose', 'Non-gaming purchase')}${detail('Currency', 'INR')}</div>
      <button class="button secondary" type="button" data-action="wallet:${escape(mode)}">Back to wallet</button>`;
  } catch (error) {
    if (version === viewVersion) dialogBody.innerHTML = `${title('INR PAYMENTS', 'Payment receipt')}<p class="notice error">${escape(errorText(error))}</p><button class="button secondary" type="button" data-action="wallet:${escape(mode)}">Back to wallet</button>`;
  }
}

async function showWallet(mode) {
  if (!session) return showAuth('login','wallet');
  const version = show(`${title('ACCOUNT','My wallet')}<div class="empty">Loading your wallet…</div>`);
  try {
    status = await api('/status');
    mode = status.sandboxEnabled ? (mode ?? 'sandbox') : 'live';
    const [data, upi] = await Promise.all([
      api(`/wallet?mode=${mode}`),
      api(`/payments/upi/wallet?mode=${mode}`).catch(error => ({error:errorText(error)})),
    ]);
    if (version !== viewVersion || !panel.open) return;
    const money = (value) => formatAmount(value, mode);
    const limited = mode === 'live' || !status.sandboxPayments || session.suspended;
    upiViewMode = mode;
    upiWallet = upi.error ? null : upi;
    if (upiOrder && upiOrder.mode !== mode) upiOrder = null;
    dialogBody.innerHTML = `${title('ACCOUNT','My wallet',mode==='sandbox'?'Test units only. No cash value.':'INR deposits, withdrawals, and payouts are disabled. No test units are included in this balance.')}
      ${status.sandboxEnabled?`<div class="filters wallet-tabs"><button class="filter ${mode==='sandbox'?'is-active':''}" data-action="wallet:sandbox" aria-pressed="${mode==='sandbox'}">Test units</button><button class="filter ${mode==='live'?'is-active':''}" data-action="wallet:live" aria-pressed="${mode==='live'}">${icon('LockKeyhole')} INR</button></div>`:''}
      <div class="balance-grid"><div><span>Available balance</span><strong>${money(data.available)}</strong></div><div><span>Pending outflows</span><strong>${money(data.pending)}</strong></div></div>
      ${data.incoming?`<p class="dialog-intro">Deposits awaiting confirmation: ${money(data.incoming)} (not available to bet).</p>`:''}
      ${mode==='sandbox'?`<div class="wallet-actions"><button class="button primary" data-action="payment:deposit" ${limited?'disabled':''}>${icon('ArrowDownLeft')} Test deposit</button><button class="button secondary" data-action="payment:withdrawal" ${limited?'disabled':''}>${icon('ArrowUpRight')} Test withdrawal</button>${!session.suspended?'<button class="text-button" data-action="grant">Claim 1,000 test units</button>':''}</div>`:`<button class="button secondary" data-action="banking">${icon('ShieldCheck')} Manage bank accounts</button>`}
      ${limited&&mode==='sandbox'?`<p class="notice info">${session.suspended?'This account is restricted.':'Test deposits and withdrawals require an approved sandbox gateway.'}</p>`:''}${message}
      <h3>Payment requests</h3>${data.payments.length?`<div class="record-list">${data.payments.map(row=>`<div class="record"><div><strong>${escape(human(row.kind))} · ${money(row.amount)}</strong><small>${escape(row.id)} · ${date(row.createdAt)}</small></div><div><span class="state-tag">${escape(row.status)}</span>${row.checkout?` <a class="text-button" href="${escape(row.checkout)}" rel="noreferrer">Checkout</a>`:''}</div></div>`).join('')}</div>`:'<div class="empty">No payment requests yet.</div>'}
      <h3>Transaction history</h3>${data.entries.length?`<div class="record-list">${data.entries.map(row=>`<div class="record"><div><strong>${escape(human(row.kind))}</strong><small>${escape(row.id)} · ${date(row.createdAt)}</small></div><div><strong>${row.available>0?'+':''}${money(row.available)}</strong>${row.pending ? `<small>${row.pending>0?'+':''}${money(row.pending)} pending</small>`:''}</div></div>`).join('')}</div>`:'<div class="empty">No ledger movements in this wallet.</div>'}
      ${renderUpiWallet(upi, mode)}`;
  } catch (error) { if (version===viewVersion) dialogBody.innerHTML = `${title('ACCOUNT','My wallet')}<p class="notice error">${escape(errorText(error))}</p>`; }
}

function renderBanking() {
  const {data, editor} = bankingView;
  dialogBody.innerHTML = `${title('ACCOUNT','Bank accounts & UPI','Your saved destinations are masked. Details are encrypted and are not shared with other players.')}
    ${data.mode==='sandbox'?bankPreview:''}${data.encryptionReady?'':bankingUnavailable}
    ${editor?bankForm(editor,'data-action',false):data.encryptionReady&&!session.suspended?'<div class="wallet-actions"><button class="button primary" data-action="bank:add">Add bank account</button><button class="button secondary" data-action="bank:upi">Add UPI ID</button></div>':''}
    ${bankRecords(data.accounts,'data-action',{canEdit:data.encryptionReady&&!session.suspended})}${bankVerificationNote}${message}`;
}

async function showBanking() {
  if (!session) return showAuth('login','banking');
  bankingView = null;
  const version = show(`${title('ACCOUNT','Bank accounts & UPI')}<div class="empty">Loading saved accounts…</div>`);
  try {
    const data = await api('/banking');
    if (version !== viewVersion || !panel.open) return;
    bankingView = {data,editor:null};
    renderBanking();
  } catch(error) {
    if (version === viewVersion) dialogBody.innerHTML = `${title('ACCOUNT','Bank accounts & UPI')}<p class="notice error">${escape(errorText(error))}</p>`;
  }
}

function showPayment(kind) {
  if (!status.sandboxEnabled) return showStatus();
  const deposit = kind==='deposit';
  const {min, max} = paymentLimits[kind];
  show(`${title('SANDBOX WALLET',kind==='deposit'?'Request a deposit':'Request a withdrawal',kind==='deposit'?'An approved sandbox gateway issues checkout. Only a verified settlement updates your balance.':'Funds move from available to pending until an independent reviewer approves or rejects the request.')}
    <form id="payment-form" class="form-stack" data-kind="${kind}"><label>Amount in test units<input name="amount" inputmode="decimal" placeholder="${deposit?(min/centsPerUnit).toFixed(2):'10.00'}" ${deposit?'aria-describedby="deposit-limit"':''} required></label>
    ${deposit?`<p class="dialog-intro" id="deposit-limit">${min===max?`Deposit amount: ${money(min)} (minimum and per-request maximum).`:`Minimum deposit: ${money(min)}. Maximum per request: ${money(max)}.`}</p>`:''}
    ${kind==='withdrawal'?'<label>Sandbox payout destination token<input name="destination" maxlength="180" required></label>':''}
    <button class="button primary">Submit request ${icon('ArrowRight')}</button>${message}</form><button class="text-button" data-action="wallet">Back to wallet</button>`);
}

function drawGame() {
  const {game, proof, result, input} = current;
  const canPlay = Boolean(session && !session.suspended);
  const label = (gameId) => catalogue.find(item=>item.id===gameId)?.name ?? gameId;
  dialogBody.innerHTML = `${title(`${escape(game.category.toUpperCase())} · VOLTA ORIGINAL`,escape(game.name),escape(game.instructions))}
    <div class="game-stage" style="--game-hue:${game.hue}"><img src="${image(game.id,360)}" width="264" height="374" alt=""><div><span class="sandbox-badge"><i></i> Test units only</span><strong>${result ? (result.payout === 0 ? 'No payout' : `${money(result.payout)} payout`) : escape(label(game.id))}</strong>${result ? `<small>${Object.entries(result.outcome.result).map(([key,value])=>`${escape(human(key))}: ${escape(Array.isArray(value)?value.join(', '):value)}`).join(' · ')}</small>` : '<small>Outcomes and balances are settled on the server.</small>'}</div></div>
    ${canPlay ? (result ? `<div class="detail-box">${detail('Round ID',`<code>${escape(result.id)}</code>`)}${detail('Entry fee',money(result.stake))}${detail('Multiplier',`${(result.outcome.multiplier/100).toFixed(2)}×`)}</div><div class="wallet-actions"><button class="button primary" data-action="game:${game.id}">New round</button><button class="button secondary" data-action="verify:${result.id}">Verify round</button></div>`
    : `<form id="game-form" class="form-stack"><div class="field-grid"><label>Stake (test units)<input name="amount" inputmode="decimal" value="${escape(input?.amount ?? '1.00')}" required></label><label>Your selection<select name="selection">${game.choices.map(([value,text])=>`<option value="${value}" ${input?.selection===value?'selected':''}>${text}</option>`).join('')}</select></label></div>
      <label>Client seed<input name="clientSeed" pattern="[a-zA-Z0-9._\\-]{8,80}" minlength="8" maxlength="80" value="${escape(input?.clientSeed ?? current.seed)}" required></label>
      <div class="commitment"><span>Server commitment</span><code>${proof ? escape(proof.commitment) : 'Requesting a commitment…'}</code></div><div class="wallet-actions"><button class="button primary" ${proof?'':'disabled'}>Settle round ${icon('Zap')}</button><button type="button" class="text-button" data-action="wallet">Open sandbox wallet</button></div></form>`)
    : session?.suspended ? '<p class="notice error">This account is restricted.</p>' : '<button class="button primary" data-action="login-game">Log in to play</button>'}${message}`;
}

async function showGame(id) {
  const game = catalogue.find(item=>item.id===id);
  if (!game) return;
  if (!status.sandboxEnabled) return show(`${title(`${escape(game.category.toUpperCase())} · VOLTA ORIGINAL`,escape(game.name),escape(game.instructions))}
    <div class="game-stage" style="--game-hue:${game.hue}"><img src="${image(game.id,360)}" width="264" height="374" alt=""><div><strong>${escape(game.name)}</strong><small>Paid play is unavailable.</small></div></div>`);
  const version = show('');
  current = {game, seed:crypto.randomUUID(), proof:null, result:null};
  drawGame();
  if (!session || session.suspended) return;
  try {
    const proof = await api('/rounds/commit',{mode:'sandbox',game:id});
    if (version!==viewVersion || !panel.open) return;
    current.proof = proof;
    drawGame();
  } catch (error) { if (version===viewVersion) notice(dialogBody.querySelector('[data-notice]'),errorText(error)); }
}

async function showHistory() {
  if (!session) return showAuth('login','history');
  const version = show(`${title('ACCOUNT','Round history')}<div class="empty">Loading settled rounds…</div>`);
  try {
    const history = await api('/rounds?mode=sandbox');
    if (version!==viewVersion) return;
    dialogBody.innerHTML = `${title('SANDBOX ROUNDS','Round history','Review settled stakes, payouts and proof for each round.')}${history.length?`<div class="record-list">${history.map(row=>`<div class="record"><div><strong>${escape(catalogue.find(game=>game.id===row.game)?.name??row.game)}</strong><small>${date(row.settledAt)} · ${money(row.stake)} stake · ${money(row.payout)} payout</small></div><button class="button secondary small" data-action="verify:${row.id}">Verify</button></div>`).join('')}</div>`:'<div class="empty">You don’t have any settled sandbox rounds.</div>'}`;
  } catch (error) { if (version===viewVersion) dialogBody.innerHTML = `${title('ACCOUNT','Round history')}<p class="notice error">${escape(errorText(error))}</p>`; }
}

async function verify(id) {
  const version = show(`${title('FAIRNESS','Verifying round')}<div class="empty">Recomputing the recorded draw…</div>`);
  try {
    const proof = await api('/rounds/verify',{id,mode:'sandbox'});
    if (version!==viewVersion) return;
    dialogBody.innerHTML = `${title('FAIRNESS',proof.verified?'Round verified':'Verification mismatch')}
      <div class="detail-box">${[['Round ID',proof.id],['Ruleset',proof.ruleset],['Server commitment',proof.commitment],['Revealed server seed',proof.serverSeed],['Client seed',proof.clientSeed],['Selection',proof.selection],['Outcome',JSON.stringify(proof.outcome.result)]].map(([label,value])=>detail(label,`<code>${escape(value)}</code>`)).join('')}</div>
      <button class="button secondary" data-action="history">Back to history</button>`;
  } catch (error) { if (version===viewVersion) dialogBody.innerHTML = `${title('FAIRNESS','Could not verify round')}<p class="notice error">${escape(errorText(error))}</p>`; }
}

async function authenticate() {
  try { session = await api('/me'); }
  catch (error) { session = null; throw error; }
  finally { renderSession(); }
}

function showSessionUnavailable(confirmed = false) {
  show(`${title('VOLTA ACCOUNT',confirmed ? 'Email confirmed' : 'Account unavailable', 'VOLTA could not load your account right now. Reload to try again, or sign out.')}
    <div class="dialog-links"><button class="button primary" data-action="reload">Reload</button><button class="button subtle" data-action="logout">Sign out</button></div>`);
}

async function actionUpi(option, button) {
  const mode = button.dataset.mode || upiViewMode;
  if (option === 'verify') {
    const version = viewVersion;
    button.disabled = true;
    try {
      const order = await api(`/payments/upi/orders/${button.dataset.order}/verify`, {});
      if (version !== viewVersion) return;
      if (upiOrder?.id === order.id && !['created', 'pending'].includes(order.status)) upiOrder = null;
      await showWallet(mode);
      if (version + 1 === viewVersion) notice(dialogBody.querySelector('[data-notice]'), order.status === 'paid' ? 'Payment confirmed by the provider and recorded in your INR wallet.' : `Payment status: ${human(order.status)}.`, order.status === 'paid' ? 'info' : 'error');
    } catch (error) {
      if (version === viewVersion) notice(dialogBody.querySelector('[data-notice]'), errorText(error));
    } finally { button.disabled = false; }
    return;
  }
  if (option === 'refund') {
    const order = upiWallet?.orders?.find(item => item.id === button.dataset.order);
    if (!order) { notice(dialogBody.querySelector('[data-notice]'), 'That paid order is no longer available for a refund request.'); return; }
    return showUpiRefund(order, mode);
  }
  if (option === 'receipt') return showUpiReceipt(button.dataset.order, mode);
}

async function action(value, button) {
  const [name, option] = value.split(':');
  if (['login','signup','recover'].includes(name)) return showAuth(name);
  if (name==='login-game') return showAuth('login',`game:${current.game.id}`);
  if (name==='close') return panel.close();
  if (name==='reload') return location.reload();
  if (name==='status') return showStatus();
  if (name==='fairness') return showFairness();
  if (name==='wallet') return showWallet(option);
  if (name==='banking') return showBanking();
  if (name==='upi') return actionUpi(option, button);
  if (name==='bank' && bankingView) {
    const account = bankingView.data.accounts.find(item=>item.id===button.dataset.bankId);
    if (option==='verify') {
      const version = viewVersion;
      button.disabled=true;
      try {
        await api('/banking',{action:'verify',...bankData(button)});
        if (version!==viewVersion) return;
        await showBanking();
        if (version+1===viewVersion) notice(dialogBody.querySelector('[data-notice]'),'Verification request recorded. No provider has received it.','info');
      } catch(error) { if(version===viewVersion) notice(dialogBody.querySelector('[data-notice]'),errorText(error)); }
      finally { button.disabled=false; }
    } else {
      bankingView.editor=option==='cancel'?null:{account,method:account?.method ?? (option==='upi'?'upi':'bank'),remove:option==='remove'};
      renderBanking();
      dialogBody.querySelector('.bank-form input:not([type="hidden"]), .bank-form button')?.focus();
    }
    return;
  }
  if (name==='history') return showHistory();
  if (name==='game') return showGame(option);
  if (name==='verify') return verify(option);
  if (name==='payment') return showPayment(option);
  if (name==='logout') { try { await logout(); session=null; bankingView=null; renderSession(); if (panel.open) panel.close(); } catch (error) { show(`${title('ACCOUNT','Could not log out')}<p class="notice error">${escape(errorText(error))}</p>`); } return; }
  if (name==='grant') {
    button.disabled = true;
    try { const result = await api('/wallet/sandbox-grant',{}); await showWallet(); notice(dialogBody.querySelector('[data-notice]'),result.added?'Sandbox funds recorded in your ledger.':'This account already claimed its sandbox allocation.','info'); }
    catch (error) { notice(dialogBody.querySelector('[data-notice]'),errorText(error)); }
    finally { button.disabled=false; }
    return;
  }
  if (name==='menu') { const open = document.body.classList.toggle('menu-open'); button.setAttribute('aria-expanded',String(open)); return; }
  if (name==='filter'||name==='originals'||name==='lobby') {
    category = name==='filter'?option:'All games';
    if (name!=='filter') search.value='';
    renderGames();
    document.body.classList.remove('menu-open');
    document.querySelector('.mobile-menu').setAttribute('aria-expanded','false');
    if (name==='lobby') window.scrollTo({top:0,behavior:'smooth'});
    else if (!button.closest('.filters')) document.querySelector('#games').scrollIntoView({behavior:'smooth'});
  }
}

app.addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (button && !button.disabled) action(button.dataset.action,button);
  if (event.target===panel) panel.close();
});
panel.addEventListener('close',()=>{viewVersion++; bankingView=null; dialogBody.replaceChildren();});
search.addEventListener('input',renderGames);
search.addEventListener('keydown',event=>{if(event.key==='Enter') document.querySelector('#games').scrollIntoView({behavior:'smooth'});});
document.addEventListener('keydown',event=>{if(event.key==='/'&&!panel.open&&!event.target.closest('input,textarea,select,[contenteditable]')){event.preventDefault();search.focus();}});

app.addEventListener('submit', async event => {
  const form = event.target;
  if (!['auth-form','payment-form','game-form','upi-order-form','upi-refund-form'].includes(form.id)&&!form.dataset.bankForm) return;
  event.preventDefault();
  const button = form.querySelector('button[type="submit"],button:not([type])');
  const target = dialogBody.querySelector('[data-notice]');
  const values = Object.fromEntries(new FormData(form));
  const version = viewVersion;
  button.disabled = true;
  notice(target,'');
  try {
    if (form.id==='auth-form') {
      const {kind,next} = form.dataset;
      if (kind==='signup') {
        const account = await signup(values.email,values.password);
        if (!account.confirmedAt) { notice(target,'If registration was accepted, check your inbox to confirm your email.','info'); return; }
      } else if (kind==='recover') { await requestPasswordRecovery(values.email); notice(target,'If the account exists, a recovery email has been requested.','info'); return; }
      else if (kind==='reset') { await updateUser({password:values.password}); }
      else if (kind==='invite' && inviteToken) {
        const account = await acceptInvite(inviteToken,values.password);
        inviteToken=null;
        await login(account.email,values.password);
      }
      else await login(values.email,values.password);
      try { await authenticate(); }
      catch (error) {
        if (version!==viewVersion) return;
        if (clientRejected(error)) throw new Error('Your sign-in was not accepted. Log in again on this site.');
        showSessionUnavailable();
        return;
      }
      if (version!==viewVersion) return;
      if (next) await action(next,button); else panel.close();
    } else if (form.dataset.bankForm) {
      const editor=bankingView.editor;
      await api('/banking',{...values,action:editor.remove?'remove':editor.account?'edit':'add',id:editor.account?.id,revision:editor.account?.revision});
      form.reset();
      if (version!==viewVersion) return;
      await showBanking();
      if (version+1===viewVersion) notice(dialogBody.querySelector('[data-notice]'),'Bank account updated.','info');
    } else if (form.id==='upi-order-form') {
      const mode = form.dataset.mode;
      const signature = JSON.stringify([mode,values.amount,values.channel,values.phone]);
      if (upiAttempt?.signature!==signature) upiAttempt={signature,key:crypto.randomUUID()};
      const order = await api('/payments/upi/orders',{mode,amount:values.amount,channel:values.channel,phone:values.phone||undefined,requestKey:upiAttempt.key});
      upiAttempt=null;
      upiOrder=order;
      if (version!==viewVersion) return;
      await showWallet(mode);
      if (version+1===viewVersion) notice(dialogBody.querySelector('[data-notice]'),order.qrImage?'UPI QR created. Scan and pay in a UPI app, then verify payment status.':order.upiIntent?'UPI intent created. Complete the payment in a UPI app, then verify payment status.':'Payment order created. Complete the UPI payment, then verify payment status.','info');
    } else if (form.id==='upi-refund-form') {
      const refund = await api(`/payments/upi/orders/${form.dataset.order}/refund-requests`,{reason:values.reason,requestKey:form.dataset.key});
      if (version!==viewVersion) return;
      await showWallet(form.dataset.mode);
      if (version+1===viewVersion) notice(dialogBody.querySelector('[data-notice]'),`Refund request ${refund.id} submitted for admin review. Refunds return only to the original UPI payment method.`,'info');
    } else if (form.id==='payment-form') {
      const kind = form.dataset.kind;
      const amount = cents(values.amount);
      const {min, max} = paymentLimits[kind];
      if (kind==='deposit' && amount<min) throw new Error(`The minimum deposit is ${money(min)}.`);
      if (kind==='deposit' && amount>max) throw new Error(`The maximum deposit is ${money(max)}.`);
      const signature = JSON.stringify([kind,amount,values.destination]);
      if (paymentAttempt?.signature!==signature) paymentAttempt={signature,key:crypto.randomUUID()};
      const response = await api(`/payments/${kind}`,{mode:'sandbox',amount,destination:values.destination,requestKey:paymentAttempt.key});
      paymentAttempt=null;
      if (version!==viewVersion) return;
      await showWallet();
      notice(dialogBody.querySelector('[data-notice]'),`Request ${response.id} · ${human(response.status)}.`, 'info');
    } else {
      current.input=values;
      const result = await api('/rounds/settle',{mode:'sandbox',id:current.proof.id,stake:cents(values.amount),selection:values.selection,clientSeed:values.clientSeed});
      if (version!==viewVersion) return;
      current.result=result;
      drawGame();
    }
  } catch (error) { notice(target,form.id==='auth-form'?authErrorText(error):errorText(error)); }
  finally { button.disabled=false; }
});

renderSession();
renderGames();
api('/status').then(result=>{
  status=result;
  if (result.sandboxEnabled) document.querySelector('#environment-badge').innerHTML='<i></i> Isolated test environment';
}).catch(()=>{});
try {
  const callback = await processAuthCallback();
  if (callback?.user || await getUser()) {
    try { await authenticate(); }
    catch (error) {
      if (clientRejected(error) && callback?.type==='confirmation') {
        showAuth('login');
        notice(dialogBody.querySelector('[data-notice]'),'Email confirmed. Log in to finish signing in on this site.','info');
      } else if (!clientRejected(error)) showSessionUnavailable(callback?.type==='confirmation');
    }
  }
  if (callback?.type==='confirmation' && session) {
    show(`${title('VOLTA ACCOUNT','Email confirmed','You’re signed in to VOLTA.')}<button class="button primary" data-action="close">Back to the lobby</button>`);
  }
  if (callback?.type==='recovery') showAuth('reset');
  if (callback?.type==='invite' && callback.token) {inviteToken=callback.token;showAuth('invite');}
} catch (error) {
  if (await getUser()) await authenticate().catch(()=>{});
  showAuth('login');
  notice(dialogBody.querySelector('[data-notice]'),authErrorText(error));
}
