import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, chownSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AtendeVendeiaFileBindingResolver, AtendeVendeiaReadTransport,
  type AtendeVendeiaReadBinding,
} from "@/infrastructure/integration/atendevendeia-read-transport";
import { AtendeVendeiaCommercialConnector, AtendeVendeiaOperationalUsageConnector } from "@/infrastructure/integration/atendevendeia-read-connectors";
import { asOf, now, ctx, nativeSource, commercialSnapshot, usageSnapshot, signedResponse } from "./helpers/atendevendeia-read-fixtures";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function harness(domain: "commercial" | "usage" = "commercial") {
  const dir = mkdtempSync(join(tmpdir(), "fmcc-atende-test-")); directories.push(dir);
  const secret = randomBytes(32).toString("hex"), secretFile = join(dir, "read.key"), registryFile = join(dir, "bindings.json");
  writeFileSync(secretFile, secret + "\n", { mode: 0o600 });
  const source = nativeSource(domain);
  const binding: AtendeVendeiaReadBinding = { keyId: "read_alpha", commandTenantId: source.tenantId, commandProductId: source.productId!,
    commandSourceId: source.id, kind: domain, origin: String(source.config.baseUrl), secretFile, enabled: true, expiresAt: "2026-12-31T00:00:00.000Z" };
  const registry = { schema_version: "fmcc.atendevendeia-read-bindings.v1", bindings: [binding] };
  const save = (value: unknown = registry) => writeFileSync(registryFile, JSON.stringify(value), { mode: 0o600 }); save();
  const env = { NODE_ENV: "test" as const, FMCC_ATENDEVENDEIA_READ_ENABLED: "true", FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE: registryFile };
  const bindings = new AtendeVendeiaFileBindingResolver(env, () => now), verifySource = vi.fn(async (): Promise<void> => undefined);
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => signedResponse(init!, secret,
    domain === "commercial" ? commercialSnapshot() : usageSnapshot(Number(source.config.windowDays ?? 7))));
  const options = { bindings, verifySource, fetcher: fetcher as typeof fetch, clock: () => now };
  const client = new AtendeVendeiaReadTransport(options);
  return { dir, source, secret, secretFile, registryFile, binding, registry, save, env, bindings, verifySource, fetcher, options, client };
}

