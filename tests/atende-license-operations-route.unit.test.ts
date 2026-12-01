import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  context: { tenantId: "fm-c04", userId: "owner-c04", role: "owner", correlationId: "c04-api" },
  session: vi.fn(), stepUp: vi.fn(), compose: vi.fn(),
  source: Object.fromEntries(["registerWriteBinding", "revokeWriteBinding", "registerPlanMapping", "registerContract", "observePayment", "prepareFirstGrant", "retrySameCommand"].map(name => [name, vi.fn()])),
  dispatcher: { processOne: vi.fn(), reconcile: vi.fn() },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: "synthetic-session" }) }));
vi.mock("@/application/security/resolve-tenant-context", () => ({ resolveTenantContext: mocks.session }));
vi.mock("@/application/security/password-step-up", () => ({ verifyPasswordStepUp: mocks.stepUp, StepUpRequiredError: class extends Error {} }));
vi.mock("@/infrastructure/billing/atende-license-composition", () => ({ composeAtendeLicenseOperations: mocks.compose }));
import { POST } from "@/app/api/billing/products/[productId]/atende-license/route";
import { AuthenticationRequiredError } from "@/domain/security/tenant-context";
import { AtendeLicenseSourceConflict, AtendeLicenseSourceDenied } from "@/application/billing/atende-license-source-service";

const productId = "00000000-0000-4000-8000-000000000001";
const params = { params: Promise.resolve({ productId }) };
const proof = { userId: "owner-c04", verifiedAt: new Date() };
function request(body: unknown, change: Record<string, string> = {}) {
  return new Request(`https://command.example/api/billing/products/${productId}/atende-license`, {
    method: "POST", headers: { "content-type": "application/json", origin: "https://command.example", ...change },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.stubEnv("FMCC_ATENDE_LICENSE_OPERATIONS_ENABLED", "true");
  vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", "fm-c04");
  vi.stubEnv("BETTER_AUTH_URL", "https://command.example");
  mocks.session.mockResolvedValue(mocks.context); mocks.stepUp.mockResolvedValue(proof);
  mocks.compose.mockReturnValue({ source: mocks.source, dispatcher: mocks.dispatcher });
  for (const method of Object.values(mocks.source)) method.mockResolvedValue({ state: "pending" });
  mocks.dispatcher.processOne.mockResolvedValue({ state: "uncertain" });
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
describe("native license operator ingress", () => {
  it("defaults disabled before constructing any mutating service", async () => {
    vi.stubEnv("FMCC_ATENDE_LICENSE_OPERATIONS_ENABLED", "false");
    const response = await POST(request({}), params);
    expect(response.status).toBe(503); expect(mocks.compose).not.toHaveBeenCalled();
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
  it.each([{ ...mocks.context, tenantId: "foreign" }, { ...mocks.context, role: "viewer" }])("rejects non-corporate or non-billing authority before reading a password", async context => {
    mocks.session.mockResolvedValue(context);
    expect((await POST(request({ action: "prepare_first_grant", password: "synthetic", input: {} }), params)).status).toBe(403);
    expect(mocks.stepUp).not.toHaveBeenCalled(); expect(mocks.compose).not.toHaveBeenCalled();
  });
  it("requires a session and same-origin JSON; form and foreign-origin requests cannot mutate", async () => {
    mocks.session.mockRejectedValueOnce(new AuthenticationRequiredError());
    expect((await POST(request({}), params)).status).toBe(401);
    expect((await POST(request({}, { origin: "https://foreign.example" }), params)).status).toBe(403);
    expect((await POST(request({}, { "content-type": "application/x-www-form-urlencoded" }), params)).status).toBe(400);
    expect(mocks.compose).not.toHaveBeenCalled();
  });
  it("bounds actual streamed bytes and rejects caller-controlled product or unsupported operations", async () => {
    expect((await POST(request("x".repeat(16_385)), params)).status).toBe(413);
    for (const body of [{ action: "force_activate", password: "synthetic", input: {} },
      { action: "prepare_first_grant", password: "synthetic", input: { productId } },
      { action: "prepare_first_grant", password: "synthetic", input: {}, settled: true }]) {
      expect((await POST(request(body), params)).status).toBe(400);
    }
    expect(mocks.compose).not.toHaveBeenCalled();
  });
  it("requires password proof for the exact session user, without leaking the password or exception", async () => {
    mocks.stepUp.mockResolvedValue({ ...proof, userId: "different" });
    const response = await POST(request({ action: "prepare_first_grant", password: "do-not-echo-this", input: {} }), params);
    expect(response.status).toBe(403); expect(await response.text()).not.toContain("do-not-echo-this");
    expect(mocks.compose).not.toHaveBeenCalled();
  });
  it("passes only the route-bound product and explicit contract to source authorization", async () => {
    const contractId = "00000000-0000-4000-8000-000000000002";
    expect((await POST(request({ action: "prepare_first_grant", password: "synthetic", input: { contractId } }), params)).status).toBe(200);
    expect(mocks.source.prepareFirstGrant).toHaveBeenCalledExactlyOnceWith(mocks.context, proof, { productId, contractId });
  });
  it("delivers one selected outbox and reports ambiguity without claiming application", async () => {
    const outboxId = "00000000-0000-4000-8000-000000000003";
    const response = await POST(request({ action: "process_one", password: "synthetic", input: { outboxId } }), params);
    expect(await response.json()).toEqual({ result: { state: "uncertain" } });
    expect(mocks.dispatcher.processOne).toHaveBeenCalledExactlyOnceWith(mocks.context, proof, { productId, outboxId });
  });
  it("distinguishes explicit denial and conflict from infrastructure failure after a possible commit", async () => {
    const body = { action: "prepare_first_grant", password: "never-echo", input: { contractId: productId } };
    mocks.source.prepareFirstGrant.mockRejectedValueOnce(new AtendeLicenseSourceDenied());
    expect((await POST(request(body), params)).status).toBe(403);
    mocks.source.prepareFirstGrant.mockRejectedValueOnce(new AtendeLicenseSourceConflict());
    expect((await POST(request(body), params)).status).toBe(409);
    mocks.dispatcher.processOne.mockRejectedValueOnce(new Error("database failed after remote commit; never-echo"));
    const response = await POST(request({ action: "process_one", password: "never-echo", input: { outboxId: productId } }), params);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "billing.atende_license_operation_unconfirmed" });
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
});
