import type { StepUpProof } from "@/application/security/password-step-up";
import { requirePermission, type TenantContext } from "@/domain/security/tenant-context";
import {
  ATENDE_LICENSE_PRODUCT_CODE, ATENDE_LICENSE_RECEIPT_SCHEMA,
  canonicalLicenseJson, isAtendeLicenseUuid,
  type AtendeLicenseResult,
} from "@/domain/billing/atende-license-contract";
import type { PostgresAtendeLicenseSourceRepository } from "@/infrastructure/billing/postgres-atende-license-source-repository";
import type { AtendeLicenseBindingTarget } from "@/infrastructure/integration/atende-license-transport";

export interface AtendeLicenseDeliveryPort {
  apply(target: AtendeLicenseBindingTarget, rawBody: Buffer): Promise<AtendeLicenseResult>;
  receipt(target: AtendeLicenseBindingTarget, rawBody: Buffer): Promise<AtendeLicenseResult>;
}
type DeliveryRepository = Pick<PostgresAtendeLicenseSourceRepository,
  "recordOperatorRequest" | "claimPending" | "loadForDispatch" | "loadForReceipt" | "markUncertain" | "completeApplied" | "reconcileReceipt">;

export class AtendeLicenseDispatchDenied extends Error {
  constructor() { super("billing.atende_license_dispatch_denied"); }
}

/** A single explicit operation. Uncertain deliveries are reconciled by their
 * durable command identity; there is no timer, blind retry or replacement ID. */
export class AtendeLicenseDispatcher {
  constructor(private readonly repository: DeliveryRepository, private readonly transport: AtendeLicenseDeliveryPort,
    private readonly options: { clock?: () => Date; enabled?: () => boolean } = {}) {}

  private now() { return this.options.clock?.() ?? new Date(); }
  private authorize(context: TenantContext, proof: StepUpProof, productId: string, outboxId: string) {
    requirePermission(context, "billing:write");
    const age = this.now().getTime() - proof.verifiedAt.getTime();
    if (!(this.options.enabled?.() ?? process.env.FMCC_ATENDE_LICENSE_DISPATCH_ENABLED === "true") ||
      !process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID || context.tenantId !== process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID ||
      !["owner", "admin"].includes(context.role) || !context.userId.trim() || !context.correlationId.trim() ||
      proof.userId !== context.userId || !Number.isFinite(age) || age < 0 || age > 300_000 ||
      !isAtendeLicenseUuid(productId) || !isAtendeLicenseUuid(outboxId)) throw new AtendeLicenseDispatchDenied();
  }

  async processOne(context: TenantContext, proof: StepUpProof, input: { productId: string; outboxId: string }) {
    this.authorize(context, proof, input.productId, input.outboxId);
    await this.repository.recordOperatorRequest(context, input, "dispatch", this.now());
    this.authorize(context, proof, input.productId, input.outboxId);
    const [claim] = await this.repository.claimPending(context.tenantId, 1, this.now(), 60_000, input);
    if (!claim) return { state: "idle" as const, outboxId: input.outboxId };
    try {
      const item = await this.repository.loadForDispatch(context.tenantId, claim, this.now());
      if (!item || item.command.scope.command_product_id !== input.productId || item.outboxId !== input.outboxId) {
        const recorded = await this.repository.markUncertain(context.tenantId, claim, "dispatch_preconditions_unavailable", this.now());
        return { ...recorded, outboxId: input.outboxId };
      }
      this.authorize(context, proof, input.productId, input.outboxId);
      const target = { tenantId: context.tenantId, productId: input.productId,
        sourceId: item.command.scope.command_source_id, subscriptionId: item.command.scope.subscription_id, ...item.target };
      const result = await this.transport.apply(target, item.rawBody);
      const recorded = await this.repository.completeApplied(context.tenantId, claim, result, this.now());
      return { ...recorded, outboxId: item.outboxId };
    } catch {
      // An exception can follow the consumer's atomic commit. Persist ambiguity
      // before returning; a later receipt request uses this same command/hash.
      const recorded = await this.repository.markUncertain(context.tenantId, claim, "delivery_response_unavailable", this.now());
      return { ...recorded, outboxId: input.outboxId };
    }
  }

  async reconcile(context: TenantContext, proof: StepUpProof, input: { productId: string; outboxId: string }) {
    this.authorize(context, proof, input.productId, input.outboxId);
    await this.repository.recordOperatorRequest(context, input, "receipt", this.now());
    this.authorize(context, proof, input.productId, input.outboxId);
    const item = await this.repository.loadForReceipt(context.tenantId, input.productId, input.outboxId, this.now());
    if (!item) throw new AtendeLicenseDispatchDenied();
    const query = {
      schema_version: ATENDE_LICENSE_RECEIPT_SCHEMA, product_code: ATENDE_LICENSE_PRODUCT_CODE,
      command_id: item.command.command_id, body_sha256: item.bodySha256,
      scope: item.receiptScope,
    };
    const target = { tenantId: context.tenantId, productId: input.productId,
      sourceId: item.command.scope.command_source_id, subscriptionId: item.command.scope.subscription_id, ...item.target };
    this.authorize(context, proof, input.productId, input.outboxId);
    const result = await this.transport.receipt(target, Buffer.from(canonicalLicenseJson(query), "utf8"));
    return { ...await this.repository.reconcileReceipt(context.tenantId, input.outboxId, result, this.now()), outboxId: input.outboxId };
  }
}
