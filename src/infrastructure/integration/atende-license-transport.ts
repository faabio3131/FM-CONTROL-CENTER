import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import {
  ATENDE_LICENSE_APPLY_PATH, ATENDE_LICENSE_RECEIPT_PATH, ATENDE_LICENSE_MAX_BYTES,
  canonicalLicenseJson, hashLicenseBody, isAtendeLicenseId, isAtendeLicenseIso,
  isAtendeLicenseSha256, isAtendeLicenseUuid, licenseRequestSignature, parseAtendeLicenseApply,
  parseAtendeLicenseReceipt, parseAtendeLicenseResult, sameAtendeLicenseScope, verifyLicenseResponseSignature,
  type AtendeLicensePath, type AtendeLicenseResult, type AtendeLicenseScope,
} from '@/domain/billing/atende-license-contract';

export const ATENDE_LICENSE_WRITE_SECRET_REF = 'file:fmcc-atendevendeia-license-write-binding';
export const ATENDE_LICENSE_BINDINGS_SCHEMA = 'fmcc.atendevendeia-license-bindings.v1';
const MAX_REGISTRY_BYTES = 262_144;
const MAX_TIMEOUT_MS = 15_000;

export interface AtendeLicenseBindingScope {
  readonly tenantId: string;
  readonly productId: string;
  readonly sourceId: string;
  readonly subscriptionId: string;
}
/** This snapshot comes from the governed source repository. Its URL alone is
 * never authority: it must match the current private allowlist and fingerprint. */
export interface AtendeLicenseBindingTarget extends AtendeLicenseBindingScope {
  readonly origin: string;
  readonly keyId: string;
  readonly secretRef: string;
  readonly configurationVersion: string;
}
export interface AtendeLicensePrivateBinding extends AtendeLicenseBindingScope {
  readonly origin: string;
  readonly keyId: string;
  readonly secretRef: typeof ATENDE_LICENSE_WRITE_SECRET_REF;
  readonly secretFile: string;
  readonly environment: 'production';
  readonly enabled: boolean;
  readonly expiresAt: string;
}
export interface AtendeLicenseBindingAuthority {
  readonly binding: AtendeLicenseBindingTarget & { readonly environment: 'production'; readonly expiresAt: string };
  readonly secret: string;
  readonly fingerprint: string;
}
export interface AtendeLicenseBindingResolver {
  resolve(scope: AtendeLicenseBindingScope): AtendeLicenseBindingAuthority;
}
/** After any possible send, failure is ambiguous. Never create a new command
 * from this error or treat NOT_FOUND as proof that an earlier send cannot commit. */
export class AtendeLicenseTransportError extends Error {
  constructor(readonly code: string, readonly outcome: 'NOT_SENT' | 'UNKNOWN', readonly retryable = false) {
    super('integration.atende_license_' + code);
    this.name = 'AtendeLicenseTransportError';
  }
}
function denied(code: string): never { throw new AtendeLicenseTransportError(code, 'NOT_SENT'); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return denied('configuration_invalid');
  return value as Record<string, unknown>;
}
function exact(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) denied('configuration_invalid');
}
export function atendeLicenseOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512) return denied('origin_invalid');
  let url: URL;
  try { url = new URL(value); } catch { return denied('origin_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash || value !== url.origin) return denied('origin_invalid');
  return value;
}
function validScope(scope: AtendeLicenseBindingScope): void {
  if (!isAtendeLicenseId(scope.tenantId) ||
      ![scope.productId, scope.sourceId, scope.subscriptionId].every(isAtendeLicenseUuid)) denied('scope_invalid');
}
const scopeKeys = ['tenantId', 'productId', 'sourceId', 'subscriptionId'] as const;
function sameScope(left: AtendeLicenseBindingScope, right: AtendeLicenseBindingScope): boolean {
  return scopeKeys.every(key => left[key] === right[key]);
}
function privateFile(path: unknown, minBytes: number, maxBytes: number): string {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || path.length > 4096 ||
      process.platform === 'win32' || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) return denied('configuration_invalid');
  let descriptor: number;
  try {
    if (realpathSync(path) !== path) return denied('configuration_invalid');
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch { return denied('configuration_invalid'); }
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || ![0o400, 0o600].includes(before.mode & 0o777) || before.nlink !== 1 ||
        typeof process.getuid !== 'function' || before.uid !== process.getuid() ||
        before.size < minBytes || before.size > maxBytes) return denied('configuration_invalid');
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(descriptor, bytes, size, bytes.length - size, size);
      if (read === 0) break;
      size += read;
    }
    const after = fstatSync(descriptor);
    if (size < minBytes || size > maxBytes || size !== before.size || after.size !== before.size ||
        after.mode !== before.mode || after.uid !== before.uid || after.nlink !== 1 ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || realpathSync(path) !== path) {
      return denied('configuration_invalid');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } catch { return denied('configuration_invalid'); }
  finally { closeSync(descriptor); }
}
function privateSecret(path: string): string {
  const secret = privateFile(path, 32, 4097).trim();
  if (secret.length < 32 || secret.length > 4096 || !/^[\x21-\x7e]+$/.test(secret)) return denied('configuration_invalid');
  return secret;
}