describe("AtendeVendeIA native C08 private binding and signed transport", () => {
  it("signs the exact method/path/body and scope with a fresh nonce for every read", async () => {
    const h = harness();
    const c = new AtendeVendeiaCommercialConnector(h.options);
    const first = await c.pull(ctx, h.source), second = await c.pull(ctx, h.source, first.nextCursor);
    expect(first.facts).toHaveLength(1); expect(second.facts).toEqual([]);
    expect(h.verifySource).toHaveBeenCalledTimes(4);
    const nonces = new Set<string>();
    for (const [url, init] of h.fetcher.mock.calls) {
      expect(url).toBe("https://atende.example.test/internal/v1/command/read");
      expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
      const headers = new Headers(init!.headers), nonce = headers.get("x-fm-command-nonce")!;
      expect(nonce).toMatch(/^[a-f0-9]{32}$/); nonces.add(nonce);
      expect(headers.has("authorization")).toBe(false);
      expect(JSON.parse(String(init!.body))).toEqual({ schema_version: "atendevendeia.command.read.v1", kind: "commercial" });
      expect(headers.get("x-fm-command-signature")).toBe(createHmac("sha256", Buffer.from(h.secret, "utf8")).update([
        "ATENDEVENDEIA-COMMAND-READ-V1", "POST", "/internal/v1/command/read", "fm_alpha", "product_alpha", "source_commercial",
        "read_alpha", String(now / 1000), nonce, createHash("sha256").update(String(init!.body)).digest("hex"),
      ].join("\n"), "utf8").digest("hex"));
    }
    expect(nonces.size).toBe(2);
    expect(JSON.stringify(first)).not.toContain(h.secret);
    expect(JSON.stringify(first)).not.toContain(h.secretFile);
  });
  it("reads usage with separate source, key, secret, kind and explicit default window", async () => {
    const h = harness("usage"), c = new AtendeVendeiaOperationalUsageConnector(h.options);
    expect((await c.pull(ctx, h.source)).facts[0].factType).toBe("atendevendeia.operational_usage.snapshot");
    expect(JSON.parse(String(h.fetcher.mock.calls[0][1]!.body))).toMatchObject({ kind: "usage", window_days: 7 });
    const result = await c.pull(ctx, h.source);
    expect((await c.pull(ctx, h.source, result.nextCursor)).facts).toEqual([]);
  });
  it("health is signed and validates the declared read-only domain", async () => {
    const h = harness();
    h.fetcher.mockImplementation(async (_url, init) => signedResponse(init!, h.secret, { status: "ok", product_code: "ATENDEVENDEIA", read_only: true, capabilities: ["commercial", "health"] }));
    expect(await new AtendeVendeiaCommercialConnector(h.options).health(ctx, h.source)).toBe("healthy");
    h.fetcher.mockImplementation(async (_url, init) => signedResponse(init!, h.secret, { status: "ok", product_code: "ATENDEVENDEIA", read_only: true, capabilities: ["health", "usage"] }));
    expect(await new AtendeVendeiaCommercialConnector(h.options).health(ctx, h.source)).toBe("unavailable");
  });
  it.each(["false", "", undefined])("is disabled without exact true (%s)", async flag => {
    const h = harness(); h.env.FMCC_ATENDEVENDEIA_READ_ENABLED = flag as string;
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.toThrow("atendevendeia_disabled");
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([
    { tenantId: "foreign" }, { productId: "other" }, { id: "foreign" }, { sourceType: "vendeatendeia" },
    { mappingVersion: "v2" }, { authoritativeDomain: "billing" }, { syncMode: "webhook" }, { secretRef: "env:OTHER" },
    { config: { baseUrl: "http://atende.example.test" } }, { config: { baseUrl: "https://atende.example.test/" } },
    { config: { baseUrl: "https://atende.example.test/path" } }, { config: { baseUrl: "https://user:pass@atende.example.test" } },
    { config: { baseUrl: "https://evil.example.test" } }, { config: { baseUrl: "https://atende.example.test", token: "bad" } },
  ])("rejects source/tenant/origin spoof before fetch %j", async change => {
    const h = harness();
    await expect(h.client.read(ctx, { ...h.source, ...change } as typeof h.source, "commercial", "commercial")).rejects.toThrow();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([0, 32, 1.5, "7"]) ("rejects invalid usage window %s", async windowDays => {
    const h = harness("usage");
    await expect(h.client.read(ctx, { ...h.source, config: { ...h.source.config, windowDays } }, "usage", "usage")).rejects.toThrow();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("does not accept commercial credentials for usage", async () => {
    const h = harness();
    await expect(h.client.read(ctx, h.source, "commercial", "usage")).rejects.toThrow();
    await expect(h.client.read(ctx, nativeSource("usage"), "usage", "usage")).rejects.toThrow();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it.each([
    { schema_version: "other" }, { kind: "usage" }, { request_nonce: "0".repeat(32) }, { extra: "private" },
    { scope: { command_tenant_id: "other", command_product_id: "product_alpha", command_source_id: "source_commercial" } },
    { scope: { command_tenant_id: "fm_alpha", command_product_id: "other", command_source_id: "source_commercial" } },
    { scope: { command_tenant_id: "fm_alpha", command_product_id: "product_alpha", command_source_id: "other" } },
    { as_of: "2026-11-30T11:59:29.999Z" }, { as_of: "2026-11-30T12:00:30.001Z" }, { as_of: "2026-11-30T12:00:00Z" },
  ])("rejects even a correctly signed wrong response scope or time %j", async change => {
    const h = harness(); h.fetcher.mockImplementation(async (_url, init) => signedResponse(init!, h.secret, commercialSnapshot(), change));
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.toThrow();
  });
  it("verifies raw response HMAC before JSON parsing and never accepts a replayed response", async () => {
    const h = harness();
    h.fetcher.mockImplementation(async () => new Response("not JSON", { headers: { "content-type": "application/json", "x-fm-command-response-signature": "a".repeat(64) } }));
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.toThrow("response_signature_invalid");
    let saved: Response;
    h.fetcher.mockImplementation(async (_url, init) => { saved = signedResponse(init!, h.secret, commercialSnapshot()); return saved.clone(); });
    await h.client.read(ctx, h.source, "commercial", "commercial");
    h.fetcher.mockImplementation(async () => saved.clone());
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.toThrow("response_signature_invalid");
  });
  it.each([301, 401, 403, 429, 503])("does not turn unsigned status %s into an empty snapshot", async status => {
    const h = harness(); h.fetcher.mockImplementation(async () => new Response('{"ok":false,"error":{"code":"PRIVATE_ERROR"}}', { status }));
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.not.toThrow("PRIVATE_ERROR");
  });
  it.each(["disable", "expire", "key", "origin", "secret"]) ("rejects %s during network I/O", async change => {
    const h = harness(); h.fetcher.mockImplementation(async (_url, init) => {
      if (change === "disable") h.save({ ...h.registry, bindings: [{ ...h.binding, enabled: false }] });
      if (change === "expire") h.save({ ...h.registry, bindings: [{ ...h.binding, expiresAt: asOf }] });
      if (change === "key") h.save({ ...h.registry, bindings: [{ ...h.binding, keyId: "read_rotated" }] });
      if (change === "origin") h.save({ ...h.registry, bindings: [{ ...h.binding, origin: "https://rotated.example.test" }] });
      if (change === "secret") writeFileSync(h.secretFile, randomBytes(32).toString("hex"));
      return signedResponse(init!, h.secret, commercialSnapshot());
    });
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.toThrow();
  });
  it("rechecks persistent product/source authority after I/O and never returns a revoked snapshot", async () => {
    const h = harness(); h.verifySource.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("revoked"));
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.toThrow("revoked");
    expect(h.verifySource).toHaveBeenCalledTimes(2);
  });
  it("rechecks file authority after waiting for persistent authority", async () => {
    const h = harness(); let count = 0;
    h.verifySource.mockImplementation(async () => { if (++count === 2) h.env.FMCC_ATENDEVENDEIA_READ_ENABLED = "false"; });
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.toThrow("disabled");
  });
  it.each(["mode", "symlink", "hardlink", "oversize", "empty", "invalid_utf8", "space_inside"]) ("rejects unsafe secret file %s", async mode => {
    const h = harness();
    if (mode === "mode") chmodSync(h.secretFile, 0o644);
    if (mode === "symlink") { const target = join(h.dir, "target.key"); writeFileSync(target, h.secret, { mode: 0o600 }); rmSync(h.secretFile); symlinkSync(target, h.secretFile); }
    if (mode === "hardlink") linkSync(h.secretFile, join(h.dir, "linked.key"));
    if (mode === "oversize") writeFileSync(h.secretFile, "x".repeat(4098));
    if (mode === "empty") writeFileSync(h.secretFile, "");
    if (mode === "invalid_utf8") writeFileSync(h.secretFile, Buffer.alloc(64, 255));
    if (mode === "space_inside") writeFileSync(h.secretFile, "x".repeat(32) + " " + "y".repeat(32));
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.toThrow();
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it("rejects a private file owned by another OS identity", () => {
    if (process.getuid?.() !== 0) return;
    const h = harness(); chownSync(h.secretFile, 65534, 65534);
    expect(() => h.bindings.resolve(h.source, "commercial")).toThrow("configuration_invalid");
  });
  it("rejects registry symlinks, permissive mode, unknown keys and duplicate scopes", () => {
    const h = harness(); chmodSync(h.registryFile, 0o644);
    expect(() => h.bindings.resolve(h.source, "commercial")).toThrow(); chmodSync(h.registryFile, 0o600);
    h.save({ ...h.registry, extra: "hidden" }); expect(() => h.bindings.resolve(h.source, "commercial")).toThrow();
    h.save({ ...h.registry, bindings: [h.binding, { ...h.binding, keyId: "second" }] }); expect(() => h.bindings.resolve(h.source, "commercial")).toThrow();
    const target = join(h.dir, "registry-target.json"); writeFileSync(target, readFileSync(h.registryFile), { mode: 0o600 });
    rmSync(h.registryFile); symlinkSync(target, h.registryFile); expect(() => h.bindings.resolve(h.source, "commercial")).toThrow();
  });
  it("rejects a shared secret across independent sources and domains", () => {
    const h = harness(), other = join(h.dir, "other.key"); writeFileSync(other, h.secret, { mode: 0o600 });
    h.save({ ...h.registry, bindings: [h.binding, { ...h.binding, commandSourceId: "source_usage", keyId: "usage_key", kind: "usage", secretFile: other }] });
    expect(() => h.bindings.resolve(h.source, "commercial")).toThrow("configuration_invalid");
  });
  it("bounds streamed bytes and one deadline across headers, body and verification", async () => {
    const h = harness();
    h.fetcher.mockImplementation(async () => new Response("x".repeat(1_048_577), { headers: { "content-type": "application/json" } }));
    await expect(h.client.read(ctx, h.source, "commercial", "commercial")).rejects.toThrow("response_too_large");
    h.fetcher.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("{")); } }), { headers: { "content-type": "application/json" } }));
    await expect(h.client.read({ ...ctx, timeoutMs: 30 }, h.source, "commercial", "commercial")).rejects.toThrow("timeout");
    h.verifySource.mockImplementation(async () => new Promise<void>(() => undefined));
    await expect(h.client.read({ ...ctx, timeoutMs: 30 }, h.source, "commercial", "commercial")).rejects.toThrow("timeout");
  });
});
