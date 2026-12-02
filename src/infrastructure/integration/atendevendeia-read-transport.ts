import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { RetryableConnectorError, type ConnectorContext, type SourceDefinition } from "@/domain/integration/contracts";
import {
  ATENDEVENDEIA_BINDINGS_SCHEMA, ATENDEVENDEIA_COMMERCIAL_SECRET_REF,
  ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, ATENDEVENDEIA_READ_PATH, ATENDEVENDEIA_READ_SCHEMA,
  ATENDEVENDEIA_REQUEST_SIGNATURE_DOMAIN, ATENDEVENDEIA_RESPONSE_SCHEMA,
  ATENDEVENDEIA_RESPONSE_SIGNATURE_DOMAIN, ATENDEVENDEIA_USAGE_SECRET_REF,
  ATENDEVENDEIA_USAGE_SOURCE_TYPE, type AtendeVendeiaReadDomain, type AtendeVendeiaReadKind,
} from "@/domain/integration/atendevendeia-read-contract";
import { assertAtendeVendeiaSourceBinding } from "@/domain/integration/atendevendeia-source-binding";

const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_REGISTRY_BYTES = 262_144;
const MAX_SECRET_BYTES = 4096;
const MAX_TIMEOUT_MS = 15_000;

export class AtendeVendeiaReadError extends Error {
  constructor(code: string) { super("integration.atendevendeia_" + code); this.name = "AtendeVendeiaReadError"; }
}
export function atendeReadFailure(code: string): never { throw new AtendeVendeiaReadError(code); }
export function atendeReadObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return atendeReadFailure("schema_invalid");
  return value as Record<string, unknown>;
}
export function atendeReadExactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    atendeReadFailure("schema_invalid");
  }
}
export function atendeReadId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}
export function atendeReadIso(value: unknown): value is string {
  return typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}
export function atendeReadCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function sha256(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }

/** Origin is an explicit server binding, never an inferred SaaS route or redirect. */
export function atendeReadOrigin(value: unknown): string {
  if (typeof value !== "string" || value.length > 512) return atendeReadFailure("origin_invalid");
  let url: URL;
  try { url = new URL(value); } catch { return atendeReadFailure("origin_invalid"); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash || value !== url.origin) return atendeReadFailure("origin_invalid");
  return value;
}

function privateFile(path: unknown, minBytes: number, maxBytes: number): string {
  if (typeof path !== "string" || !isAbsolute(path) || normalize(path) !== path || path.length > 4096 ||
      process.platform === "win32" || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) {
    return atendeReadFailure("configuration_invalid");
  }
  let fd: number;
  try {
    // Reject both a final symlink and parent-directory aliases. The descriptor
    // is inspected again after its bounded read to reject in-place mutation.
    if (realpathSync(path) !== path) return atendeReadFailure("configuration_invalid");
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch { return atendeReadFailure("configuration_invalid"); }
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || ![0o400, 0o600].includes(before.mode & 0o777) || before.nlink !== 1 ||
        typeof process.getuid !== "function" || before.uid !== process.getuid() ||
        before.size < minBytes || before.size > maxBytes) return atendeReadFailure("configuration_invalid");
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const n = readSync(fd, buffer, bytes, buffer.length - bytes, bytes);
      if (n === 0) break;
      bytes += n;
    }
    const after = fstatSync(fd);
    if (bytes < minBytes || bytes > maxBytes || bytes !== before.size || after.size !== before.size ||
        after.mode !== before.mode || after.uid !== before.uid || after.nlink !== 1 ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || realpathSync(path) !== path) {
      return atendeReadFailure("configuration_invalid");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes));
  } catch { return atendeReadFailure("configuration_invalid"); }
  finally { closeSync(fd); }
}
function readSecret(path: string): string {
  const secret = privateFile(path, 32, MAX_SECRET_BYTES + 1).trim();
  if (secret.length < 32 || secret.length > MAX_SECRET_BYTES || !/^[\x21-\x7e]+$/.test(secret)) {
    return atendeReadFailure("configuration_invalid");
  }
  return secret;
}