/** A separate write allowlist; C08 source types, registries and secret refs are
 * never accepted. No cache: expiry, key rotation and the kill switch are reread. */
export class FileLicenseBindingResolver implements AtendeLicenseBindingResolver {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private readonly clock: () => number = Date.now) {}
  resolve(scope: AtendeLicenseBindingScope): AtendeLicenseBindingAuthority {
    validScope(scope);
    if (this.env.FMCC_ATENDE_LICENSE_DISPATCH_ENABLED !== 'true') return denied('disabled');
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < 0) return denied('clock_invalid');
    let registry: Record<string, unknown>;
    try { registry = object(JSON.parse(privateFile(this.env.FMCC_ATENDE_LICENSE_BINDINGS_FILE, 2, MAX_REGISTRY_BYTES))); }
    catch { return denied('configuration_invalid'); }
    exact(registry, ['schema_version', 'bindings']);
    if (registry.schema_version !== ATENDE_LICENSE_BINDINGS_SCHEMA || !Array.isArray(registry.bindings) ||
        registry.bindings.length < 1 || registry.bindings.length > 100) return denied('configuration_invalid');
    const identities = new Set<string>(), keys = new Set<string>(), paths = new Set<string>(), secrets = new Set<string>();
    let selected: AtendeLicenseBindingAuthority | undefined;
    for (const value of registry.bindings) {
      const item = object(value);
      exact(item, ['tenantId', 'productId', 'sourceId', 'subscriptionId', 'origin', 'keyId', 'secretRef', 'secretFile', 'environment', 'enabled', 'expiresAt']);
      const binding = item as unknown as AtendeLicensePrivateBinding;
      validScope(binding);
      atendeLicenseOrigin(binding.origin);
      if (!isAtendeLicenseId(binding.keyId) || binding.secretRef !== ATENDE_LICENSE_WRITE_SECRET_REF ||
          binding.environment !== 'production' || typeof binding.enabled !== 'boolean' || !isAtendeLicenseIso(binding.expiresAt) ||
          typeof binding.secretFile !== 'string' || !isAbsolute(binding.secretFile) || normalize(binding.secretFile) !== binding.secretFile ||
          binding.secretFile.length > 4096) return denied('configuration_invalid');
      const identity = canonicalLicenseJson(scopeKeys.map(key => binding[key]));
      if (identities.has(identity) || keys.has(binding.keyId) || paths.has(binding.secretFile)) return denied('configuration_invalid');
      identities.add(identity); keys.add(binding.keyId); paths.add(binding.secretFile);
      if (!binding.enabled || Date.parse(binding.expiresAt) <= now) continue;
      const secret = privateSecret(binding.secretFile), digest = hashLicenseBody(secret);
      if (secrets.has(digest)) return denied('configuration_invalid');
      secrets.add(digest);
      if (sameScope(binding, scope)) {
        const fingerprint = createHash('sha256').update(canonicalLicenseJson(binding)).update('\0').update(secret).digest('hex');
        selected = { secret, fingerprint, binding: {
          tenantId: binding.tenantId, productId: binding.productId, sourceId: binding.sourceId, subscriptionId: binding.subscriptionId,
          origin: binding.origin, keyId: binding.keyId, secretRef: binding.secretRef, environment: binding.environment,
          expiresAt: binding.expiresAt, configurationVersion: fingerprint,
        } };
      }
    }
    return selected ?? denied('binding_denied');
  }
}

