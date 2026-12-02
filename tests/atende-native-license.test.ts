import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ATENDE_LICENSE_SECRET_REF, ATENDE_LICENSE_SOURCE_TYPE, ATENDE_T12_SHA256, ATENDE_T12_VERSION,
  parseAtendeMapping, parseAtendePrepare, projectAtendePaidPeriod, requireAtendeLicenseAuthority,
  validateNativeLicenseSource, type NativeLicenseSource,
} from "../src/domain/billing/atende-native-license";
import {
  COMMAND_LICENSE_APPLY_SCHEMA, COMMAND_LICENSE_RESPONSE_SCHEMA, COMMAND_LICENSE_RECEIPT_RECORD_SCHEMA,
  commandLicenseCanonicalJson, commandLicenseResponseSignature, commandLicenseSha256,
  type CommandLicenseApplyRequest, type CommandLicenseKind,
} from "../src/domain/integration/atendevendeia-license-contract";
import {
  ATENDE_LICENSE_SENDER_SCHEMA, AtendeLicenseFileResolver, AtendeLicenseTransport,
  type AtendeLicenseSenderAuthority,
} from "../src/infrastructure/integration/atendevendeia-license-transport";
import { SourceRegistryService } from "../src/application/integration/source-registry-service";
import type { SourceRepository } from "../src/domain/integration/contracts";

const now = new Date("2026-12-01T10:00:00.000Z");
const secret = "synthetic-native-license-key-for-ci-only-2026";
const source: NativeLicenseSource = { id: randomUUID(), tenant_id: "corporate-ci", product_id: randomUUID(),
  source_type: ATENDE_LICENSE_SOURCE_TYPE, authoritative_domain: "commercial-license", sync_mode: "push",
  secret_ref: ATENDE_LICENSE_SECRET_REF, mapping_version: COMMAND_LICENSE_APPLY_SCHEMA, status: "configured",
  config: { baseUrl: "https://atende.example.invalid" } };
const apply: CommandLicenseApplyRequest = {
  schema_version: COMMAND_LICENSE_APPLY_SCHEMA, product_code: "ATENDEVENDEIA", command_id: randomUUID(),
  scope: { command_tenant_id: source.tenant_id, command_product_id: source.product_id, command_source_id: source.id,
    command_customer_id: randomUUID(), customer_binding_id: randomUUID(), command_subscription_id: randomUUID(), local_tenant_id: "atende-tenant-a" },
  license_id: randomUUID(), revision: 1, expected_revision: 0, expected_projection_sha256: null,
  plan_binding: { mapping_id: randomUUID(), mapping_revision: 1, commercial_plan_code: "PRO_2026_R1", commercial_plan_revision: 1,
    local_plan_code: "PRO", catalog_version: ATENDE_T12_VERSION, catalog_sha256: ATENDE_T12_SHA256 },
  period_start: "2026-12-01T00:00:00.000Z", period_end: "2027-01-01T00:00:00.000Z",
  settlement_reference: { invoice_id: randomUUID(), decision_id: randomUUID(), period_start: "2026-12-01T00:00:00.000Z", period_end: "2027-01-01T00:00:00.000Z" },
  adoption_reference: null,
};
const body = commandLicenseCanonicalJson(apply);
const authority: AtendeLicenseSenderAuthority = { binding: { keyId: "license-key", generation: 1,
  commandTenantId: source.tenant_id, commandProductId: source.product_id, commandSourceId: source.id,
  origin: "https://atende.example.invalid", secretFile: "/synthetic/private/key", enabled: true,
  expiresAt: "2027-02-01T00:00:00.000Z" }, secret, fingerprint: "binding-snapshot" };
const bindings = { resolve: () => authority };
function reply(kind: CommandLicenseKind, init: RequestInit, mutate?: (value: Record<string, unknown>) => void) {
  const h = new Headers(init.headers), nonce = h.get("x-fm-command-nonce")!;
  const result = { schema_version: COMMAND_LICENSE_RESPONSE_SCHEMA, kind, scope: apply.scope, command_id: apply.command_id,
    request_nonce: nonce, data: { outcome: "APPLIED", receipt: { schema_version: COMMAND_LICENSE_RECEIPT_RECORD_SCHEMA,
      command_id: apply.command_id, scope: apply.scope, body_sha256: commandLicenseSha256(body), license_id: apply.license_id,
      revision: 1, applied_at: now.toISOString(), projection_sha256: "a".repeat(64), binding_version: 1 },
    current: { revision: 1, projection_sha256: "a".repeat(64), integrity: "CONSISTENT" } } };
  mutate?.(result);
  const raw = Buffer.from(JSON.stringify(result));
  return new Response(raw, { status: 200, headers: { "content-type": "application/json",
    "x-fm-command-response-signature": commandLicenseResponseSignature(secret, kind, nonce, 200, raw) } });
}
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); delete process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID; });

