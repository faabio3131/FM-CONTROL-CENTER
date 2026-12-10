/** DNS/TLS boundary preserved from the first-paid candidate and reused by
 * the complete C04 contract. No production loopback or TLS bypass exists. */
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { COMMAND_LICENSE_APPLY_PATH as ATENDE_LICENSE_APPLY_PATH,
  COMMAND_LICENSE_RECEIPT_PATH as ATENDE_LICENSE_RECEIPT_PATH,
  COMMAND_LICENSE_LIMITS, COMMAND_LICENSE_FENCE_PATH } from '@/domain/integration/atendevendeia-license-contract';
const ATENDE_LICENSE_MAX_BYTES = COMMAND_LICENSE_LIMITS.maxResponseBytes;
export class AtendeLicenseTransportError extends Error {
  constructor(readonly code: string, readonly outcome: 'NOT_SENT' | 'UNKNOWN', readonly retryable = false) {
    super('integration.atende_license_' + code);
    this.name = 'AtendeLicenseTransportError';
  }
}
function denied(code: string): never { throw new AtendeLicenseTransportError(code, 'NOT_SENT'); }
function atendeLicenseOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512) return denied('origin_invalid');
  let url: URL;
  try { url = new URL(value); } catch { return denied('origin_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash || value !== url.origin) return denied('origin_invalid');
  return value;
}

export interface AtendeLicenseNetworkRequest {
  readonly origin: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  readonly signal: AbortSignal;
  readonly beforeSend: () => Promise<void>;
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
    if (input.path !== ATENDE_LICENSE_APPLY_PATH && input.path !== ATENDE_LICENSE_RECEIPT_PATH && input.path !== COMMAND_LICENSE_FENCE_PATH) return denied('path_invalid');
    const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
    let addresses: { address: string; family: number }[];
    try { addresses = await lookup(hostname, { all: true, verbatim: true }); }
    catch { throw new AtendeLicenseTransportError('dns_unavailable', 'NOT_SENT', true); }
    if (addresses.length < 1 || addresses.length > 32 || addresses.some(item => !isPublicAtendeLicenseAddress(item.address) ||
        isIP(item.address) !== item.family)) return denied('address_denied');
    if (input.signal.aborted) throw new AtendeLicenseTransportError('timeout', 'NOT_SENT', true);
    // DNS may have stalled while authority or the durable claim was revoked.
    await input.beforeSend();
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
