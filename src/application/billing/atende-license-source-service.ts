import { createHash } from "node:crypto";
import type { StepUpProof } from "@/application/security/password-step-up";
import { requirePermission, type TenantContext } from "@/domain/security/tenant-context";
import { canonicalLicenseJson } from "@/domain/billing/atende-license-contract";

export class AtendeLicenseSourceDenied extends Error {
  constructor() { super("billing.atende_license_source_denied"); }
}
export class AtendeLicenseSourceConflict extends Error {
  constructor() { super("billing.atende_license_source_conflict"); }
}

export type AtendeLicenseIdentity = Readonly<{ productId: string }>;
export type AtendeWriteBindingInput = AtendeLicenseIdentity & Readonly<{
  sourceId: string; subscriptionId: string; generation: number; sourceRef: string;
}>;
export type AtendeWriteTarget = Readonly<{
  origin: string; keyId: string; secretRef: string; configurationVersion: string;
}>;
export type AtendePlanMappingInput = AtendeLicenseIdentity & Readonly<{
  sourceId: string; commercialPlanCode: string; mappingRevision: number; offerRevision: number;
  planCode: "BASIC" | "STANDARD" | "PRO" | "PREMIUM";
  catalogVersion: string; catalogSha256: string; sourceRef: string;
}>;
export type AtendeContractInput = AtendeLicenseIdentity & Readonly<{
  invoiceId: string; writeBindingId: string; mappingId: string;
  periodStart: string; periodEnd: string; sourceRef: string;
}>;
export type AtendeContractSelector = AtendeLicenseIdentity & Readonly<{ contractId: string }>;

/** Server-owned configuration ports. An HTTP request may select IDs but cannot
 * supply a destination, secret, catalog body or a trusted settlement outcome. */
export interface AtendeLicenseConfigurationPort {
  resolveWriteTarget(input: Readonly<{
    tenantId: string; productId: string; sourceId: string; subscriptionId: string;
  }>): Promise<AtendeWriteTarget | null>;
  verifyPublishedCatalog(input: Readonly<{
    tenantId: string; productId: string; sourceId: string; planCode: AtendePlanMappingInput["planCode"];
    catalogVersion: string; catalogSha256: string;
  }>): Promise<Readonly<{ canonicalCatalog: string }> | null>;
}

export type AtendePaymentOutcome = "settled_verified" | "unpaid_verified" | "reversed_verified" | "needs_attention";
export type AtendePaymentReadbackScope = Readonly<{
  tenantId: string; gatewayAccountId: string; provider: "asaas";
  environment: "sandbox" | "production"; secretRef: string;
}>;
export type AtendePaymentExpectation = Readonly<{
  paymentId: string; providerCustomerRef: string; invoiceId: string; amountMinor: number; currency: "BRL";
}>;
export interface AtendePaymentReadbackPort {
  read(scope: AtendePaymentReadbackScope, expected: AtendePaymentExpectation): Promise<AtendePaymentOutcome>;
}
export type AtendePaymentObservationResult = Readonly<{
  evidenceId: string; state: "observing" | "recorded"; outcome: AtendePaymentOutcome;
  observedAt: string | null; expiresAt: string | null; replayed: boolean;
}>;
export type AtendeObservationClaim = Readonly<{
  result: AtendePaymentObservationResult;
  request: Readonly<{ scope: AtendePaymentReadbackScope; expected: AtendePaymentExpectation }> | null;
}>;
export type AtendeFirstGrantResult = Readonly<{
  outboxId: string; commandId: string; licenseId: string; bodySha256: string;
  state: "pending" | "leased" | "uncertain" | "applied" | "needs_attention"; created: boolean;
}>;
export type AtendeLicenseRetryResult = Readonly<{
  outboxId: string; commandId: string; bodySha256: string;
  state: "pending" | "needs_attention"; requeued: boolean;
}>;

