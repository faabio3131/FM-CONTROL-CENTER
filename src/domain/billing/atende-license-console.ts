/** Browser-safe, minimal operator projection. No raw commands, credentials,
 * provider identities, payment bodies or customer personal data cross this DTO. */
export interface AtendeLicenseConsolePage<T> { readonly items: readonly T[]; readonly limit: 50; readonly truncated: boolean; }
export interface AtendeConsoleSource { readonly id: string; readonly status: string; }
export interface AtendeConsoleSubscription { readonly id: string; readonly planCode: string; readonly status: string; readonly localTenantId: string | null; }
export interface AtendeConsoleInvoice {
  readonly id: string; readonly subscriptionId: string; readonly planCode: string; readonly status: string;
  readonly amountMinor: number; readonly currency: 'BRL'; readonly periodEnd: string | null;
}
export interface AtendeConsolePlan {
  readonly id: string; readonly commercialPlanCode: string; readonly billingInterval: 'monthly' | 'yearly';
  readonly amountMinor: number; readonly currency: 'BRL'; readonly status: string;
}
export interface AtendeConsoleBinding {
  readonly id: string; readonly generation: number; readonly sourceId: string; readonly subscriptionId: string;
  readonly localTenantId: string; readonly status: 'active' | 'revoked'; readonly createdAt: string;
}
export interface AtendeConsoleMapping {
  readonly id: string; readonly sourceId: string; readonly commercialPlanCode: string;
  readonly mappingRevision: number; readonly offerRevision: number; readonly planCode: 'BASIC' | 'STANDARD' | 'PRO' | 'PREMIUM';
  readonly catalogVersion: string; readonly catalogSha256: string; readonly createdAt: string;
}
export interface AtendeConsoleContract {
  readonly id: string; readonly sourceId: string; readonly subscriptionId: string; readonly invoiceId: string;
  readonly writeBindingId: string; readonly bindingGeneration: number; readonly mappingId: string;
  readonly periodStart: string; readonly periodEnd: string; readonly createdAt: string;
}
export interface AtendeConsoleEvidence {
  readonly id: string; readonly contractId: string; readonly invoiceId: string;
  readonly state: 'observing' | 'recorded';
  readonly outcome: 'settled_verified' | 'unpaid_verified' | 'reversed_verified' | 'needs_attention';
  readonly startedAt: string; readonly observedAt: string | null; readonly expiresAt: string | null;
  readonly freshAtSnapshot: boolean;
}
export type AtendeConsoleDeliveryState = 'pending' | 'leased' | 'uncertain' | 'applied' | 'needs_attention';
export interface AtendeConsoleOutbox {
  readonly id: string; readonly contractId: string; readonly subscriptionId: string; readonly invoiceId: string;
  readonly commandId: string; readonly licenseId: string; readonly state: AtendeConsoleDeliveryState;
  readonly attempts: number; readonly createdAt: string; readonly updatedAt: string; readonly leaseUntil: string | null;
  readonly lastError: string | null;
  readonly receipt: { readonly kind: 'historical_ack' | 'not_observed' | 'invalid'; readonly appliedAt: string | null; readonly revision: 1 | null };
}
export interface AtendeLicenseConsoleStatus {
  readonly schema: 'fmcc.atendevendeia-license-console.v1';
  readonly productId: string; readonly productActive: boolean; readonly asOf: string;
  readonly availability: { readonly operationsEnabled: boolean; readonly paymentReadbackEnabled: boolean; readonly deliveryEnabled: boolean };
  readonly sources: AtendeLicenseConsolePage<AtendeConsoleSource>;
  readonly subscriptions: AtendeLicenseConsolePage<AtendeConsoleSubscription>;
  readonly invoices: AtendeLicenseConsolePage<AtendeConsoleInvoice>;
  readonly plans: AtendeLicenseConsolePage<AtendeConsolePlan>;
  readonly bindings: AtendeLicenseConsolePage<AtendeConsoleBinding>;
  readonly mappings: AtendeLicenseConsolePage<AtendeConsoleMapping>;
  readonly contracts: AtendeLicenseConsolePage<AtendeConsoleContract>;
  /** Only the latest persisted observation of each displayed contract. */
  readonly evidence: AtendeLicenseConsolePage<AtendeConsoleEvidence>;
  readonly outboxes: AtendeLicenseConsolePage<AtendeConsoleOutbox>;
  /** Exact database totals, distinct from the bounded recent-item list. */
  readonly deliveryTotals: Readonly<Record<AtendeConsoleDeliveryState, number>>;
  /** A local queue or historical ACK does not attest a currently valid right. */
  readonly currentEntitlement: 'not_observed';
}
