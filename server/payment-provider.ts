export const sandboxProvider = 'sandbox';
export const providerWebhookPath = /^\/api\/payments\/webhooks\/sandbox\/?$/;

export type ProviderState = 'pending' | 'succeeded' | 'failed';
export type PartnerOperation = 'upi_collection' | 'bank_collection' | 'payout' | 'refund';
export type Paise = number;

export interface AuthorizedPartner {
  readonly id: string;
  readonly currency: 'INR';
  submit(request: {reference:string; operation:PartnerOperation; amountPaise:Paise;
    destinationToken?:string; originalProviderId?:string}): Promise<{providerId:string}>;
  verify(reference: string): Promise<{reference:string; providerId:string; operation:PartnerOperation;
    amountPaise:Paise; currency:'INR'; status:ProviderState}>;
  verifyWebhook(raw: Uint8Array, headers: Headers): Promise<{eventId:string; reference:string}>;
  settlementPage(cursor?: string): Promise<{entries:readonly {providerId:string; settlementId:string;
    grossPaise:Paise; feePaise:Paise; netPaise:Paise}[]; nextCursor?:string}>;
}