export interface AtendeLicenseNetworkRequest {
  readonly origin: string;
  readonly path: AtendeLicensePath;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  readonly signal: AbortSignal;
}
export interface AtendeLicenseNetworkResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Buffer;
}
/** Tests may supply a separate loopback TLS adapter. The production adapter
 * below has no environment switch, custom CA or private-address bypass. */
export interface AtendeLicenseNetworkPort {
  request(input: AtendeLicenseNetworkRequest): Promise<AtendeLicenseNetworkResponse>;
}

/** Conservative global-unicast policy. Also rejects mapped IPv4, transition
 * tunnels, documentation/benchmark ranges and all local/metadata destinations. */
export function isPublicAtendeLicenseAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(address === '168.63.129.16' || a === 0 || a === 10 || a === 127 || a >= 224 ||
      a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 ||
      a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 ||
      a === 192 && b === 0 && c === 0 || a === 192 && b === 0 && c === 2 ||
      a === 192 && b === 88 && c === 99 || a === 198 && (b === 18 || b === 19) ||
      a === 198 && b === 51 && c === 100 || a === 203 && b === 0 && c === 113);
  }
  if (isIP(address) !== 6 || address.includes('.')) return false;
  const halves = address.toLowerCase().split('::');
  const start = halves[0] ? halves[0].split(':') : [], end = halves[1] ? halves[1].split(':') : [];
  const words = halves.length === 1 ? start : [...start, ...Array(8 - start.length - end.length).fill('0'), ...end];
  const first = parseInt(words[0], 16), second = parseInt(words[1], 16);
  return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && first !== 0x3fff &&
    !(first === 0x2001 && (second <= 0x01ff || second === 0x0db8));
}

export class PinnedHttpsLicenseNetwork implements AtendeLicenseNetworkPort {
  async request(input: AtendeLicenseNetworkRequest): Promise<AtendeLicenseNetworkResponse> {
    const url = new URL(atendeLicenseOrigin(input.origin));
    if (input.path !== ATENDE_LICENSE_APPLY_PATH && input.path !== ATENDE_LICENSE_RECEIPT_PATH) return denied('path_invalid');
    const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
    let addresses: { address: string; family: number }[];
    try { addresses = await lookup(hostname, { all: true, verbatim: true }); }
    catch { throw new AtendeLicenseTransportError('dns_unavailable', 'NOT_SENT', true); }
    if (addresses.length < 1 || addresses.length > 32 || addresses.some(item => !isPublicAtendeLicenseAddress(item.address) ||
        isIP(item.address) !== item.family)) return denied('address_denied');
    if (input.signal.aborted) throw new AtendeLicenseTransportError('timeout', 'NOT_SENT', true);
    const pinned = addresses[0];
    // Passing a custom lookup pins the already-validated address. A second DNS
    // resolution at socket creation cannot redirect the request to a private IP.
    const pinnedLookup: LookupFunction = (_name, options, callback) => {
      if (options.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
      else callback(null, pinned.address, pinned.family);
    };
    return await new Promise<AtendeLicenseNetworkResponse>((resolve, reject) => {
      let finished = false;
      const fail = (code: string) => {
        if (finished) return;
        finished = true;
        reject(new AtendeLicenseTransportError(code, 'UNKNOWN', true));
      };
      const request = httpsRequest({
        protocol: 'https:', hostname, port: url.port || 443, path: input.path, method: 'POST',
        headers: { ...input.headers, 'content-length': String(input.body.byteLength) },
        lookup: pinnedLookup, family: pinned.family, agent: false, rejectUnauthorized: true,
        servername: isIP(hostname) ? undefined : hostname, signal: input.signal,
      }, response => {
        const length = response.headers['content-length'];
        if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > ATENDE_LICENSE_MAX_BYTES)) {
          fail('response_too_large'); response.destroy(); request.destroy(); return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > ATENDE_LICENSE_MAX_BYTES) { fail('response_too_large'); response.destroy(); request.destroy(); return; }
          chunks.push(chunk);
        });
        response.on('error', () => fail('network_unavailable'));
        response.on('aborted', () => fail('network_unavailable'));
        response.on('end', () => {
          if (finished) return;
          finished = true;
          const headers: Record<string, string | undefined> = {};
          for (const [name, value] of Object.entries(response.headers)) headers[name] = typeof value === 'string' ? value : undefined;
          resolve({ status: response.statusCode ?? 0, headers, body: Buffer.concat(chunks, size) });
        });
      });
      request.on('error', () => fail('network_unavailable'));
      request.end(input.body);
    });
  }
}

