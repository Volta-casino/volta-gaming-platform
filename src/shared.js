import './style.css';
import { Activity, ArrowDownLeft, ArrowLeft, ArrowRight, ArrowUpRight, BadgeCheck, ChevronDown, ChevronRight, CircleHelp, Clock3, Coins, Crosshair, Dices, Flame, Gamepad2, Gauge, Grid2X2, History, LockKeyhole, Menu, Search, ShieldCheck, Sparkles, Wallet, X, Zap } from 'lucide-static';
import { formatAmount, toMinorUnits } from './wallet-policy.js';

const icons = {Activity, ArrowDownLeft, ArrowLeft, ArrowRight, ArrowUpRight, BadgeCheck, ChevronDown, ChevronRight, CircleHelp, Clock3, Coins, Crosshair, Dices, Flame, Gamepad2, Gauge, Grid2X2, History, LockKeyhole, Menu, Search, ShieldCheck, Sparkles, Wallet, X, Zap};
export const icon = (name, css = '') => (icons[name] ?? '').replace('<svg', '<svg aria-hidden="true"').replace('class="lucide', `class="${css ? `${css} ` : ''}lucide`);
export const brand = `<span class="logo-mark"><img src="/img/volta.svg" alt=""></span><span class="wordmark">VOLTA<span>.</span></span>`;
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, character => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[character]));
export const money = formatAmount;
export const date = (value) => value ? new Intl.DateTimeFormat('en-US', {dateStyle:'medium',timeStyle:'short'}).format(new Date(value)) : '—';
export const human = (value) => String(value ?? '').replaceAll('_', ' ');
export const image = (name) => `/img/${name}.jpg`;
export const errorText = (error) => error?.message || 'Something went wrong. Please try again.';
export const clientRejected = (error) => Number.isInteger(error?.status) && error.status >= 400 && error.status < 500;

export const cents = toMinorUnits;

export async function api(path, body) {
  const response = await fetch(`/api${path}`, body === undefined ? {credentials:'same-origin'} : {
    method:'POST', credentials:'same-origin', headers:{'content-type':'application/json'}, body:JSON.stringify(body),
  });
  let data;
  try { data = await response.json(); } catch { throw new Error('The VOLTA service is unavailable. Please try again.'); }
  if (!response.ok) throw Object.assign(new Error(data.error ?? 'The operation could not be completed.'), {status:response.status});
  return data;
}

export function notice(element, message, tone = 'error') {
  if (!element) return;
  element.hidden = !message;
  element.className = `notice ${tone}`;
  element.textContent = message;
}
