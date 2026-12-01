import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, RequestOptions } from 'node:http';
import type { LookupFunction } from 'node:net';

const ports = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: ports.lookup }));
vi.mock('node:https', () => ({ request: ports.request }));

import { COMMAND_LICENSE_APPLY_PATH as ATENDE_LICENSE_APPLY_PATH } from '../src/domain/integration/atendevendeia-license-contract';
import { PinnedHttpsLicenseNetwork, type AtendeLicenseNetworkRequest } from '../src/infrastructure/integration/atende-license-network';

const input = (): AtendeLicenseNetworkRequest => ({ origin: 'https://licensed.example.test', path: ATENDE_LICENSE_APPLY_PATH,
  headers: { 'content-type': 'application/json' }, body: Buffer.from('{}'), signal: new AbortController().signal, beforeSend: async () => {} });
beforeEach(() => { ports.lookup.mockReset(); ports.request.mockReset(); });

describe('C04 DNS and TLS socket binding', () => {
  it('validates every resolved address and pins the chosen public address without resolving twice', async () => {
    ports.lookup.mockResolvedValue([{ address: '1.1.1.1', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }]);
    let options: RequestOptions & { rejectUnauthorized?: boolean; servername?: string } = {};
    let submitted: Buffer | undefined;
    ports.request.mockImplementation((passed: typeof options, callback: (response: IncomingMessage) => void) => {
      options = passed;
      const request = new EventEmitter() as EventEmitter & { end: (body: Buffer) => void; destroy: () => void };
      request.destroy = () => undefined;
      request.end = body => {
        submitted = body;
        queueMicrotask(() => {
          const response = Object.assign(new PassThrough(), { headers: { 'content-type': 'application/json', 'content-length': '2' }, statusCode: 200 });
          callback(response as unknown as IncomingMessage); response.end('{}');
        });
      };
      return request;
    });
    expect(await new PinnedHttpsLicenseNetwork().request(input())).toMatchObject({ status: 200, body: Buffer.from('{}') });
    expect(ports.lookup).toHaveBeenCalledExactlyOnceWith('licensed.example.test', { all: true, verbatim: true });
    expect(options).toMatchObject({ protocol: 'https:', hostname: 'licensed.example.test', port: 443,
      path: ATENDE_LICENSE_APPLY_PATH, method: 'POST', agent: false, rejectUnauthorized: true, servername: 'licensed.example.test', family: 4 });
    expect(submitted).toEqual(Buffer.from('{}'));
    const lookup = options.lookup as LookupFunction, single = vi.fn(), multiple = vi.fn();
    lookup('licensed.example.test', {}, single);
    lookup('licensed.example.test', { all: true }, multiple);
    expect(single).toHaveBeenCalledWith(null, '1.1.1.1', 4);
    expect(multiple).toHaveBeenCalledWith(null, [{ address: '1.1.1.1', family: 4 }]);
    expect(ports.lookup).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }],
    [{ address: '1.1.1.1', family: 4 }, { address: '169.254.169.254', family: 4 }],
    [{ address: '2606:4700:4700::1111', family: 6 }, { address: '::ffff:10.0.0.1', family: 6 }],
    [{ address: '1.1.1.1', family: 6 }],
    [],
  ])('rejects a mixed/private/invalid DNS result before connecting (%j)', async (...addresses) => {
    // it.each spreads each array's entries as arguments; retain that exact list.
    ports.lookup.mockResolvedValue(addresses);
    await expect(new PinnedHttpsLicenseNetwork().request(input())).rejects.toMatchObject({ code: 'address_denied', outcome: 'NOT_SENT' });
    expect(ports.request).not.toHaveBeenCalled();
  });

  it('does not open a late connection after the total deadline cancels pending DNS', async () => {
    const controller = new AbortController();
    ports.lookup.mockImplementation(async () => {
      controller.abort(); return [{ address: '1.1.1.1', family: 4 }];
    });
    await expect(new PinnedHttpsLicenseNetwork().request({ ...input(), signal: controller.signal })).rejects.toMatchObject({ outcome: 'NOT_SENT', code: 'timeout' });
    expect(ports.request).not.toHaveBeenCalled();
  });

  it('rechecks authorization after DNS and never opens a socket when revoked', async () => {
    let revoked = false;
    ports.lookup.mockImplementation(async () => { revoked = true; return [{ address: '1.1.1.1', family: 4 }]; });
    const beforeSend = vi.fn(async () => { if (revoked) throw Error('authority revoked'); });
    await expect(new PinnedHttpsLicenseNetwork().request({ ...input(), beforeSend })).rejects.toThrow('authority revoked');
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(ports.request).not.toHaveBeenCalled();
  });
  it('reports failed resolution without submitting the immutable command', async () => {
    ports.lookup.mockRejectedValue(new Error('private resolver details'));
    await expect(new PinnedHttpsLicenseNetwork().request(input())).rejects.toMatchObject({ outcome: 'NOT_SENT', code: 'dns_unavailable' });
    expect(ports.request).not.toHaveBeenCalled();
  });
});