export interface AtendeLicenseSourceRepository {
  registerWriteBinding(context: TenantContext, input: AtendeWriteBindingInput, target: AtendeWriteTarget, at: Date): Promise<{ writeBindingId: string; generation: number; created: boolean }>;
  revokeWriteBinding(context: TenantContext, input: AtendeLicenseIdentity & { writeBindingId: string; expectedGeneration: number; sourceRef: string }, at: Date): Promise<{ writeBindingId: string; generation: number; status: "revoked" }>;
  registerPlanMapping(context: TenantContext, input: AtendePlanMappingInput, canonicalCatalog: string, at: Date): Promise<{ mappingId: string; mappingRevision: number; created: boolean }>;
  registerContract(context: TenantContext, input: AtendeContractInput, at: Date): Promise<{ contractId: string; created: boolean }>;
  beginObservation(context: TenantContext, input: AtendeContractSelector & { observationId: string }, at: Date): Promise<AtendeObservationClaim>;
  finishObservation(context: TenantContext, input: AtendeContractSelector & { evidenceId: string }, outcome: AtendePaymentOutcome, at: Date): Promise<AtendePaymentObservationResult>;
  prepareFirstGrant(context: TenantContext, input: AtendeContractSelector, at: Date): Promise<AtendeFirstGrantResult>;
  retrySameCommand(context: TenantContext, input: AtendeLicenseIdentity & { outboxId: string }, at: Date): Promise<AtendeLicenseRetryResult>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{3,127}$/;
const SHA = /^[a-f0-9]{64}$/;
const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
function assert(value: unknown): asserts value { if (!value) throw new AtendeLicenseSourceDenied(); }
function exact(value: object, keys: readonly string[]) { assert(Object.keys(value).sort().join("|") === [...keys].sort().join("|")); }
function scope(input: AtendeLicenseIdentity) { assert(UUID.test(input.productId)); }
function reference(value: string) { assert(REF.test(value)); }
function selector(input: AtendeContractSelector) { scope(input); assert(UUID.test(input.contractId)); }

/** Corporate human authorization is checked inside every mutation, even when
 * a caller bypasses an HTTP route. This service only builds the paid first-grant
 * branch; it does not define or prohibit other funding arrangements. */
export class AtendeLicenseSourceService {
  private readonly clock: () => Date;
  constructor(private readonly repository: AtendeLicenseSourceRepository, private readonly options: {
    configuration: AtendeLicenseConfigurationPort; readback: AtendePaymentReadbackPort;
    clock?: () => Date; readbackEnabled?: () => boolean;
  }) { this.clock = options.clock ?? (() => new Date()); }

  private authorize(context: TenantContext, proof: StepUpProof, at: Date) {
    requirePermission(context, "billing:write");
    const age = at.getTime() - proof.verifiedAt.getTime();
    assert(process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID && context.tenantId === process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID &&
      context.userId.trim() && context.correlationId.trim() && ["owner", "admin"].includes(context.role) &&
      proof.userId === context.userId && Number.isFinite(age) && age >= 0 && age <= 300_000);
  }

  async registerWriteBinding(context: TenantContext, proof: StepUpProof, input: AtendeWriteBindingInput) {
    const at = this.clock(); this.authorize(context, proof, at);
    exact(input, ["productId", "sourceId", "subscriptionId", "generation", "sourceRef"]); scope(input);
    assert(UUID.test(input.sourceId) && UUID.test(input.subscriptionId) && positive(input.generation)); reference(input.sourceRef);
    const target = await this.options.configuration.resolveWriteTarget({ tenantId: context.tenantId,
      productId: input.productId, sourceId: input.sourceId, subscriptionId: input.subscriptionId });
    assert(target);
    let url: URL; try { url = new URL(target.origin); } catch { throw new AtendeLicenseSourceDenied(); }
    assert(url.protocol === "https:" && url.origin === target.origin && !url.username && !url.password &&
      ID.test(target.keyId) && ID.test(target.configurationVersion) &&
      target.secretRef === "file:fmcc-atendevendeia-license-write-binding");
    this.authorize(context, proof, this.clock());
    return this.repository.registerWriteBinding(context, input, { origin: target.origin, keyId: target.keyId,
      secretRef: target.secretRef, configurationVersion: target.configurationVersion }, this.clock());
  }

  async revokeWriteBinding(context: TenantContext, proof: StepUpProof,
    input: AtendeLicenseIdentity & { writeBindingId: string; expectedGeneration: number; sourceRef: string }) {
    const at = this.clock(); this.authorize(context, proof, at);
    exact(input, ["productId", "writeBindingId", "expectedGeneration", "sourceRef"]); scope(input);
    assert(UUID.test(input.writeBindingId) && positive(input.expectedGeneration)); reference(input.sourceRef);
    return this.repository.revokeWriteBinding(context, input, at);
  }

