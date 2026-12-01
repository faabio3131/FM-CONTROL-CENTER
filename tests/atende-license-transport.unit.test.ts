import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  ATENDE_LICENSE_APPLY_PATH, ATENDE_LICENSE_RECEIPT_PATH, authenticateLicenseRequest,
  canonicalLicenseJson, hashLicenseBody, licenseResponseSignature, parseAtendeLicenseIdentity,
  type AtendeLicenseResult,
} from '../src/domain/billing/atende-license-contract';
import {
  ATENDE_LICENSE_BINDINGS_SCHEMA, ATENDE_LICENSE_WRITE_SECRET_REF, AtendeLicenseTransport,
  FileLicenseBindingResolver, PinnedHttpsLicenseNetwork, isPublicAtendeLicenseAddress,
  type AtendeLicenseBindingScope, type AtendeLicenseNetworkRequest, type AtendeLicenseNetworkResponse,
  type AtendeLicensePrivateBinding,
} from '../src/infrastructure/integration/atende-license-transport';
import { LocalTlsLicenseTestNetwork } from './helpers/atende-license-local-tls';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/atende-license-contract-v1.json', import.meta.url), 'utf8'));
const now = Number(fixture.signing.identity.timestamp) * 1000;
const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
function harness(origin = 'https://atende.example.test') {
  const directory = mkdtempSync(join(tmpdir(), 'atende-c04-transport-')); directories.push(directory);
  const secret = randomBytes(32).toString('hex'), secretFile = join(directory, 'c04.key'), registryFile = join(directory, 'bindings.json');
  writeFileSync(secretFile, secret + '\n', { mode: 0o600 });
  const scope: AtendeLicenseBindingScope = { tenantId: fixture.apply.scope.command_tenant_id, productId: fixture.apply.scope.command_product_id,
    sourceId: fixture.apply.scope.command_source_id, subscriptionId: fixture.apply.scope.subscription_id };
  const binding: AtendeLicensePrivateBinding = { ...scope, origin, keyId: 'c04-paid-key', secretRef: ATENDE_LICENSE_WRITE_SECRET_REF,
    secretFile, environment: 'production', enabled: true, expiresAt: '2027-01-01T00:00:00.000Z' };
  const registry = { schema_version: ATENDE_LICENSE_BINDINGS_SCHEMA, bindings: [binding] };
  const save = (value: unknown = registry) => writeFileSync(registryFile, JSON.stringify(value), { mode: 0o600 }); save();
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', FMCC_ATENDE_LICENSE_DISPATCH_ENABLED: 'true', FMCC_ATENDE_LICENSE_BINDINGS_FILE: registryFile };
  const resolver = new FileLicenseBindingResolver(env, () => now);
  const target = resolver.resolve(scope).binding;
  const signed = (input: AtendeLicenseNetworkRequest, result: unknown = input.path === ATENDE_LICENSE_APPLY_PATH ? fixture.result : fixture.receipt_result,
    status = 200): AtendeLicenseNetworkResponse => {
    const body = Buffer.from(canonicalLicenseJson(result));
    return { status, body, headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length),
      'x-fm-command-response-signature': licenseResponseSignature(input.path, secret, input.headers['x-fm-command-nonce'], status, body) } };
  };
  const request = vi.fn(async (input: AtendeLicenseNetworkRequest): Promise<AtendeLicenseNetworkResponse> => signed(input));
  const client = new AtendeLicenseTransport({ bindings: resolver, network: { request }, clock: () => now });
  return { directory, secret, secretFile, registryFile, scope, binding, registry, save, env, resolver, target, signed, request, client };
}
const applyBody = () => Buffer.from(fixture.apply_wire);
const receiptBody = () => Buffer.from(fixture.receipt_query_wire);

