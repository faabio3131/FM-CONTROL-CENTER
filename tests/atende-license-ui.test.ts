import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AtendeLicensePanel } from "../src/app/dashboard/products/[productId]/billing/licenses/atende-license-panel";
import {
  canVerify, commandActions, failureMessage, licenseOrigin, moneyLabel, readActionResult, readAtendeLicenseView, utcInput,
} from "../src/app/dashboard/products/[productId]/billing/licenses/license-view";
import { licenseUiFixture, uiCatalog, uiCommand, uiDecision, uiId, uiNow, uiSourceContract } from "./support/atende-license-ui-fixture";

const pageMocks = vi.hoisted(() => ({ resolve: vi.fn(), product: vi.fn(), inspect: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); }, notFound: () => { throw new Error("not-found"); } }));
vi.mock("@/application/security/resolve-tenant-context", () => ({ resolveTenantContext: pageMocks.resolve }));
vi.mock("@/infrastructure/products/postgres-product-repository", () => ({ PostgresProductRepository: class {} }));
vi.mock("@/application/products/product-registry-service", () => ({ ProductRegistryService: class { get = pageMocks.product; }, ProductNotFoundError: class extends Error {} }));
vi.mock("@/infrastructure/billing/atende-native-license-composition", () => ({ atendeNativeLicenseService: { inspect: pageMocks.inspect } }));