  async registerPlanMapping(context: TenantContext, proof: StepUpProof, input: AtendePlanMappingInput) {
    const at = this.clock(); this.authorize(context, proof, at);
    exact(input, ["productId", "sourceId", "commercialPlanCode", "mappingRevision", "offerRevision", "planCode", "catalogVersion", "catalogSha256", "sourceRef"]);
    scope(input); reference(input.sourceRef);
    assert(UUID.test(input.sourceId) && /^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(input.commercialPlanCode) &&
      positive(input.mappingRevision) && positive(input.offerRevision) && ["BASIC", "STANDARD", "PRO", "PREMIUM"].includes(input.planCode) &&
      ID.test(input.catalogVersion) && SHA.test(input.catalogSha256));
    const published = await this.options.configuration.verifyPublishedCatalog({ tenantId: context.tenantId,
      productId: input.productId, sourceId: input.sourceId, planCode: input.planCode,
      catalogVersion: input.catalogVersion, catalogSha256: input.catalogSha256 });
    assert(published && Buffer.byteLength(published.canonicalCatalog, "utf8") <= 65_536 &&
      createHash("sha256").update(published.canonicalCatalog).digest("hex") === input.catalogSha256);
    let catalog: Record<string, unknown>;
    try { catalog = JSON.parse(published.canonicalCatalog) as Record<string, unknown>; } catch { throw new AtendeLicenseSourceDenied(); }
    const plans = catalog?.plans as Record<string, unknown> | undefined;
    assert(canonicalLicenseJson(catalog) === published.canonicalCatalog && catalog?.schema_version === "atendevendeia.plan-catalog.v1" && catalog.product_code === "ATENDEVENDEIA" &&
      catalog.version === input.catalogVersion && plans && typeof plans === "object" && Object.hasOwn(plans, input.planCode));
    this.authorize(context, proof, this.clock());
    return this.repository.registerPlanMapping(context, input, published.canonicalCatalog, this.clock());
  }

  async registerContract(context: TenantContext, proof: StepUpProof, input: AtendeContractInput) {
    const at = this.clock(); this.authorize(context, proof, at);
    exact(input, ["productId", "invoiceId", "writeBindingId", "mappingId", "periodStart", "periodEnd", "sourceRef"]);
    scope(input); reference(input.sourceRef);
    assert([input.invoiceId, input.writeBindingId, input.mappingId].every(value => UUID.test(value)) &&
      validDate(input.periodStart) && validDate(input.periodEnd) && Date.parse(input.periodStart) < Date.parse(input.periodEnd));
    return this.repository.registerContract(context, input, at);
  }

  async observePayment(context: TenantContext, proof: StepUpProof, input: AtendeContractSelector & { observationId: string }) {
    const at = this.clock(); this.authorize(context, proof, at);
    exact(input, ["productId", "contractId", "observationId"]); selector(input); assert(UUID.test(input.observationId));
    assert(this.options.readbackEnabled?.() ?? process.env.FMCC_ATENDEVENDEIA_PAYMENT_READBACK_ENABLED === "true");
    const claim = await this.repository.beginObservation(context, input, at);
    if (!claim.request) return claim.result;
    let outcome: AtendePaymentOutcome;
    try { outcome = await this.options.readback.read(claim.request.scope, claim.request.expected); }
    catch { outcome = "needs_attention"; }
    if (!["settled_verified", "unpaid_verified", "reversed_verified", "needs_attention"].includes(outcome)) outcome = "needs_attention";
    // Recording a failed/ambiguous observation must still invalidate earlier
    // evidence when a session or its step-up expires during network I/O.
    return this.repository.finishObservation(context, { productId: input.productId, contractId: input.contractId,
      evidenceId: claim.result.evidenceId }, outcome, this.clock());
  }

  async prepareFirstGrant(context: TenantContext, proof: StepUpProof, input: AtendeContractSelector) {
    const at = this.clock(); this.authorize(context, proof, at);
    exact(input, ["productId", "contractId"]); selector(input);
    return this.repository.prepareFirstGrant(context, input, at);
  }

  async retrySameCommand(context: TenantContext, proof: StepUpProof, input: AtendeLicenseIdentity & { outboxId: string }) {
    const at = this.clock(); this.authorize(context, proof, at);
    exact(input, ["productId", "outboxId"]); scope(input); assert(UUID.test(input.outboxId));
    return this.repository.retrySameCommand(context, input, at);
  }
}