describe('C04 independently authorized sender', () => {
  it('uses a fresh nonce with the same immutable bytes and validates both directions', async () => {
    const h = harness();
    expect((await h.client.apply(h.target, applyBody())).result).toBe('APPLIED');
    expect((await h.client.apply(h.target, applyBody())).receipt).toEqual(fixture.ack);
    const nonces = new Set<string>();
    for (const [input] of h.request.mock.calls) {
      expect(input.origin).toBe(h.binding.origin); expect(input.path).toBe(ATENDE_LICENSE_APPLY_PATH);
      expect(input.body.toString()).toBe(fixture.apply_wire); expect(hashLicenseBody(input.body)).toBe(fixture.apply_sha256);
      const identity = parseAtendeLicenseIdentity(input.headers);
      expect(() => authenticateLicenseRequest(input.path, h.secret, identity, input.body, now)).not.toThrow();
      expect(input.headers.authorization).toBeUndefined(); expect(input.headers['accept-encoding']).toBe('identity');
      nonces.add(identity.nonce);
    }
    expect(nonces.size).toBe(2);
  });

  it('returns a signed historical receipt or NOT_FOUND without converting either to current entitlement', async () => {
    const h = harness();
    expect((await h.client.receipt(h.target, receiptBody())).result).toBe('ALREADY_APPLIED');
    const absent = { ...fixture.result, result: 'NOT_FOUND', receipt: null, current: null };
    h.request.mockImplementation(async input => h.signed(input, absent));
    expect(await h.client.receipt(h.target, receiptBody())).toEqual(absent);
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'UNKNOWN', code: 'response_scope_invalid' });
  });

  it.each([undefined, '', 'false', 'YES'])('remains disabled without exact C04 opt-in (%s)', async flag => {
    const h = harness(); h.env.FMCC_ATENDE_LICENSE_DISPATCH_ENABLED = flag;
    h.env.FMCC_ATENDEVENDEIA_READ_ENABLED = 'true';
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'NOT_SENT', code: 'disabled' });
    expect(h.request).not.toHaveBeenCalled();
  });

  it.each([
    { tenantId: 'foreign-org' }, { productId: '00000000-0000-4000-8000-000000000101' },
    { sourceId: '00000000-0000-4000-8000-000000000102' }, { subscriptionId: '00000000-0000-4000-8000-000000000103' },
    { origin: 'https://attacker.example.test' }, { origin: 'http://atende.example.test' },
    { keyId: 'read-only-key' }, { secretRef: 'file:fmcc-atendevendeia-commercial-read-binding' },
    { configurationVersion: 'a'.repeat(64) },
  ])('rejects a tampered target before any request %j', async change => {
    const h = harness();
    await expect(h.client.apply({ ...h.target, ...change }, applyBody())).rejects.toMatchObject({ outcome: 'NOT_SENT' });
    expect(h.request).not.toHaveBeenCalled();
  });

  it.each([
    { enabled: false }, { expiresAt: '2026-11-30T12:00:00.000Z' }, { environment: 'sandbox' },
    { origin: 'https://atende.example.test/' }, { origin: 'https://atende.example.test/path' },
    { origin: 'https://user:pass@atende.example.test' }, { secretRef: 'file:fmcc-atendevendeia-commercial-read-binding' },
    { unexpected: 'claim' },
  ])('denies invalid, expired or read-only private configuration %j', async change => {
    const h = harness(); h.save({ ...h.registry, bindings: [{ ...h.binding, ...change }] });
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'NOT_SENT' });
    expect(h.request).not.toHaveBeenCalled();
  });

  it('rejects the C08 registry schema and ambiguous write identities', async () => {
    const h = harness(); h.save({ ...h.registry, schema_version: 'fmcc.atendevendeia-read-bindings.v1' });
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'NOT_SENT' });
    h.save({ ...h.registry, bindings: [h.binding, h.binding] });
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'NOT_SENT' });
    expect(h.request).not.toHaveBeenCalled();
  });

  it('refuses reused write secrets across otherwise separate subscriptions', () => {
    const h = harness(), secondPath = join(h.directory, 'second.key');
    writeFileSync(secondPath, h.secret, { mode: 0o600 });
    h.save({ ...h.registry, bindings: [h.binding, { ...h.binding, subscriptionId: '00000000-0000-4000-8000-000000000999', keyId: 'another-key', secretFile: secondPath }] });
    expect(() => h.resolver.resolve(h.scope)).toThrow(/configuration_invalid/);
  });

  it('denies public key files, symlinks and hardlinks without exposing their contents', async () => {
    const h = harness(); chmodSync(h.secretFile, 0o644);
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'NOT_SENT' });
    chmodSync(h.secretFile, 0o600);
    const alias = join(h.directory, 'alias.key'); symlinkSync(h.secretFile, alias);
    h.save({ ...h.registry, bindings: [{ ...h.binding, secretFile: alias }] });
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'NOT_SENT' });
    h.save(); const hardlink = join(h.directory, 'hard.key'); linkSync(h.secretFile, hardlink);
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'NOT_SENT' });
    expect(h.request).not.toHaveBeenCalled();
  });

  it('does not sign malformed/noncanonical commands and cannot be changed by later caller mutation', async () => {
    const h = harness();
    await expect(h.client.apply(h.target, Buffer.from(fixture.apply_wire + '\n'))).rejects.toMatchObject({ outcome: 'NOT_SENT' });
    expect(h.request).not.toHaveBeenCalled();
    const original = applyBody(), pending = h.client.apply(h.target, original);
    original.fill(0);
    await expect(pending).resolves.toMatchObject({ result: 'APPLIED' });
    expect(h.request.mock.calls[0][0].body.toString()).toBe(fixture.apply_wire);
  });

  it.each(['revoke', 'rotate'] as const)('treats %s during I/O as uncertain even after a valid ACK', async action => {
    const h = harness();
    h.request.mockImplementation(async input => {
      const response = h.signed(input);
      if (action === 'revoke') h.env.FMCC_ATENDE_LICENSE_DISPATCH_ENABLED = 'false';
      else writeFileSync(h.secretFile, randomBytes(32).toString('hex'), { mode: 0o600 });
      return response;
    });
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'UNKNOWN' });
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it.each([
    'missing-signature', 'bad-signature', 'wrong-nonce', 'wrong-content-type', 'compressed', 'too-large', 'length-mismatch',
    'invalid-utf8', 'noncanonical', 'wrong-scope', 'wrong-command', 'wrong-license', 'wrong-digest',
  ])('keeps invalid reply %s uncertain', async failure => {
    const h = harness();
    h.request.mockImplementation(async input => {
      const value = structuredClone(fixture.result) as AtendeLicenseResult;
      let body = Buffer.from(fixture.result_wire);
      if (failure === 'wrong-scope') body = Buffer.from(canonicalLicenseJson({ ...value, scope: { ...value.scope, command_tenant_id: 'foreign' } }));
      if (failure === 'wrong-command') body = Buffer.from(canonicalLicenseJson({ ...value, command_id: '00000000-0000-4000-8000-000000000888' }));
      if (failure === 'wrong-license') body = Buffer.from(canonicalLicenseJson({ ...value, receipt: { ...value.receipt, license_id: '00000000-0000-4000-8000-000000000888' } }));
      if (failure === 'wrong-digest') body = Buffer.from(canonicalLicenseJson({ ...value, body_sha256: 'c'.repeat(64) }));
      if (failure === 'too-large') body = Buffer.alloc(16_385, 0x20);
      if (failure === 'invalid-utf8') body = Buffer.from([0xc3, 0x28]);
      if (failure === 'noncanonical') body = Buffer.from(JSON.stringify(value, null, 2));
      let signature: string | undefined = licenseResponseSignature(input.path, h.secret,
        failure === 'wrong-nonce' ? 'f'.repeat(32) : input.headers['x-fm-command-nonce'], 200, body);
      if (failure === 'missing-signature') signature = undefined;
      if (failure === 'bad-signature') signature = 'a'.repeat(64);
      return { status: 200, body, headers: {
        'content-type': failure === 'wrong-content-type' ? 'text/html' : 'application/json',
        'content-encoding': failure === 'compressed' ? 'gzip' : undefined,
        'content-length': String(body.length + (failure === 'length-mismatch' ? 1 : 0)),
        'x-fm-command-response-signature': signature,
      } };
    });
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ outcome: 'UNKNOWN' });
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it.each([301, 400, 401, 403, 409, 429, 503])('does not follow or convert HTTP %s into a definitive failure', async status => {
    const h = harness();
    h.request.mockImplementation(async input => h.signed(input, { error: { code: 'PRIVATE_SERVER_DETAIL' } }, status));
    await expect(h.client.apply(h.target, applyBody())).rejects.toMatchObject({ code: 'remote_unconfirmed', outcome: 'UNKNOWN' });
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it('bounds the whole attempt and sanitizes failures while retaining uncertainty', async () => {
    const h = harness(), aborted = vi.fn();
    h.request.mockImplementation(async input => await new Promise((_resolve, reject) => {
      input.signal.addEventListener('abort', () => { aborted(); reject(new Error(h.secret + h.secretFile)); }, { once: true });
    }));
    const client = new AtendeLicenseTransport({ bindings: h.resolver, network: { request: h.request }, clock: () => now, timeoutMs: 20 });
    try { await client.apply(h.target, applyBody()); throw new Error('Expected timeout'); }
    catch (error) {
      expect(error).toMatchObject({ outcome: 'UNKNOWN' });
      expect(String(error)).not.toContain(h.secret); expect(String(error)).not.toContain(h.secretFile);
    }
    expect(aborted).toHaveBeenCalledOnce(); expect(h.request).toHaveBeenCalledOnce();
  });
});

