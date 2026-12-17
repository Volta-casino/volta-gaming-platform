import { and, desc, eq, ne, or } from 'drizzle-orm';
import { journal, payments, wallets } from '../db/schema.ts';
import { fail, type Mode } from './engine.ts';
import { gatewayConfigured, handleWebhook, requestPayment } from './payments.ts';
import type { Principal } from './security.ts';
import { paymentView, scope } from './store.ts';

export interface PaymentPartner {
  readonly id: string;
  readonly environment: 'sandbox' | 'production';
  readonly currency: 'USD' | 'INR';
  available(): boolean;
  createCollection(actor: Principal, mode: Mode, input: Record<string, unknown>): Promise<unknown>;
  acceptWebhook(raw: Buffer, timestamp: unknown, signature: unknown): Promise<unknown>;
}

const legacyGateway: PaymentPartner = {
  id:'legacy-sandbox', environment:'sandbox', currency:'USD', available:gatewayConfigured,
  createCollection:(actor, mode, input) => requestPayment(actor, mode, 'deposit', input),
  acceptWebhook:handleWebhook,
};

export function paymentPartner(id: unknown): PaymentPartner {
  if (id !== legacyGateway.id) return fail(404, 'Payment provider is not enabled.');
  return legacyGateway;
}

export function providerStatus() {
  return {liveEnabled:false, primaryCurrency:'INR', integrations:[{
    id:legacyGateway.id, environment:legacyGateway.environment, currency:legacyGateway.currency, configured:legacyGateway.available(),
  }]};
}

export const ledgerUnit = (mode: Mode) => mode === 'live' ? 'INR' : 'test_units';

export function orderHistory(actor: Principal, mode: Mode, id?: string) {
  return scope(actor, 'player', async tx => {
    const rows = await tx.select().from(payments).where(and(eq(payments.mode, mode), eq(payments.userId, actor.id),
      id ? and(eq(payments.id,id), eq(payments.kind,'deposit')) : undefined)).orderBy(desc(payments.createdAt),desc(payments.id)).limit(id ? 1 : 75);
    if (id) return rows.length ? paymentView(rows[0]) : fail(404, 'Payment order not found.');
    return {mode, payments:rows.map(paymentView)};
  });
}

export function ledgerActivity(actor: Principal, mode: Mode, admin = false, reference?: string) {
  return scope(actor, admin ? 'staff' : 'player', async tx => {
    const entries = await tx.select().from(journal).where(and(eq(journal.mode,mode), admin ? undefined : eq(journal.userId,actor.id),
      reference ? or(eq(journal.reference,reference),eq(journal.reference,`${reference}:settled`),eq(journal.reference,`${reference}:hold`),eq(journal.reference,`${reference}:release`)) : undefined))
      .orderBy(desc(journal.createdAt),desc(journal.id)).limit(75);
    const owners = [...new Set(entries.map(entry => entry.userId))];
    const reconciliation = admin ? await tx.select().from(payments).where(and(eq(payments.mode,mode),
      or(eq(payments.status,'requested'),eq(payments.status,'approved'),eq(payments.status,'pending')), reference ? eq(payments.userId, reference) : undefined))
      .orderBy(desc(payments.updatedAt),desc(payments.id)).limit(25) : [];
    const balances = admin && owners.length ? await tx.select().from(wallets).where(and(eq(wallets.mode,mode),
      or(...owners.map(owner => eq(wallets.userId,owner))),or(ne(wallets.available,0),ne(wallets.pending,0)))) : [];
    return {mode, unit:ledgerUnit(mode), entries, ...(admin ? {wallets:balances, pending:reconciliation.map(paymentView), providers:providerStatus()} : {})};
  });
}
