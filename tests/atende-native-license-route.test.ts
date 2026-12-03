import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  context: { tenantId: "fm-native-c04", userId: "native-owner", role: "owner", correlationId: "synthetic-native-api" },
  session: vi.fn(), stepUp: vi.fn(),
  service: { inspect: vi.fn(), publishMapping: vi.fn(), prepare: vi.fn(), verifyAndQueue: vi.fn(),
    dispatch: vi.fn(), reconcile: vi.fn(), retryExact: vi.fn(),scheduleLifecycleJob:vi.fn(),disableLifecycleRecovery:vi.fn(),requestRestoration:vi.fn(),fenceRestoration:vi.fn() },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ cookie: "synthetic-session" }) }));
vi.mock("@/application/security/resolve-tenant-context", () => ({ resolveTenantContext: mocks.session }));
vi.mock("@/application/security/password-step-up", () => ({ verifyPasswordStepUp: mocks.stepUp, StepUpRequiredError: class extends Error {} }));
vi.mock("@/infrastructure/billing/atende-native-license-composition", () => ({ atendeNativeLicenseService: mocks.service }));
import { GET, POST } from "@/app/api/billing/products/[productId]/atende-licenses/route";
import { AuthenticationRequiredError } from "@/domain/security/tenant-context";

const productId = "00000000-0000-4000-8000-000000000001";
const commandId = "00000000-0000-4000-8000-000000000002";
const params = { params: Promise.resolve({ productId }) };
const proof = { userId: "native-owner", verifiedAt: new Date() };
const url = `https://command.example/api/billing/products/${productId}/atende-licenses`;
const body = { action: "dispatch", password: "synthetic", commandId };
function request(value: unknown = body, headers: Record<string, string> = {}, query = "") {
  return new Request(url + query, { method: "POST", headers: { "content-type": "application/json", origin: "https://command.example", ...headers },
    body: typeof value === "string" ? value : JSON.stringify(value) });
}
beforeEach(() => {
  vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", "fm-native-c04"); vi.stubEnv("BETTER_AUTH_URL", "https://command.example");
  mocks.session.mockResolvedValue(mocks.context); mocks.stepUp.mockResolvedValue(proof);
  mocks.service.dispatch.mockResolvedValue({ commandId, state: "unknown" });
  mocks.service.inspect.mockResolvedValue({ asOf: "2026-12-01T00:00:00.000Z", commands: [] });
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe("consolidated C04 HTTP authority", () => {
  it("requires a session before reading or sending", async () => {
    mocks.session.mockRejectedValue(new AuthenticationRequiredError());
    expect((await GET(new Request(url), params)).status).toBe(401);
    expect((await POST(request(), params)).status).toBe(401);
    expect(mocks.stepUp).not.toHaveBeenCalled(); expect(mocks.service.inspect).not.toHaveBeenCalled();
    expect(mocks.service.dispatch).not.toHaveBeenCalled();
  });
  it.each([{ ...mocks.context, tenantId: "foreign" }, { ...mocks.context, role: "viewer" }, { ...mocks.context, userId: "" }])(
    "denies foreign organization, restricted role or empty identity before reading the password", async context => {
      mocks.session.mockResolvedValue(context);
      expect((await GET(new Request(url), params)).status).toBe(403);
      expect((await POST(request(), params)).status).toBe(403);
      expect(mocks.stepUp).not.toHaveBeenCalled(); expect(mocks.service.dispatch).not.toHaveBeenCalled();
    });
  it("requires the configured same origin and exact uncompressed JSON", async () => {
    for (const origin of ["", "null", "https://foreign.example"]) expect((await POST(request(body, { origin }), params)).status).toBe(403);
    expect((await POST(request(body, { "content-type": "application/x-www-form-urlencoded" }), params)).status).toBe(400);
    expect((await POST(request(body, { "content-encoding": "gzip" }), params)).status).toBe(400);
    vi.stubEnv("BETTER_AUTH_URL", ""); expect((await POST(request(), params)).status).toBe(403);
    expect(mocks.stepUp).not.toHaveBeenCalled(); expect(mocks.service.dispatch).not.toHaveBeenCalled();
  });
  it("rejects query/path overrides, duplicate JSON keys and oversized actual bytes", async () => {
    expect((await GET(new Request(url + "?tenant=foreign"), params)).status).toBe(400);
    expect((await POST(request(body, {}, "?tenant=foreign"), params)).status).toBe(400);
    expect((await POST(request(), { params: Promise.resolve({ productId: "arbitrary-id" }) })).status).toBe(400);
    expect((await POST(request("x".repeat(16_385)), params)).status).toBe(413);
    expect((await POST(request('{"action":"dispatch","action":"reconcile","password":"synthetic","commandId":"' + commandId + '"}'), params)).status).toBe(400);
    expect((await POST(request({ ...body, tenantId: "foreign" }), params)).status).toBe(400);
    expect(mocks.stepUp).not.toHaveBeenCalled(); expect(mocks.service.dispatch).not.toHaveBeenCalled();
  });
  it("requires password proof from the same session actor without echoing secrets", async () => {
    mocks.stepUp.mockResolvedValue({ ...proof, userId: "another-user" });
    const response = await POST(request({ ...body, password: "never-echo-this" }), params);
    expect(response.status).toBe(403); expect(await response.text()).not.toContain("never-echo-this");
    expect(mocks.service.dispatch).not.toHaveBeenCalled();
  });
  it("passes the authenticated identity and route product, preserving uncertain delivery", async () => {
    const response = await POST(request(), params);
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ result: { commandId, state: "unknown" } });
    expect(mocks.service.dispatch).toHaveBeenCalledExactlyOnceWith(mocks.context, proof, productId, commandId);
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0"); expect(response.headers.get("vary")).toBe("Cookie");
  });
  it("binds schedule, restoration and recovery withdrawal to same-session step-up and route product",async()=>{
    const input={jobId:commandId,approvalReference:"approval:test"};
    mocks.service.disableLifecycleRecovery.mockResolvedValue({jobId:commandId,state:"admitted",recoveryDisabled:true});
    mocks.service.scheduleLifecycleJob.mockResolvedValue({jobId:commandId,state:"pending"});
    mocks.service.requestRestoration.mockResolvedValue({decisionId:commandId,commandId:null,state:"needs_attention"});
    mocks.service.fenceRestoration.mockResolvedValue({commandId,state:"superseded"});
    for(const [action,method] of [["schedule_lifecycle_job","scheduleLifecycleJob"],["disable_lifecycle_recovery","disableLifecycleRecovery"],["request_restoration","requestRestoration"]] as const){
      expect((await POST(request({action,password:"synthetic",input}),params)).status).toBe(200);
      expect(mocks.service[method]).toHaveBeenCalledExactlyOnceWith(mocks.context,proof,productId,input);
      expect((await POST(request({action,password:"synthetic",input,tenantId:"other"}),params)).status).toBe(400);
    }
    expect((await POST(request({action:"fence_restoration",password:"synthetic",commandId}),params)).status).toBe(200);
    expect(mocks.service.fenceRestoration).toHaveBeenCalledExactlyOnceWith(mocks.context,proof,productId,commandId);
    mocks.stepUp.mockResolvedValue({...proof,userId:"foreign"});
    expect((await POST(request({action:"disable_lifecycle_recovery",password:"synthetic",input}),params)).status).toBe(403);
    expect(mocks.service.disableLifecycleRecovery).toHaveBeenCalledTimes(1);
  });
  it("makes status private and treats infrastructure errors as unavailable instead of empty success", async () => {
    const response = await GET(new Request(url), params);
    expect(response.status).toBe(200); expect(response.headers.get("vary")).toBe("Cookie");
    expect(mocks.service.inspect).toHaveBeenCalledExactlyOnceWith(mocks.context, productId);
    mocks.service.inspect.mockRejectedValueOnce(new Error("secret-provider-details"));
    const unavailable = await GET(new Request(url), params);
    expect(unavailable.status).toBe(503); expect(await unavailable.text()).not.toContain("secret-provider-details");
    mocks.service.dispatch.mockRejectedValueOnce(new Error("possible post-commit error secret-provider-details"));
    const uncertain = await POST(request(), params);
    expect(uncertain.status).toBe(503); expect(await uncertain.text()).not.toContain("secret-provider-details");
  });
});