describe("native Atende C04 domain and transport", () => {
  it("permits only corporate owner/admin with a fresh same-user step-up", () => {
    process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID = source.tenant_id;
    const context = { tenantId: source.tenant_id, userId: "owner-a", role: "owner" as const, correlationId: "unit" };
    const proof = { userId: context.userId, verifiedAt: now };
    expect(() => requireAtendeLicenseAuthority(context, true, proof, now)).not.toThrow();
    for (const ctx of [{ ...context, tenantId: "foreign" }, { ...context, role: "viewer" as const }])
      expect(() => requireAtendeLicenseAuthority(ctx, true, proof, now)).toThrow();
    for (const p of [{ ...proof, userId: "other" }, { ...proof, verifiedAt: new Date(now.getTime() - 300_001) }, { ...proof, verifiedAt: new Date(now.getTime() + 1) }])
      expect(() => requireAtendeLicenseAuthority(context, true, p, now)).toThrow();
  });
  it("rejects financial facts, prices, alias identities and inferred periods from the browser", () => {
    const input = { planCode: "PRO_R1", localPlanCode: "PRO", sourceRef: "contract:approved-1" };
    expect(parseAtendeMapping(input)).toEqual(input);
    expect(parseAtendeMapping({ ...input, planCode: "PRO.C04_R1" }).planCode).toBe("PRO.C04_R1");
    expect(() => parseAtendeMapping({ ...input, amountMinor: 1 })).toThrow();
    expect(() => parseAtendeMapping({ ...input, planCode: "legacy.PRO" })).toThrow();
    expect(() => parseAtendeMapping({ ...input, planCode: "pro.c04_r1" })).toThrow();
    const terms = { operationId: randomUUID(), invoiceId: randomUUID(), sourceId: source.id, mappingId: randomUUID(),
      periodStart: apply.period_start, periodEnd: apply.period_end, providerCustomerRef: "cus_fixture", sourceRef: "contract:approved-1",
      expectedProjectionSha256: null, adoptionReference: null };
    expect(parseAtendePrepare(terms)).toEqual(terms);
    expect(() => parseAtendePrepare({ ...terms, settled_verified: true })).toThrow();
    expect(() => parseAtendePrepare({ ...terms, periodStart: undefined })).toThrow();
    expect(() => parseAtendePrepare({ ...terms, expectedProjectionSha256: "a".repeat(64) })).toThrow();
  });
  it("requires explicit C06 renewal, preserves strict C04 expiry and rejects gaps",()=>{
    const input={paidStart:"2027-01-01T00:00:00.000Z",paidEnd:"2027-02-01T00:00:00.000Z",lastRevision:1,currentStart:"2026-12-01T00:00:00.000Z",currentEnd:"2027-01-01T00:00:00.000Z"};
    const at=new Date(input.currentEnd);
    expect(()=>projectAtendePaidPeriod(input,at)).toThrow("same_plan_active_extension_required");
    expect(projectAtendePaidPeriod({...input,renewal:true},at)).toEqual({start:input.currentStart,end:input.paidEnd});
    expect(()=>projectAtendePaidPeriod({...input,renewal:true,paidStart:"2027-01-02T00:00:00.000Z"},at)).toThrow();
    expect(()=>projectAtendePaidPeriod({...input,renewal:true},new Date(input.paidEnd))).toThrow();
    expect(()=>projectAtendePaidPeriod({...input,renewal:true,lastRevision:0},at)).toThrow("renewal_existing_license_required");
  });
  it("allows initial active period and contiguous same-plan extension, with no implicit grace/reactivation", () => {
    expect(projectAtendePaidPeriod({ paidStart: apply.period_start, paidEnd: apply.period_end,
      lastRevision: 0, currentStart: null, currentEnd: null }, now)).toEqual({ start: apply.period_start, end: apply.period_end });
    const extension = { paidStart: apply.period_end, paidEnd: "2027-02-01T00:00:00.000Z", lastRevision: 1,
      currentStart: apply.period_start, currentEnd: apply.period_end };
    expect(projectAtendePaidPeriod(extension, now)).toEqual({ start: apply.period_start, end: extension.paidEnd });
    expect(() => projectAtendePaidPeriod(extension, new Date(apply.period_end))).toThrow();
    expect(() => projectAtendePaidPeriod({ ...extension, paidStart: "2027-01-02T00:00:00.000Z" }, now)).toThrow();
    expect(() => projectAtendePaidPeriod({ ...extension, paidStart: "2026-12-20T00:00:00.000Z" }, now)).toThrow();
  });
  it("does not inherit the read connector, legacy identity, foreign source or arbitrary HTTPS path", () => {
    expect(validateNativeLicenseSource(source)).toBe(authority.binding.origin);
    for (const change of [{ source_type: "atendevendeia-commercial-v1" }, { sync_mode: "pull" }, { secret_ref: "env://FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE" },
      { status: "revoked" }, { config: { baseUrl: "https://atende.example.invalid/path" } }, { config: { baseUrl: authority.binding.origin, windowDays: 7 } }])
      expect(() => validateNativeLicenseSource({ ...source, ...change })).toThrow();
  });
  it("registers the dedicated push source through existing registry with FM step-up", async () => {
    process.env.FM_COMMAND_PLATFORM_ORGANIZATION_ID = source.tenant_id;
    let creates = 0, slug = "atendevendeia";
    const sources: SourceRepository = { findById: async () => null, list: async () => [], create: async (tenantId, input) => {
      creates++; return { ...input, id: source.id, tenantId, status: "configured", config: input.config ?? {}, mappingVersion: input.mappingVersion ?? "v1" };
    } };
    const products = { findById: async () => ({ id: source.product_id, tenantId: source.tenant_id, slug, name: "Native Atende", status: "active" as const }),
      findBySlug: async () => null, list: async () => [], create: async () => { throw Error("unused"); } };
    const registry = new SourceRegistryService(sources, products), context = { tenantId: source.tenant_id, userId: "owner", role: "owner" as const, correlationId: "source-ci" };
    const proof = { userId: "owner", verifiedAt: new Date() };
    const input = { productId: source.product_id, name: "Native license", sourceType: ATENDE_LICENSE_SOURCE_TYPE,
      authoritativeDomain: "commercial-license", syncMode: "push" as const, secretRef: ATENDE_LICENSE_SECRET_REF,
      mappingVersion: COMMAND_LICENSE_APPLY_SCHEMA, config: { baseUrl: authority.binding.origin } };
    await expect(registry.register(context, input)).rejects.toThrow("step_up_required");
    await expect(registry.register(context, input, proof)).resolves.toMatchObject({ sourceType: ATENDE_LICENSE_SOURCE_TYPE, syncMode: "push" });
    await expect(registry.register(context, { ...input, secretRef: "file:fmcc-atendevendeia-commercial-read-binding" }, proof)).rejects.toThrow("product_source_binding_invalid");
    slug = "vendeatendeia";
    await expect(registry.register(context, input, proof)).rejects.toThrow("product_source_binding_invalid");
    await expect(registry.register(context, { ...input, sourceType: "generic" }, proof)).rejects.toThrow("product_source_binding_invalid");
    expect(creates).toBe(1);
  });
  it("signs immutable bytes and nonce32, validates exact ACK before accepting it", async () => {
    let checks = 0;
    const transport = new AtendeLicenseTransport({ clock: () => now.getTime(), bindings, fetcher: (async (url, init) => {
      expect(url).toBe(authority.binding.origin + "/internal/v1/command/licenses/apply");
      expect(init?.body).toBe(body); expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("x-fm-command-nonce")).toMatch(/^[a-f0-9]{32}$/);
      expect(new Headers(init?.headers).get("x-fm-command-generation")).toBe("1");
      return reply("apply", init!);
    }) as typeof fetch });
    const result = await transport.exchange("apply", source, body, async () => { checks++; });
    expect(result.receipt?.body_sha256).toBe(commandLicenseSha256(body)); expect(checks).toBe(3);
  });
  it("keeps receipt readback scoped to the original body and command ID", async () => {
    const transport = new AtendeLicenseTransport({ clock: () => now.getTime(), bindings, fetcher: (async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      expect(request.command_id).toBe(apply.command_id); expect(request.body_sha256).toBe(commandLicenseSha256(body));
      expect(request).not.toHaveProperty("plan_binding"); return reply("receipt", init!);
    }) as typeof fetch });
    expect((await transport.exchange("receipt", source, body, async () => {})).outcome).toBe("APPLIED");
  });
  it("rejects unsigned, mismatched scope, changed nonce, redirected and oversized responses", async () => {
    const responses = [
      () => new Response("{}", { headers: { "content-type": "application/json" } }),
      (init: RequestInit) => reply("apply", init, value => { value.scope = { ...apply.scope, local_tenant_id: "foreign" }; }),
      (init: RequestInit) => reply("apply", init, value => { value.request_nonce = "a".repeat(32); }),
      () => new Response("x".repeat(16_385), { headers: { "content-type": "application/json" } }),
    ];
    for (const response of responses) {
      const transport = new AtendeLicenseTransport({ bindings, fetcher: (async (_url, init) => response(init!)) as typeof fetch });
      await expect(transport.exchange("apply", source, body, async () => {})).rejects.toThrow();
    }
  });
  it("never treats a signed 409 as proof that no remote mutation committed", async () => {
    const transport = new AtendeLicenseTransport({ bindings, fetcher: (async (_url, init) => {
      const nonce = new Headers(init?.headers).get("x-fm-command-nonce")!, raw = Buffer.from('{"ok":false,"error":{"code":"CONFLICT"}}');
      return new Response(raw, { status: 409, headers: { "content-type": "application/json", "x-fm-command-response-signature": commandLicenseResponseSignature(secret, "apply", nonce, 409, raw) } });
    }) as typeof fetch });
    await expect(transport.exchange("apply", source, body, async () => {})).rejects.toThrow("remote_outcome_unknown");
  });
  it("rechecks private authority and aborts requests whose source/claim changed", async () => {
    let count = 0;
    const resolver = { resolve: () => ({ ...authority, fingerprint: ++count > 1 ? "changed" : "original" }) };
    const transport = new AtendeLicenseTransport({ bindings: resolver, fetcher: (async (_url, init) => reply("apply", init!)) as typeof fetch });
    await expect(transport.exchange("apply", source, body, async () => {})).rejects.toThrow("private_binding_changed");
    let calls = 0;
    const blocked = new AtendeLicenseTransport({ bindings, fetcher: (async () => { calls++; throw Error("unreachable"); }) as typeof fetch });
    await expect(blocked.exchange("apply", source, body, async () => { throw Error("claim lost"); })).rejects.toThrow("claim lost");
    expect(calls).toBe(0);
  });
  it("bounds a stalled body read by one overall deadline", async () => {
    const transport = new AtendeLicenseTransport({ bindings, timeoutMs: 20, fetcher: (async () => new Response(new ReadableStream({ start() {} }),
      { headers: { "content-type": "application/json" } })) as typeof fetch });
    await expect(transport.exchange("apply", source, body, async () => {})).rejects.toThrow("delivery_timeout");
  });
  it("reads only private native configuration, rejects C08 paths and rechecks expiration", () => {
    const dir = mkdtempSync(join(tmpdir(), "fmcc-atende-native-")); dirs.push(dir);
    const secretFile = join(dir, "key"), registryFile = join(dir, "bindings.json");
    writeFileSync(secretFile, secret, { mode: 0o600 });
    writeFileSync(registryFile, JSON.stringify({ schema_version: ATENDE_LICENSE_SENDER_SCHEMA,
      bindings: [{ ...authority.binding, secretFile }] }), { mode: 0o600 });
    const env = { NODE_ENV: "test" as const, FMCC_ATENDEVENDEIA_LICENSE_ENABLED: "true", FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE: registryFile };
    expect(new AtendeLicenseFileResolver(env, () => now.getTime()).resolve(source).secret).toBe(secret);
    expect(() => new AtendeLicenseFileResolver({ ...env, FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE: registryFile }).resolve(source)).toThrow();
    expect(() => new AtendeLicenseFileResolver(env, () => Date.parse(authority.binding.expiresAt)).resolve(source)).toThrow();
    const oldSecretFile = join(dir, "read-key"), oldRegistry = join(dir, "read-bindings.json");
    writeFileSync(oldSecretFile, secret, { mode: 0o600 });
    writeFileSync(oldRegistry, JSON.stringify({ schema_version: "fmcc.atendevendeia-read-bindings.v1",
      bindings: [{ keyId: "old-read-key", secretFile: oldSecretFile, enabled: false }] }), { mode: 0o600 });
    expect(() => new AtendeLicenseFileResolver({ ...env, FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE: oldRegistry },
      () => now.getTime()).resolve(source)).toThrow("separate_license_authority_required");
    chmodSync(secretFile, 0o644);
    expect(() => new AtendeLicenseFileResolver(env, () => now.getTime()).resolve(source)).toThrow();
  });
});