describe('C04 production network destination controls', () => {
  it.each(['127.0.0.1', '10.20.30.40', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '168.63.129.16', '100.100.100.200',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '192.0.2.1', '198.51.100.1', '203.0.113.1', '198.18.0.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd00::1', '::ffff:127.0.0.1', '2002:7f00:0001::', '2001:db8::1', '3fff::1', 'garbage'])('denies private/special address %s', address => {
    expect(isPublicAtendeLicenseAddress(address)).toBe(false);
  });
  it.each(['1.1.1.1', '8.8.8.8', '172.15.0.1', '172.32.0.1', '2001:4860:4860::8888', '2606:4700:4700::1111'])('allows global unicast %s', address => {
    expect(isPublicAtendeLicenseAddress(address)).toBe(true);
  });
  it('denies an actual loopback resolution before opening the production connection', async () => {
    await expect(new PinnedHttpsLicenseNetwork().request({ origin: 'https://127.0.0.1:1', path: ATENDE_LICENSE_APPLY_PATH,
      headers: {}, body: applyBody(), signal: new AbortController().signal })).rejects.toMatchObject({ code: 'address_denied', outcome: 'NOT_SENT' });
  });
});

describe('C04 real loopback HTTPS with explicit synthetic CA', () => {
  it('exercises signed bytes over TLS without disabling certificate checks or the production IP policy', async () => {
    const h = harness(), keyPath = join(h.directory, 'tls.key'), certPath = join(h.directory, 'tls.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' });
    const key = readFileSync(keyPath), cert = readFileSync(certPath), observed: string[] = [];
    const server = createServer({ key, cert }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        try {
          const body = Buffer.concat(chunks), path = req.url === ATENDE_LICENSE_APPLY_PATH ? ATENDE_LICENSE_APPLY_PATH : ATENDE_LICENSE_RECEIPT_PATH;
          const identity = parseAtendeLicenseIdentity(req.headers);
          authenticateLicenseRequest(path, h.secret, identity, body, now); observed.push(body.toString());
          const result = path === ATENDE_LICENSE_APPLY_PATH ? fixture.result : fixture.receipt_result;
          const raw = Buffer.from(canonicalLicenseJson(result));
          res.statusCode = 200; res.setHeader('content-type', 'application/json');
          res.setHeader('x-fm-command-response-signature', licenseResponseSignature(path, h.secret, identity.nonce, 200, raw));
          res.end(raw);
        } catch { res.statusCode = 401; res.end('{}'); }
      });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const origin = 'https://127.0.0.1:' + (server.address() as AddressInfo).port;
      h.save({ ...h.registry, bindings: [{ ...h.binding, origin }] });
      const target = h.resolver.resolve(h.scope).binding;
      const client = new AtendeLicenseTransport({ bindings: h.resolver, network: new LocalTlsLicenseTestNetwork(origin, cert), clock: () => now });
      expect((await client.apply(target, applyBody())).result).toBe('APPLIED');
      expect((await client.receipt(target, receiptBody())).result).toBe('ALREADY_APPLIED');
      expect(observed).toEqual([fixture.apply_wire, fixture.receipt_query_wire]);
      const production = new AtendeLicenseTransport({ bindings: h.resolver, clock: () => now });
      await expect(production.apply(target, applyBody())).rejects.toMatchObject({ code: 'address_denied', outcome: 'NOT_SENT' });
    } finally {
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