describe("Atende C04: display and action boundaries", () => {
  it("normalizes dates and excludes undisclosed source/configuration fields", () => {
    const raw = structuredClone(licenseUiFixture());
    Object.assign(raw.options.sources[0], { secretRef: "do-not-serialize", config: { token: "do-not-serialize" } });
    const input = { ...raw, mappings: raw.mappings.map(m => ({ ...m, created_at: new Date(m.created_at) })) };
    expect(readAtendeLicenseView(input, uiNow)).toEqual(licenseUiFixture());
    expect(JSON.stringify(readAtendeLicenseView(input))).not.toContain("do-not-serialize");
  });
  it("preserves the optional suspension capability and fails closed without explicit authority", () => {
    const legacy = licenseUiFixture();
    const command = { ...uiCommand(), lifecycleAction: "SUSPEND" as const, effectiveAt: legacy.asOf };
    const normalized = readAtendeLicenseView(legacy, uiNow);
    expect(normalized.capabilities).not.toHaveProperty("suspensionEnabled");
    expect(commandActions(normalized, command, true, uiNow)).toEqual([]);

    const disabled = { ...legacy, capabilities: { ...legacy.capabilities, suspensionEnabled: false } };
    expect(readAtendeLicenseView(disabled, uiNow).capabilities.suspensionEnabled).toBe(false);
    expect(commandActions(readAtendeLicenseView(disabled, uiNow), command, true, uiNow)).toEqual([]);

    const enabled = { ...legacy, capabilities: { ...legacy.capabilities, suspensionEnabled: true } };
    expect(() => readAtendeLicenseView(enabled, uiNow)).toThrow("license_view_unavailable");
    expect(() => readAtendeLicenseView({ ...legacy, capabilities: { ...legacy.capabilities, suspensionEnabled: "true" } })).toThrow("license_view_unavailable");
    const complete = readAtendeLicenseView({ ...enabled, suspension: { bindings: [], due: [], decisions: [], truncated: false } }, uiNow);
    expect(complete.capabilities.suspensionEnabled).toBe(true);
    expect(commandActions(complete, command, true, uiNow)).toEqual(["dispatch"]);
    expect(commandActions(complete, command, true, uiNow + 300_001)).toEqual([]);
    expect(commandActions(complete, { ...command, state: "unknown", apply_attempts: 1 }, true, uiNow)).toEqual(["reconcile"]);
  });
  it("C06 cancellation requires its own effective date independently of the retry timestamp",()=>{
    const view=licenseUiFixture();view.capabilities.cancellationEnabled=true;
    const command={...uiCommand(),invoice_id:null,lifecycleAction:"CANCEL" as const,effectiveAt:new Date(uiNow+1000).toISOString(),next_apply_at:null};
    expect(commandActions(view,command,true,uiNow)).toEqual([]);
    expect(commandActions(view,command,true,uiNow+1000)).toEqual(["dispatch"]);
    expect(commandActions(view,{...command,effectiveAt:undefined},true,uiNow+1000)).toEqual([]);
    expect(commandActions(view,{...command,next_apply_at:new Date(uiNow+2000).toISOString()},true,uiNow+1000)).toEqual([]);
    const unknown={...command,state:"unknown",attempts:1,apply_attempts:1,last_not_found_at:view.asOf};
    expect(commandActions(view,unknown,true,uiNow)).toEqual(["reconcile"]);
    expect(commandActions(view,unknown,true,uiNow+1000)).toEqual(["reconcile","retry_exact"]);
    view.capabilities.cancellationEnabled=false;
    expect(commandActions(view,command,true,uiNow+1000)).toEqual([]);
    expect(commandActions(view,unknown,true,uiNow+1000)).toEqual(["reconcile"]);
  });
  it("allows fencing only an attempted uncertain expired suspension and never a blind retry",()=>{
    const view=licenseUiFixture();view.capabilities.suspensionEnabled=true;
    const cmd={...uiCommand("unknown"),lifecycleAction:"SUSPEND" as const,effectiveAt:new Date(uiNow-300001).toISOString(),
      apply_attempts:1,fence_attempts:0,next_fence_at:null,fence:null};
    expect(commandActions(view,cmd,true,uiNow)).toEqual(["reconcile","fence_suspension"]);
    expect(commandActions(view,{...cmd,effectiveAt:new Date(uiNow-300000).toISOString()},true,uiNow)).toEqual(["reconcile"]);
    expect(commandActions(view,{...cmd,fence_attempts:12},true,uiNow)).toEqual(["reconcile"]);
    expect(commandActions(view,{...cmd,next_fence_at:new Date(uiNow+1).toISOString()},true,uiNow)).toEqual(["reconcile"]);
    expect(commandActions(view,{...cmd,state:"superseded"},true,uiNow)).toEqual([]);
    expect(readActionResult({action:"fence_suspension",commandId:cmd.id},{commandId:cmd.id,state:"superseded",reviewRequired:null}).state).toBe("superseded");
    expect(()=>readActionResult({action:"reconcile",commandId:cmd.id},{commandId:cmd.id,state:"superseded",reviewRequired:null})).toThrow();
  });
  it("requires explicit migration authority, separate financial freshness and safe fencing",()=>{
    const view=licenseUiFixture();
    const cmd={...uiCommand(),lifecycleAction:"MIGRATE_PLAN" as const,effectiveAt:view.asOf,financialObservedAt:view.asOf,fence_attempts:0,next_fence_at:null,fence:null};
    expect(commandActions(view,cmd,true,uiNow)).toEqual([]);
    view.capabilities.migrationEnabled=true;
    expect(()=>readAtendeLicenseView(view)).toThrow("license_view_unavailable");
    view.migration={bindings:[],decisions:[],truncated:false};
    view.commands=[cmd];view.deliveryTotals.superseded=7;
    const normalized=readAtendeLicenseView(view,uiNow);
    expect(normalized.commands[0].financialObservedAt).toBe(view.asOf);
    expect(normalized.deliveryTotals.superseded).toBe(7);
    expect(commandActions(view,cmd,true,uiNow)).toEqual(["dispatch"]);
    expect(commandActions(view,{...cmd,effectiveAt:new Date(uiNow+1).toISOString()},true,uiNow)).toEqual([]);
    expect(commandActions(view,cmd,true,uiNow+300001)).toEqual([]);
    const unknown={...cmd,state:"unknown",apply_attempts:1};
    expect(commandActions(view,unknown,true,uiNow+300001)).toEqual(["reconcile","fence_migration"]);
    expect(commandActions(view,{...unknown,fence_attempts:12},true,uiNow+300001)).toEqual(["reconcile"]);
    expect(commandActions(view,unknown,false,uiNow+300001)).toEqual([]);
    expect(readActionResult({action:"fence_migration",commandId:cmd.id},{commandId:cmd.id,state:"superseded",reviewRequired:null}).state).toBe("superseded");
  });
  it("rejects unavailable or malformed canonical data rather than authorizing an empty view", () => {
    expect(() => readAtendeLicenseView({})).toThrow();
    expect(() => readAtendeLicenseView({ ...licenseUiFixture(), capabilities: { deliveryEnabled: "true" } })).toThrow();
    const bad = licenseUiFixture(); bad.options.invoices[0].amountMinor = "unknown";
    expect(() => readAtendeLicenseView(bad)).toThrow();
    expect(() => readAtendeLicenseView({ ...licenseUiFixture(), commands: [null] })).toThrow();
    expect(() => readAtendeLicenseView({ ...licenseUiFixture(), asOf: "not-a-date" })).toThrow();
    expect(() => readAtendeLicenseView({ ...licenseUiFixture(), deliveryTotals: { pending: 0 } })).toThrow();
    expect(() => readAtendeLicenseView({ ...licenseUiFixture(), deliveryTotals: { ...licenseUiFixture().deliveryTotals, unknown: -1 } })).toThrow();
    expect(() => readAtendeLicenseView({ ...licenseUiFixture(), truncated: {} })).toThrow();
  });
  it("preserves the server snapshot and full queue totals independently from a truncated list", () => {
    const view = licenseUiFixture(); view.commands = [uiCommand("unknown")];
    view.deliveryTotals = { pending: 120, processing: 3, unknown: 17, delivered: 421, blocked: 2 };
    view.truncated = { mappings: true, decisions: true, commands: true };
    const normalized = readAtendeLicenseView({ ...view, observedAt: 0 });
    expect(normalized.observedAt).toBe(uiNow);
    expect(normalized.deliveryTotals).toEqual(view.deliveryTotals);
    const html = renderToStaticMarkup(createElement(AtendeLicensePanel, { productId: uiId(1), canWrite: false, initialView: normalized, catalog: uiCatalog, sourceContract: uiSourceContract }));
    expect(html).toContain('aria-label="Totais da fila de entrega"');
    expect(html).toContain("<span>421</span>"); expect(html).toContain("<span>17</span>");
    expect(html).toContain("totais também incluem os comandos fora desta lista");
    expect(html).toContain("Há outras decisões no histórico"); expect(html).toContain("Há outros vínculos no histórico");
    expect(html).toContain("Consulta registrada em");
  });
  it("distinguishes financial reversals without exposing unrecognized provider text", () => {
    const view = licenseUiFixture(); view.decisions = [{ ...uiDecision(), proof_state: "needs_attention", proof_outcome: "reversed_verified" }];
    const render = () => renderToStaticMarkup(createElement(AtendeLicensePanel, { productId: uiId(1), canWrite: false, initialView: view, catalog: uiCatalog, sourceContract: uiSourceContract }));
    expect(render()).toContain("Reversão verificada");
    view.decisions[0].proof_outcome = "PRIVATE_PROVIDER_TOKEN";
    expect(render()).toContain("Verificação inconclusiva"); expect(render()).not.toContain("PRIVATE_PROVIDER_TOKEN");
  });
  it("offers receipt reconciliation alone for uncertain, delivered or blocked commands", () => {
    const view = licenseUiFixture();
    for (const state of ["unknown", "delivered", "blocked"]) expect(commandActions(view, uiCommand(state), true, uiNow)).toEqual(["reconcile"]);
    expect(commandActions(view, uiCommand(), true, uiNow)).toEqual(["dispatch"]);
    expect(commandActions(view, { ...uiCommand(), review_required: "canonical_changed" }, true, uiNow)).toEqual([]);
    expect(commandActions(view, uiCommand(), false, uiNow)).toEqual([]);
    view.capabilities.deliveryEnabled = false;
    expect(commandActions(view, uiCommand("unknown"), true, uiNow)).toEqual([]);
  });
  it("exposes expired claim recovery without allowing an active processing claim to be dispatched", () => {
    const view = licenseUiFixture(), command = { ...uiCommand("processing"), lease_until: new Date(uiNow + 1000).toISOString() };
    expect(commandActions(view, command, true, uiNow)).toEqual([]);
    expect(commandActions(view, command, true, uiNow + 1000)).toEqual(["reconcile"]);
    const decision = { ...uiDecision(), proof_state: "checking", proof_claimed_at: new Date(uiNow).toISOString() };
    expect(canVerify(view, decision, true, uiNow + 44_999)).toBe(false);
    expect(canVerify(view, decision, true, uiNow + 45_000)).toBe(true);
  });
  it("does not requeue an uncertain command or allow a disabled verification", () => {
    const view = licenseUiFixture(), decision = uiDecision();
    view.commands = [uiCommand("unknown")]; expect(canVerify(view, decision, true, uiNow)).toBe(false);
    view.commands = [uiCommand("pending")]; expect(canVerify(view, decision, true, uiNow)).toBe(true);
    view.capabilities.verificationEnabled = false; expect(canVerify(view, decision, true, uiNow)).toBe(false);
  });
  it("requires a newer proof revision, fresh signed NOT_FOUND, cooldown and budget before exact retry", () => {
    const view = licenseUiFixture(), decision = { ...uiDecision(), proof_state: "verified", proof_outcome: "settled_verified", proof_revision: 2,
      verified_at: new Date(uiNow - 1000).toISOString() };
    const command = { ...uiCommand("unknown"), last_not_found_at: new Date(uiNow - 2000).toISOString(), last_not_found_proof_revision: 1 };
    view.commands = [command]; view.decisions = [decision];
    expect(commandActions(view, command, true, uiNow)).toEqual(["reconcile", "retry_exact"]);
    expect(canVerify(view, decision, true, uiNow)).toBe(true);
    view.commands = [{ ...command, review_required: "canonical_changed" }];
    expect(canVerify(view, decision, true, uiNow)).toBe(true);
    view.commands = [command];
    expect(commandActions(view, { ...command, last_not_found_proof_revision: 2 }, true, uiNow)).toEqual(["reconcile"]);
    expect(commandActions(view, { ...command, next_apply_at: new Date(uiNow + 1).toISOString() }, true, uiNow)).toEqual(["reconcile"]);
    expect(commandActions(view, { ...command, apply_attempts: 3 }, true, uiNow)).toEqual(["reconcile"]);
    expect(commandActions(view, { ...command, readback_attempts: 12 }, true, uiNow)).toEqual(["retry_exact"]);
    expect(commandActions(view, command, true, uiNow + 300_001)).toEqual(["reconcile"]);
    expect(commandActions(view, { ...command, review_required: "canonical_changed" }, true, uiNow)).toEqual(["reconcile"]);
    expect(canVerify(view, decision, true, uiNow + 300_001)).toBe(false);
  });
  it("permits revalidation of blocked deliveries only before the first apply attempt", () => {
    const view = licenseUiFixture(), decision = uiDecision();
    view.commands = [{ ...uiCommand("blocked"), apply_attempts: 0 }];
    expect(canVerify(view, decision, true, uiNow)).toBe(true);
    view.commands[0].apply_attempts = 1; expect(canVerify(view, decision, true, uiNow)).toBe(false);
  });
  it("normalizes a source origin while rejecting credentials, paths and non-HTTPS addresses", () => {
    expect(licenseOrigin("https://atende.example.test/")).toBe("https://atende.example.test");
    for (const value of ["http://atende.example.test", "https://user:password@atende.example.test", "https://atende.example.test/path", "https://atende.example.test/?key=value", "https://atende.example.test/#token"])
      expect(licenseOrigin(value)).toBeNull();
  });
  it("converts explicit UTC fields without accepting date rollover or an implicit offset", () => {
    expect(utcInput("2026-12-01T12:30")).toBe("2026-12-01T12:30:00.000Z");
    expect(utcInput("2026-12-01T12:30:12.34")).toBe("2026-12-01T12:30:12.340Z");
    expect(utcInput("2026-02-30T12:30")).toBeNull();
    expect(utcInput("2026-12-01T12:30-03:00")).toBeNull();
    expect(moneyLabel("unknown", "BRL")).toBe("Valor indisponível");
    expect(moneyLabel("19900", "BRL")).toContain("199,00");
  });
  it("does not turn malformed success responses or another operation's receipt into success", () => {
    expect(() => readActionResult({ action: "dispatch", commandId: uiId(13) }, {})).toThrow();
    expect(() => readActionResult({ action: "reconcile", commandId: uiId(13) }, { commandId: uiId(14), state: "delivered", reviewRequired: null })).toThrow();
    expect(readActionResult({ action: "dispatch", commandId: uiId(13) }, { commandId: uiId(13), state: "unknown", reviewRequired: null }).state).toBe("unknown");
    expect(() => readActionResult({ action: "prepare", input: uiDecision().terms }, { id: uiId(12), terms: { operationId: uiId(30) } })).toThrow();
  });
  it("uses PT-BR messages without displaying untrusted error text or secrets", () => {
    expect(failureMessage(503, "private token ABC")).not.toContain("ABC");
    expect(failureMessage(403, "anything")).toContain("reautenticação");
    expect(failureMessage(409, "atende.license.immutable_offer_mismatch")).toContain("oferta");
  });
  it("keeps receiver handoff canonical and strips credential/actor-like extras from the browser view", () => {
    const view = licenseUiFixture(); view.commands = [uiCommand()];
    Object.assign(view.commands[0].receiverHandoff, { keyIds: ["private-key"], generation: 999, actor: "fake-authority", expiry: "fake" });
    const normalized = readAtendeLicenseView(view);
    expect(normalized.commands[0].receiverHandoff).toEqual(uiCommand().receiverHandoff);
    expect(JSON.stringify(normalized)).not.toContain("private-key");
    expect(() => readAtendeLicenseView({ ...view, commands: [{ ...view.commands[0], receiverHandoff: null }] })).toThrow();
  });
  it("renders unavailable and read-only states without mutation forms or receipt authority claims", () => {
    const unavailable = renderToStaticMarkup(createElement(AtendeLicensePanel, { productId: uiId(1), canWrite: true, initialView: null, catalog: uiCatalog, sourceContract: uiSourceContract }));
    expect(unavailable).toContain("Dados de licenças indisponíveis"); expect(unavailable).not.toContain("<form");
    const view = licenseUiFixture(); view.commands = [uiCommand("unknown")]; view.decisions = [uiDecision()];
    const html = renderToStaticMarkup(createElement(AtendeLicensePanel, { productId: uiId(1), canWrite: false, initialView: view, catalog: uiCatalog, sourceContract: uiSourceContract }));
    expect(html).toContain("Resultado incerto"); expect(html).toContain('aria-live="polite"');
    expect(html).not.toContain("<form"); expect(html).not.toContain('type="password"');
    expect(html).not.toContain("Revisar entrega</button>"); expect(html).toContain("recibo comprova a aplicação histórica");
  });
});

