import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { PinnedHttpsLicenseNetwork } from "./atende-license-network";
import { deny, validateNativeLicenseSource, type NativeLicenseSource } from "@/domain/billing/atende-native-license";
import {
  COMMAND_LICENSE_LIMITS, COMMAND_LICENSE_RECEIPT_SCHEMA, COMMAND_LICENSE_TRANSITION_SCHEMA, commandLicenseCanonicalJson, commandLicensePath,
  commandLicenseRequestSignature, commandLicenseResponseSignature, commandLicenseSha256,
  licenseExact, licenseId, licenseIso, licenseObject, parseCommandLicenseMutationBody, parseCommandLicenseJson,
  parseCommandLicenseResponse, type CommandLicenseMutationRequest, type CommandLicenseKind, type CommandLicenseResult,
} from "@/domain/integration/atendevendeia-license-contract";

export const ATENDE_LICENSE_SENDER_SCHEMA = "atendevendeia.command.license.sender-bindings.v1";
export interface AtendeLicenseSenderBinding {
  keyId: string; generation: number; commandTenantId: string; commandProductId: string;
  commandSourceId: string; origin: string; secretFile: string; enabled: boolean; expiresAt: string;
}
export interface AtendeLicenseSenderAuthority { binding: AtendeLicenseSenderBinding; secret: string; fingerprint: string }
export interface AtendeLicenseSenderResolver { resolve(source: NativeLicenseSource): AtendeLicenseSenderAuthority }

/** Open the private inode, disallow aliases/hardlinks and compare descriptor metadata
 * after a bounded read. Separate license paths and keys never inherit C08 grants. */