export interface AtendeVendeiaReadBinding {
  readonly keyId: string;
  readonly commandTenantId: string;
  readonly commandProductId: string;
  readonly commandSourceId: string;
  readonly kind: AtendeVendeiaReadDomain;
  readonly origin: string;
  readonly secretFile: string;
  readonly enabled: boolean;
  readonly expiresAt: string;
}
export interface AtendeVendeiaReadAuthority {
  readonly binding: AtendeVendeiaReadBinding;
  readonly secret: string;
  readonly fingerprint: string;
}
export interface AtendeVendeiaBindingResolver {
  resolve(source: SourceDefinition, domain: AtendeVendeiaReadDomain): AtendeVendeiaReadAuthority;
}

/** No cache: removal, expiry, key rotation and kill switch apply to every read. */
export class AtendeVendeiaFileBindingResolver implements AtendeVendeiaBindingResolver {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private readonly clock: () => number = Date.now) {}
  resolve(source: SourceDefinition, domain: AtendeVendeiaReadDomain): AtendeVendeiaReadAuthority {
    if (this.env.FMCC_ATENDEVENDEIA_READ_ENABLED !== "true") return atendeReadFailure("disabled");
    let raw: Record<string, unknown>;
    try { raw = atendeReadObject(JSON.parse(privateFile(this.env.FMCC_ATENDEVENDEIA_READ_BINDINGS_FILE, 2, MAX_REGISTRY_BYTES))); }
    catch { return atendeReadFailure("configuration_invalid"); }
    atendeReadExactKeys(raw, ["schema_version", "bindings"]);
    if (raw.schema_version !== ATENDEVENDEIA_BINDINGS_SCHEMA || !Array.isArray(raw.bindings) ||
        raw.bindings.length < 1 || raw.bindings.length > 100) return atendeReadFailure("configuration_invalid");
    const keyIds = new Set<string>(), scopes = new Set<string>(), paths = new Set<string>(), secrets = new Set<string>();
    let selected: AtendeVendeiaReadAuthority | undefined;
    for (const value of raw.bindings) {
      const b = atendeReadObject(value);
      atendeReadExactKeys(b, ["keyId", "commandTenantId", "commandProductId", "commandSourceId", "kind", "origin", "secretFile", "enabled", "expiresAt"]);
      if (![b.keyId, b.commandTenantId, b.commandProductId, b.commandSourceId].every(atendeReadId) ||
          (b.kind !== "commercial" && b.kind !== "usage") || typeof b.enabled !== "boolean" ||
          !atendeReadIso(b.expiresAt) || typeof b.secretFile !== "string" ||
          !isAbsolute(b.secretFile) || normalize(b.secretFile) !== b.secretFile || b.secretFile.length > 4096) {
        return atendeReadFailure("configuration_invalid");
      }
      const binding: AtendeVendeiaReadBinding = {
        keyId: b.keyId as string, commandTenantId: b.commandTenantId as string,
        commandProductId: b.commandProductId as string, commandSourceId: b.commandSourceId as string,
        kind: b.kind, origin: atendeReadOrigin(b.origin), secretFile: b.secretFile,
        enabled: b.enabled, expiresAt: b.expiresAt,
      };
      const scope = JSON.stringify([binding.commandTenantId, binding.commandProductId, binding.commandSourceId]);
      if (keyIds.has(binding.keyId) || scopes.has(scope) || paths.has(binding.secretFile)) {
        return atendeReadFailure("configuration_invalid");
      }
      keyIds.add(binding.keyId); scopes.add(scope); paths.add(binding.secretFile);
      if (!binding.enabled || Date.parse(binding.expiresAt) <= this.clock()) continue;
      const secret = readSecret(binding.secretFile), secretHash = sha256(secret);
      if (secrets.has(secretHash)) return atendeReadFailure("configuration_invalid");
      secrets.add(secretHash);
      if (binding.commandTenantId === source.tenantId && binding.commandProductId === source.productId &&
          binding.commandSourceId === source.id && binding.kind === domain) {
        selected = { binding, secret, fingerprint: sha256(JSON.stringify(binding) + "\0" + secret) };
      }
    }
    if (!selected || selected.binding.origin !== source.config.baseUrl) return atendeReadFailure("binding_denied");
    return selected;
  }
}