export interface AtendeLicenseTransportOptions {
  readonly bindings?: AtendeLicenseBindingResolver;
  readonly network?: AtendeLicenseNetworkPort;
  readonly clock?: () => number;
  readonly timeoutMs?: number;
}
export class AtendeLicenseTransport {
  private readonly bindings: AtendeLicenseBindingResolver;
  private readonly network: AtendeLicenseNetworkPort;
  private readonly clock: () => number;
  private readonly timeoutMs: number;
  constructor(options: AtendeLicenseTransportOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.bindings = options.bindings ?? new FileLicenseBindingResolver(process.env, this.clock);
    this.network = options.network ?? new PinnedHttpsLicenseNetwork();
    this.timeoutMs = options.timeoutMs ?? MAX_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > MAX_TIMEOUT_MS) denied('timeout_invalid');
  }
  apply(target: AtendeLicenseBindingTarget, immutableRawBody: Buffer): Promise<AtendeLicenseResult> {
    return this.exchange(target, immutableRawBody, ATENDE_LICENSE_APPLY_PATH);
  }
  receipt(target: AtendeLicenseBindingTarget, immutableRawQuery: Buffer): Promise<AtendeLicenseResult> {
    return this.exchange(target, immutableRawQuery, ATENDE_LICENSE_RECEIPT_PATH);
  }
  private authority(target: AtendeLicenseBindingTarget): AtendeLicenseBindingAuthority {
    validScope(target);
    const authority = this.bindings.resolve(target), bound = authority.binding;
    if (!sameScope(target, bound) || !isAtendeLicenseSha256(target.configurationVersion) ||
        target.configurationVersion !== authority.fingerprint || bound.configurationVersion !== authority.fingerprint ||
        target.origin !== bound.origin || target.keyId !== bound.keyId || target.secretRef !== ATENDE_LICENSE_WRITE_SECRET_REF ||
        target.secretRef !== bound.secretRef || bound.environment !== 'production' || !isAtendeLicenseIso(bound.expiresAt) ||
        Date.parse(bound.expiresAt) <= this.clock()) return denied('binding_changed');
    atendeLicenseOrigin(bound.origin);
    return authority;
  }
  private async exchange(target: AtendeLicenseBindingTarget, original: Buffer, path: AtendeLicensePath): Promise<AtendeLicenseResult> {
    let invoked = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = async (): Promise<AtendeLicenseResult> => {
      // Copy first: later caller mutation cannot change bytes already validated,
      // signed or persisted as the command's idempotency fingerprint.
      const body = Buffer.from(original);
      const parsed = path === ATENDE_LICENSE_APPLY_PATH ? parseAtendeLicenseApply(body) : parseAtendeLicenseReceipt(body);
      const scope: AtendeLicenseScope = parsed.scope;
      if (scope.command_tenant_id !== target.tenantId || scope.command_product_id !== target.productId ||
          scope.command_source_id !== target.sourceId || scope.subscription_id !== target.subscriptionId) return denied('scope_invalid');
      const authority = this.authority(target), nonce = randomBytes(16).toString('hex');
      const timestamp = String(Math.floor(this.clock() / 1000));
      const identity = { tenant: target.tenantId, product: target.productId, source: target.sourceId,
        keyId: authority.binding.keyId, timestamp, nonce };
      const signature = licenseRequestSignature(path, authority.secret, identity, body);
      const headers = {
        'content-type': 'application/json', accept: 'application/json', 'accept-encoding': 'identity',
        'x-fm-command-tenant': identity.tenant, 'x-fm-command-product': identity.product,
        'x-fm-command-source': identity.source, 'x-fm-command-key-id': identity.keyId,
        'x-fm-command-timestamp': timestamp, 'x-fm-command-nonce': nonce, 'x-fm-command-signature': signature,
      };
      invoked = true;
      const response = await this.network.request({ origin: authority.binding.origin, path, headers, body, signal: controller.signal });
      if (controller.signal.aborted) throw new AtendeLicenseTransportError('timeout', 'UNKNOWN', true);
      if (response.status !== 200) throw new AtendeLicenseTransportError('remote_unconfirmed', 'UNKNOWN', response.status === 429 || response.status >= 500);
      const contentLength = response.headers['content-length'];
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers['content-type'] ?? '') ||
          response.headers['content-encoding'] !== undefined && response.headers['content-encoding'] !== 'identity' ||
          !Buffer.isBuffer(response.body) || response.body.length < 2 || response.body.length > ATENDE_LICENSE_MAX_BYTES ||
          contentLength !== undefined && (!/^\d+$/.test(contentLength) || Number(contentLength) !== response.body.length)) {
        throw new AtendeLicenseTransportError('response_invalid', 'UNKNOWN');
      }
      verifyLicenseResponseSignature(path, authority.secret, nonce, response.status, response.body, response.headers['x-fm-command-response-signature']);
      const result = parseAtendeLicenseResult(response.body);
      const expectedHash = 'body_sha256' in parsed ? parsed.body_sha256 : hashLicenseBody(body);
      if (result.command_id !== parsed.command_id || result.body_sha256 !== expectedHash || !sameAtendeLicenseScope(result.scope, scope) ||
          path === ATENDE_LICENSE_APPLY_PATH && (result.result === 'NOT_FOUND' || result.receipt?.license_id !== ('license_id' in parsed ? parsed.license_id : undefined)) ||
          path === ATENDE_LICENSE_RECEIPT_PATH && result.result === 'APPLIED') {
        throw new AtendeLicenseTransportError('response_scope_invalid', 'UNKNOWN');
      }
      if (this.authority(target).fingerprint !== authority.fingerprint) throw new AtendeLicenseTransportError('binding_changed', 'UNKNOWN');
      return result;
    };
    try {
      return await Promise.race([work(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new AtendeLicenseTransportError('timeout', invoked ? 'UNKNOWN' : 'NOT_SENT', true));
        }, this.timeoutMs);
      })]);
    } catch (error) {
      if (error instanceof AtendeLicenseTransportError) {
        // A revoked file after a response cannot undo a remote commit.
        if (invoked && error.outcome === 'NOT_SENT' && error.code !== 'address_denied' && error.code !== 'dns_unavailable') {
          throw new AtendeLicenseTransportError(error.code, 'UNKNOWN', error.retryable);
        }
        throw error;
      }
      throw new AtendeLicenseTransportError(invoked ? 'response_unconfirmed' : 'request_invalid', invoked ? 'UNKNOWN' : 'NOT_SENT');
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  }
}
