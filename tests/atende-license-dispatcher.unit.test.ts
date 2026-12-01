import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/atende-license-contract-v1.json";
import { AtendeLicenseDispatcher, type AtendeLicenseDeliveryPort } from "@/application/billing/atende-license-dispatcher";
import { canonicalLicenseJson, parseAtendeLicenseApply, validateAtendeLicenseResult } from "@/domain/billing/atende-license-contract";
import type { TenantContext } from "@/domain/security/tenant-context";

const command = parseAtendeLicenseApply(Buffer.from(fixture.apply_wire));
const at = new Date("2026-11-30T12:00:01.000Z");
const context: TenantContext = { tenantId: command.scope.command_tenant_id, userId: "c04-owner", role: "owner", correlationId: "c04-dispatch" };
const proof = { userId: context.userId, verifiedAt: at };
const selected = { productId: command.scope.command_product_id, outboxId: "00000000-0000-4000-8000-000000000099" };
function setup() {
  const claim = { outboxId: selected.outboxId, claimToken: "lease-token", leaseUntil: new Date(at.getTime() + 60_000) };
  const item = { outboxId: selected.outboxId, commandId: command.command_id, licenseId: command.license_id,
    bodySha256: fixture.apply_sha256, rawBody: Buffer.from(fixture.apply_wire), command, receiptScope: command.scope,
    target: { origin: "https://atende.example", keyId: "native-write-key", secretRef: "file:fmcc-atendevendeia-license-write-binding", configurationVersion: "c".repeat(64) } };
  const repository = { recordOperatorRequest: vi.fn(async () => undefined), claimPending: vi.fn(async () => [claim]), loadForDispatch: vi.fn(async () => item),
    loadForReceipt: vi.fn(async () => item), markUncertain: vi.fn(async () => ({ state: "uncertain" as const, recorded: true })),
    completeApplied: vi.fn(async () => ({ state: "applied" as const, recorded: true })),
    reconcileReceipt: vi.fn(async () => ({ state: "applied" as const, recorded: true })) };
  const result = validateAtendeLicenseResult(fixture.result);
  const transport = { apply: vi.fn<AtendeLicenseDeliveryPort["apply"]>().mockResolvedValue(result), receipt: vi.fn<AtendeLicenseDeliveryPort["receipt"]>().mockResolvedValue(result) } satisfies AtendeLicenseDeliveryPort;
  const dispatcher = new AtendeLicenseDispatcher(repository as unknown as ConstructorParameters<typeof AtendeLicenseDispatcher>[0], transport, { clock: () => at });
  return { repository, transport, dispatcher, item, claim, result };
}
beforeEach(() => { vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", context.tenantId); vi.stubEnv("FMCC_ATENDE_LICENSE_DISPATCH_ENABLED", "true"); });
afterEach(() => vi.unstubAllEnvs());

describe("governed native license dispatch and ambiguity", () => {
  it("requires enabled corporate billing authority and a fresh matching step-up before claiming", async () => {
    const f = setup();
    vi.stubEnv("FMCC_ATENDE_LICENSE_DISPATCH_ENABLED", "false");
    await expect(f.dispatcher.processOne(context, proof, selected)).rejects.toThrow();
    vi.stubEnv("FMCC_ATENDE_LICENSE_DISPATCH_ENABLED", "true");
    for (const bad of [{ ...context, tenantId: "foreign" }, { ...context, role: "viewer" as const }]) {
      await expect(f.dispatcher.processOne(bad, proof, selected)).rejects.toThrow();
    }
    await expect(f.dispatcher.processOne(context, { ...proof, verifiedAt: new Date(at.getTime() - 300_001) }, selected)).rejects.toThrow();
    expect(f.repository.recordOperatorRequest).not.toHaveBeenCalled();
    expect(f.repository.claimPending).not.toHaveBeenCalled(); expect(f.transport.apply).not.toHaveBeenCalled();
  });
  it("claims only the selected outbox and transmits its immutable stored bytes", async () => {
    const f = setup();
    expect(await f.dispatcher.processOne(context, proof, selected)).toEqual({ state: "applied", recorded: true, outboxId: selected.outboxId });
    expect(f.repository.recordOperatorRequest).toHaveBeenCalledExactlyOnceWith(context, selected, "dispatch", at);
    expect(f.repository.recordOperatorRequest.mock.invocationCallOrder[0]).toBeLessThan(f.repository.claimPending.mock.invocationCallOrder[0]);
    expect(f.repository.claimPending).toHaveBeenCalledExactlyOnceWith(context.tenantId, 1, at, 60_000, selected);
    expect(f.transport.apply.mock.calls[0][1]).toBe(f.item.rawBody);
    expect(f.repository.completeApplied).toHaveBeenCalledExactlyOnceWith(context.tenantId, f.claim, f.result, at);
  });
  it("makes no transmission when the durable queue has no pending claim", async () => {
    const f = setup(); f.repository.claimPending.mockResolvedValue([]);
    expect(await f.dispatcher.processOne(context, proof, selected)).toEqual({ state: "idle", outboxId: selected.outboxId });
    expect(f.transport.apply).not.toHaveBeenCalled();
  });
  it("records lost response as uncertain and later reconciles the same command/hash without another apply", async () => {
    const f = setup(); f.transport.apply.mockRejectedValueOnce(new Error("synthetic response lost after remote commit"));
    expect((await f.dispatcher.processOne(context, proof, selected)).state).toBe("uncertain");
    expect(f.repository.completeApplied).not.toHaveBeenCalled();
    expect(f.repository.markUncertain).toHaveBeenCalledWith(context.tenantId, f.claim, "delivery_response_unavailable", at);
    expect((await f.dispatcher.reconcile(context, proof, selected)).state).toBe("applied");
    expect(f.repository.recordOperatorRequest).toHaveBeenLastCalledWith(context, selected, "receipt", at);
    expect(f.repository.recordOperatorRequest.mock.invocationCallOrder[1]).toBeLessThan(f.transport.receipt.mock.invocationCallOrder[0]);
    expect(f.transport.apply).toHaveBeenCalledTimes(1);
    const query = JSON.parse(f.transport.receipt.mock.calls[0][1].toString());
    expect(query.command_id).toBe(command.command_id); expect(query.body_sha256).toBe(fixture.apply_sha256);
    expect(canonicalLicenseJson(query)).toBe(f.transport.receipt.mock.calls[0][1].toString());
  });
  it("keeps a missing receipt uncertain and never creates a replacement operation", async () => {
    const f = setup(); const missing = { ...f.result, result: "NOT_FOUND" as const, receipt: null, current: null };
    f.transport.receipt.mockResolvedValueOnce(missing);
    f.repository.reconcileReceipt.mockResolvedValueOnce({ state: "uncertain", recorded: true } as never);
    expect((await f.dispatcher.reconcile(context, proof, selected)).state).toBe("uncertain");
    expect(f.repository.reconcileReceipt).toHaveBeenCalledWith(context.tenantId, selected.outboxId, missing, at);
    expect(f.repository.claimPending).not.toHaveBeenCalled(); expect(f.transport.apply).not.toHaveBeenCalled();
  });
  it("does not turn a late ACK or drift into an applied state when the repository rejects completion", async () => {
    const f = setup();
    f.repository.completeApplied.mockResolvedValueOnce({ state: "needs_attention", recorded: false } as never);
    expect(await f.dispatcher.processOne(context, proof, selected)).toEqual({ state: "needs_attention", recorded: false, outboxId: selected.outboxId });
  });
  it.each(["processOne", "reconcile"] as const)("does not claim or contact the consumer when %s cannot persist the human request", async method => {
    const f = setup(); f.repository.recordOperatorRequest.mockRejectedValueOnce(new Error("synthetic audit unavailable"));
    await expect(f.dispatcher[method](context, proof, selected)).rejects.toThrow("synthetic audit unavailable");
    expect(f.repository.claimPending).not.toHaveBeenCalled(); expect(f.repository.loadForReceipt).not.toHaveBeenCalled();
    expect(f.transport.apply).not.toHaveBeenCalled(); expect(f.transport.receipt).not.toHaveBeenCalled();
  });
  it("propagates an unrecorded outcome when persistence fails after the remote application", async () => {
    const f = setup();
    f.repository.completeApplied.mockRejectedValueOnce(new Error("synthetic database unavailable after commit"));
    f.repository.markUncertain.mockRejectedValueOnce(new Error("synthetic ambiguity persistence unavailable"));
    await expect(f.dispatcher.processOne(context, proof, selected)).rejects.toThrow("synthetic ambiguity persistence unavailable");
    expect(f.transport.apply).toHaveBeenCalledTimes(1);
    expect(f.repository.markUncertain).toHaveBeenCalledExactlyOnceWith(context.tenantId, f.claim, "delivery_response_unavailable", at);
  });
});