export type AtendeVendeiaSourceVerifier = (source: SourceDefinition) => Promise<void>;
export async function verifyPersistedAtendeVendeiaSource(source: SourceDefinition): Promise<void> {
  const [{ PostgresSourceRepository }, { PostgresProductRepository }] = await Promise.all([
    import("@/infrastructure/integration/postgres-repositories"),
    import("@/infrastructure/products/postgres-product-repository"),
  ]);
  if (!source.productId) return atendeReadFailure("source_binding_invalid");
  const [persisted, product] = await Promise.all([
    new PostgresSourceRepository().findById(source.tenantId, source.id),
    new PostgresProductRepository().findById(source.tenantId, source.productId),
  ]);
  assertAtendeVendeiaSourceBinding(source, persisted, product);
}

export interface AtendeVendeiaTransportOptions {
  readonly fetcher?: typeof fetch;
  readonly clock?: () => number;
  readonly bindings?: AtendeVendeiaBindingResolver;
  readonly verifySource?: AtendeVendeiaSourceVerifier;
}
export function validateAtendeVendeiaSource(source: SourceDefinition, domain: AtendeVendeiaReadDomain): void {
  const commercial = domain === "commercial";
  const sourceType = commercial ? ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE : ATENDEVENDEIA_USAGE_SOURCE_TYPE;
  if (![source.id, source.tenantId, source.productId].every(atendeReadId) || source.sourceType !== sourceType ||
      source.mappingVersion !== sourceType || source.authoritativeDomain !== (commercial ? "commercial" : "operational-usage") ||
      source.syncMode !== "pull" || source.secretRef !== (commercial ? ATENDEVENDEIA_COMMERCIAL_SECRET_REF : ATENDEVENDEIA_USAGE_SECRET_REF)) {
    return atendeReadFailure("source_binding_invalid");
  }
  const keys = Object.keys(source.config);
  if (!keys.includes("baseUrl") || keys.some(key => !["baseUrl", ...(commercial ? [] : ["windowDays", "quotaEnabled"])].includes(key))) {
    return atendeReadFailure("source_binding_invalid");
  }
  if (Object.hasOwn(source.config, "quotaEnabled") && typeof source.config.quotaEnabled !== "boolean") return atendeReadFailure("source_binding_invalid");
  atendeReadOrigin(source.config.baseUrl);
  if (Object.hasOwn(source.config, "windowDays") && (!Number.isSafeInteger(source.config.windowDays) ||
      Number(source.config.windowDays) < 1 || Number(source.config.windowDays) > 31)) return atendeReadFailure("source_binding_invalid");
}