function privateFile(path: unknown, min: number, max: number): string {
  if (typeof path !== "string" || !isAbsolute(path) || normalize(path) !== path || path.length > 4096 ||
    process.platform === "win32" || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) deny("private_configuration_invalid", 503);
  let fd: number;
  try {
    if (realpathSync(path) !== path) deny("private_configuration_invalid", 503);
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch { return deny("private_configuration_invalid", 503); }
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || ![0o400, 0o600].includes(before.mode & 0o777) || before.nlink !== 1 ||
      typeof process.getuid !== "function" || before.uid !== process.getuid() || before.size < min || before.size > max)
      deny("private_configuration_invalid", 503);
    const bytes = Buffer.alloc(max + 1); let size = 0;
    while (size < bytes.length) { const n = readSync(fd, bytes, size, bytes.length - size, size); if (!n) break; size += n; }
    const after = fstatSync(fd);
    if (size < min || size > max || size !== before.size || after.size !== before.size || after.mode !== before.mode ||
      after.uid !== before.uid || after.nlink !== 1 || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
      realpathSync(path) !== path) deny("private_configuration_invalid", 503);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } catch { return deny("private_configuration_invalid", 503); } finally { closeSync(fd); }
}
export class AtendeLicenseFileResolver implements AtendeLicenseSenderResolver {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private readonly clock: () => number = Date.now) {}
  resolve(source: NativeLicenseSource): AtendeLicenseSenderAuthority {
    if (this.env.FMCC_ATENDEVENDEIA_LICENSE_ENABLED !== "true") deny("sender_disabled", 503);
    const origin = validateNativeLicenseSource(source);
    const path = this.env.FMCC_ATENDEVENDEIA_LICENSE_BINDINGS_FILE;
    if (path === this.env.FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE) deny("separate_license_authority_required", 503);
    const readKeys = new Set<string>(), readPaths = new Set<string>(), readSecrets = new Set<string>();
    // A deployed C08 registry is also checked for accidental credential reuse.
    // Its entries never become license grants, regardless of enablement.
    if (this.env.FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE) {
      const readRegistry = parseCommandLicenseJson(Buffer.from(privateFile(this.env.FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE,
        2, COMMAND_LICENSE_LIMITS.maxRegistryBytes)), COMMAND_LICENSE_LIMITS.maxRegistryBytes);
      if (!licenseObject(readRegistry) || !Array.isArray(readRegistry.bindings) || readRegistry.bindings.length > COMMAND_LICENSE_LIMITS.maxBindings)
        deny("separate_license_authority_required", 503);
      for (const read of readRegistry.bindings) {
        if (!licenseObject(read) || !licenseId(read.keyId) || typeof read.secretFile !== "string") deny("separate_license_authority_required", 503);
        readKeys.add(read.keyId); readPaths.add(read.secretFile);
        readSecrets.add(commandLicenseSha256(privateFile(read.secretFile, 32, COMMAND_LICENSE_LIMITS.maxSecretBytes + 1).trim()));
      }
    }
    const parsed = parseCommandLicenseJson(Buffer.from(privateFile(path, 2, COMMAND_LICENSE_LIMITS.maxRegistryBytes)), COMMAND_LICENSE_LIMITS.maxRegistryBytes);
    if (!licenseObject(parsed) || !licenseExact(parsed, ["schema_version", "bindings"]) ||
      parsed.schema_version !== ATENDE_LICENSE_SENDER_SCHEMA || !Array.isArray(parsed.bindings) ||
      parsed.bindings.length < 1 || parsed.bindings.length > COMMAND_LICENSE_LIMITS.maxBindings) deny("private_configuration_invalid", 503);
    const keys = new Set<string>(), scopes = new Set<string>(), paths = new Set<string>(), secrets = new Set<string>();
    let selected: AtendeLicenseSenderAuthority | undefined;
    for (const value of parsed.bindings) {
      if (!licenseObject(value) || !licenseExact(value, ["keyId", "generation", "commandTenantId", "commandProductId", "commandSourceId", "origin", "secretFile", "enabled", "expiresAt"]) ||
        ![value.keyId, value.commandTenantId, value.commandProductId, value.commandSourceId].every(licenseId) ||
        !Number.isSafeInteger(value.generation) || Number(value.generation) < 1 || !licenseIso(value.expiresAt) ||
        typeof value.enabled !== "boolean" || typeof value.secretFile !== "string" || typeof value.origin !== "string")
        deny("private_configuration_invalid", 503);
      const b = value as unknown as AtendeLicenseSenderBinding;
      if (readKeys.has(b.keyId) || readPaths.has(b.secretFile)) deny("separate_license_authority_required", 503);
      let url: URL; try { url = new URL(b.origin); } catch { return deny("private_configuration_invalid", 503); }
      if (url.protocol !== "https:" || url.origin !== b.origin || url.username || url.password) deny("private_configuration_invalid", 503);
      const scope = JSON.stringify([b.commandTenantId, b.commandProductId, b.commandSourceId]);
      if (keys.has(b.keyId) || scopes.has(scope) || paths.has(b.secretFile)) deny("private_configuration_invalid", 503);
      keys.add(b.keyId); scopes.add(scope); paths.add(b.secretFile);
      if (!b.enabled || Date.parse(b.expiresAt) <= this.clock()) continue;
      const secret = privateFile(b.secretFile, 32, COMMAND_LICENSE_LIMITS.maxSecretBytes + 1).trim();
      if (!/^[\x21-\x7e]{32,4096}$/.test(secret) || secrets.has(commandLicenseSha256(secret))) deny("private_configuration_invalid", 503);
      if (readSecrets.has(commandLicenseSha256(secret))) deny("separate_license_authority_required", 503);
      secrets.add(commandLicenseSha256(secret));
      if (b.commandTenantId === source.tenant_id && b.commandProductId === source.product_id && b.commandSourceId === source.id)
        selected = { binding: b, secret, fingerprint: commandLicenseSha256(commandLicenseCanonicalJson(b) + "\0" + secret) };
    }
    if (!selected || selected.binding.origin !== origin) deny("private_binding_denied", 503);
    return selected;
  }
}
export interface AtendeLicenseTransportPort {
  exchange(kind: CommandLicenseKind, source: NativeLicenseSource, immutableApplyBody: string,
    revalidate: (postIO?: boolean) => Promise<void>): Promise<CommandLicenseResult>;
}
export class AtendeLicenseTransport implements AtendeLicenseTransportPort {
  constructor(private readonly options: {
    fetcher?: typeof fetch; bindings?: AtendeLicenseSenderResolver; clock?: () => number; timeoutMs?: number;
  } = {}) {}
  async exchange(kind: CommandLicenseKind, source: NativeLicenseSource, immutableApplyBody: string,
    revalidate: (postIO?: boolean) => Promise<void>): Promise<CommandLicenseResult> {
    const apply: CommandLicenseMutationRequest = parseCommandLicenseMutationBody(Buffer.from(immutableApplyBody));
    validateNativeLicenseSource(source);
    if (apply.scope.command_tenant_id !== source.tenant_id || apply.scope.command_product_id !== source.product_id ||
      apply.scope.command_source_id !== source.id) deny("transport_scope_invalid", 403);
    const bodyHash = commandLicenseSha256(immutableApplyBody);
    if(kind==="fence"&&(apply.schema_version!==COMMAND_LICENSE_TRANSITION_SCHEMA||!["SUSPEND","MIGRATE_PLAN","REACTIVATE","REFUND_REVOKE"].includes(apply.action)))deny("suspension_fence_denied");
    const rawBody = kind !== "receipt" ? immutableApplyBody : commandLicenseCanonicalJson({
      schema_version: COMMAND_LICENSE_RECEIPT_SCHEMA, product_code: "ATENDEVENDEIA", command_id: apply.command_id,
      scope: apply.scope, license_id: apply.license_id, body_sha256: bodyHash,
    });
    const clock = this.options.clock ?? Date.now;
    const bindings = this.options.bindings ?? new AtendeLicenseFileResolver(process.env, clock);
    const controller = new AbortController(); let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined; let cancelled = false;
    const alive = () => { if (cancelled || controller.signal.aborted) deny("delivery_timeout", 503); };
    const operation = async () => {
      await revalidate(); alive();
      const authority = bindings.resolve(source), { binding, secret } = authority;
      const nonce = randomBytes(16).toString("hex"), timestamp = String(Math.floor(clock() / 1000));
      const identity = { tenant: source.tenant_id, product: source.product_id, source: source.id, keyId: binding.keyId, generation: binding.generation, timestamp, nonce };
      const signature = commandLicenseRequestSignature(secret, kind, identity, Buffer.from(rawBody));
      const target = binding.origin + commandLicensePath(kind);
      const requestOptions: RequestInit = {
        method: "POST", redirect: "error", cache: "no-store", signal: controller.signal,
        headers: { "content-type": "application/json", accept: "application/json",
          "x-fm-command-tenant": identity.tenant, "x-fm-command-product": identity.product,
          "x-fm-command-source": identity.source, "x-fm-command-key-id": identity.keyId,
          "x-fm-command-generation": String(identity.generation),
          "x-fm-command-timestamp": timestamp, "x-fm-command-nonce": nonce, "x-fm-command-signature": signature },
        body: rawBody,
      };
      // Production validates all DNS answers and pins the socket to the checked
      // public IP. Explicit injected fetchers are used by isolated TLS fixtures.
      const beforeSend = async () => {
        await revalidate(false); alive();
        if (bindings.resolve(source).fingerprint !== authority.fingerprint) deny("private_binding_changed", 503);
      };
      let response: Response;
      if (this.options.fetcher) { await beforeSend(); response = await this.options.fetcher(target, requestOptions); }
      else {
        const result = await new PinnedHttpsLicenseNetwork().request({
          origin: binding.origin, path: commandLicensePath(kind),
          headers: requestOptions.headers as Record<string, string>, body: Buffer.from(rawBody), signal: controller.signal, beforeSend,
        });
        const headers = Object.fromEntries(Object.entries(result.headers).filter((entry): entry is [string, string] => entry[1] !== undefined));
        response = new Response(new Uint8Array(result.body), { status: result.status, headers });
      }
      alive();
      const length = response.headers.get("content-length");
      if (response.redirected || (response.url && response.url !== target) ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get("content-type") ?? "") ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > COMMAND_LICENSE_LIMITS.maxResponseBytes)) || !response.body)
        deny("response_invalid", 503);
      reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      for (;;) {
        const part = await reader.read(); alive(); if (part.done) break;
        size += part.value.byteLength; if (size > COMMAND_LICENSE_LIMITS.maxResponseBytes) deny("response_too_large", 503);
        chunks.push(part.value);
      }
      const raw = Buffer.concat(chunks, size), received = response.headers.get("x-fm-command-response-signature") ?? "";
      const expected = commandLicenseResponseSignature(secret, kind, nonce, response.status, raw);
      if (!/^[a-f0-9]{64}$/.test(received) || !timingSafeEqual(Buffer.from(received, "hex"), Buffer.from(expected, "hex")))
        deny("response_signature_invalid", 503);
      // A signed error is still not evidence that apply did not commit remotely.
      if (response.status !== 200) deny("remote_outcome_unknown", 503);
      const result = parseCommandLicenseResponse(raw, { kind, scope: apply.scope, commandId: apply.command_id,
        nonce, licenseId: apply.license_id, bodySha256: bodyHash, revision: apply.revision,
        expectedRevision:apply.expected_revision,expectedProjectionSha256:apply.expected_projection_sha256??undefined });
      if (bindings.resolve(source).fingerprint !== authority.fingerprint) deny("private_binding_changed", 503);
      await revalidate(true); alive();
      if (bindings.resolve(source).fingerprint !== authority.fingerprint) deny("private_binding_changed", 503);
      return result.data;
    };
    try {
      return await Promise.race([operation(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { cancelled = true; controller.abort(); reject(new Error("atende.license.delivery_timeout")); },
          Math.min(this.options.timeoutMs ?? COMMAND_LICENSE_LIMITS.timeoutMs, COMMAND_LICENSE_LIMITS.timeoutMs));
      })]);
    } finally {
      cancelled = true; if (timer) clearTimeout(timer); controller.abort(); void reader?.cancel().catch(() => undefined);
    }
  }
}