describe("Atende license server page", () => {
  beforeEach(() => {
    vi.stubEnv("FM_COMMAND_PLATFORM_ORGANIZATION_ID", "fm-org");
    pageMocks.resolve.mockResolvedValue({ tenantId: "fm-org", userId: "fm-admin", role: "admin", correlationId: "test" });
    pageMocks.product.mockResolvedValue({ id: uiId(1), slug: "atendevendeia", status: "active", name: "AtendeVendeIA", tenantId: "fm-org" });
    pageMocks.inspect.mockResolvedValue(licenseUiFixture());
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
  it("denies another corporate tenant before reading products or license data", async () => {
    pageMocks.resolve.mockResolvedValue({ tenantId: "other-org", userId: "user", role: "owner", correlationId: "test" });
    const { default: Page } = await import("../src/app/dashboard/products/[productId]/billing/licenses/page");
    await expect(Page({ params: Promise.resolve({ productId: uiId(1) }) })).rejects.toThrow("redirect:/dashboard");
    expect(pageMocks.product).not.toHaveBeenCalled(); expect(pageMocks.inspect).not.toHaveBeenCalled();
  });
  it("denies viewer role and the legacy Vende alias", async () => {
    const { default: Page } = await import("../src/app/dashboard/products/[productId]/billing/licenses/page");
    pageMocks.resolve.mockResolvedValue({ tenantId: "fm-org", userId: "user", role: "viewer", correlationId: "test" });
    await expect(Page({ params: Promise.resolve({ productId: uiId(1) }) })).rejects.toThrow("redirect:/dashboard");
    pageMocks.resolve.mockResolvedValue({ tenantId: "fm-org", userId: "user", role: "admin", correlationId: "test" });
    pageMocks.product.mockResolvedValue({ id: uiId(1), slug: "vendeatendeia", status: "active" });
    await expect(Page({ params: Promise.resolve({ productId: uiId(1) }) })).rejects.toThrow("not-found");
    expect(pageMocks.inspect).not.toHaveBeenCalled();
  });
  it("passes only normalized canonical data and offers a scoped return link", async () => {
    const { default: Page } = await import("../src/app/dashboard/products/[productId]/billing/licenses/page");
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ productId: uiId(1) }) }));
    expect(html).toContain(`/dashboard/products/${uiId(1)}/billing`); expect(html).toContain("Licenças · AtendeVendeIA");
    expect(pageMocks.inspect).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "fm-org" }), uiId(1));
  });
});