export class AtendeVendeiaReadTransport {
  private readonly fetcher: typeof fetch;
  private readonly clock: () => number;
  private readonly bindings: AtendeVendeiaBindingResolver;
  private readonly verifySource: AtendeVendeiaSourceVerifier;
  constructor(options: AtendeVendeiaTransportOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
    this.clock = options.clock ?? Date.now;
    this.bindings = options.bindings ?? new AtendeVendeiaFileBindingResolver(process.env, this.clock);
    this.verifySource = options.verifySource ?? verifyPersistedAtendeVendeiaSource;
  }
  async read(context: ConnectorContext, source: SourceDefinition, domain: AtendeVendeiaReadDomain, kind: AtendeVendeiaReadKind): Promise<{asOf: string; data: unknown}> {
    validateAtendeVendeiaSource(source, domain);
    if (context.tenantId !== source.tenantId || (kind !== domain && kind !== "health" && !(kind === "quota" && domain === "usage" && source.config.quotaEnabled === true)) ||
        !Number.isSafeInteger(context.timeoutMs) || context.timeoutMs <= 0) return atendeReadFailure("scope_invalid");
    const startedAt = this.clock(), timeoutMs = Math.min(context.timeoutMs, MAX_TIMEOUT_MS);
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const operation = async () => {
      await this.verifySource(source);
      const authority = this.bindings.resolve(source, domain);
      const nonce = randomBytes(16).toString("hex"), timestamp = String(Math.floor(this.clock() / 1000));
      const rawBody = JSON.stringify({
        schema_version: ATENDEVENDEIA_READ_SCHEMA, kind,
        ...(kind === "usage" ? { window_days: source.config.windowDays ?? 7 } : {}),
      });
      const { binding, secret } = authority;
      const signature = createHmac("sha256", Buffer.from(secret, "utf8")).update([
        ATENDEVENDEIA_REQUEST_SIGNATURE_DOMAIN, "POST", ATENDEVENDEIA_READ_PATH,
        binding.commandTenantId, binding.commandProductId, binding.commandSourceId,
        binding.keyId, timestamp, nonce, sha256(rawBody),
      ].join("\n"), "utf8").digest("hex");
      let response: Response;
      try {
        response = await this.fetcher(binding.origin + ATENDEVENDEIA_READ_PATH, {
          method: "POST", redirect: "error", cache: "no-store", signal: controller.signal,
          headers: {
            "content-type": "application/json", accept: "application/json",
            "x-fm-command-tenant": binding.commandTenantId, "x-fm-command-product": binding.commandProductId,
            "x-fm-command-source": binding.commandSourceId, "x-fm-command-key-id": binding.keyId,
            "x-fm-command-timestamp": timestamp, "x-fm-command-nonce": nonce, "x-fm-command-signature": signature,
          }, body: rawBody,
        });
      } catch { throw new RetryableConnectorError("integration.atendevendeia_network_unavailable"); }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 429 || response.status >= 500) throw new RetryableConnectorError("integration.atendevendeia_remote_unavailable");
        return atendeReadFailure("response_denied");
      }
      const length = response.headers.get("content-length");
      if (response.redirected || (response.url && response.url !== binding.origin + ATENDEVENDEIA_READ_PATH) ||
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get("content-type") ?? "") ||
          (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        return atendeReadFailure("response_invalid");
      }
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > MAX_RESPONSE_BYTES) return atendeReadFailure("response_too_large");
        chunks.push(next.value);
      }
      if (size === 0) return atendeReadFailure("response_invalid");
      const raw = Buffer.concat(chunks, size), received = response.headers.get("x-fm-command-response-signature") ?? "";
      if (!/^[a-f0-9]{64}$/.test(received)) return atendeReadFailure("response_signature_invalid");
      const expected = createHmac("sha256", Buffer.from(secret, "utf8")).update([
        ATENDEVENDEIA_RESPONSE_SIGNATURE_DOMAIN, nonce, String(response.status), sha256(raw),
      ].join("\n"), "utf8").digest();
      if (!timingSafeEqual(expected, Buffer.from(received, "hex"))) return atendeReadFailure("response_signature_invalid");
      // Signature precedes decoding and parsing. An unsigned error is never a snapshot.
      let envelope: Record<string, unknown>;
      try { envelope = atendeReadObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))); }
      catch { return atendeReadFailure("response_invalid"); }
      atendeReadExactKeys(envelope, ["schema_version", "kind", "scope", "as_of", "request_nonce", "data"]);
      const scope = atendeReadObject(envelope.scope);
      atendeReadExactKeys(scope, ["command_tenant_id", "command_product_id", "command_source_id"]);
      const now = this.clock();
      if (envelope.schema_version !== ATENDEVENDEIA_RESPONSE_SCHEMA || envelope.kind !== kind ||
          scope.command_tenant_id !== source.tenantId || scope.command_product_id !== source.productId ||
          scope.command_source_id !== source.id || envelope.request_nonce !== nonce || !atendeReadIso(envelope.as_of) ||
          Date.parse(envelope.as_of) < Math.max(startedAt - 30_000, now - 300_000) ||
          Date.parse(envelope.as_of) > now + 30_000) return atendeReadFailure("response_scope_invalid");
      const latest = this.bindings.resolve(source, domain);
      if (latest.fingerprint !== authority.fingerprint) return atendeReadFailure("binding_changed");
      await this.verifySource(source);
      // Recheck the private authority after the database await as well.
      if (this.bindings.resolve(source, domain).fingerprint !== authority.fingerprint) return atendeReadFailure("binding_changed");
      return { asOf: envelope.as_of, data: envelope.data };
    };
    try {
      return await Promise.race([operation(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new AtendeVendeiaReadError("timeout")); }, timeoutMs);
      })]);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
      void reader?.cancel().catch(() => undefined);
    }
  }
}
