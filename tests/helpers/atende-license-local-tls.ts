import { request } from 'node:https';
import {
  type AtendeLicenseNetworkPort, type AtendeLicenseNetworkRequest, type AtendeLicenseNetworkResponse,
} from '../../src/infrastructure/integration/atende-license-transport';

/** Explicit test-only network port. It accepts one loopback origin and a CA
 * supplied by the fixture; it never disables certificate/hostname validation. */
export class LocalTlsLicenseTestNetwork implements AtendeLicenseNetworkPort {
  constructor(private readonly origin: string, private readonly ca: Buffer) {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) ||
        parsed.origin !== origin || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || ca.length === 0) {
      throw new Error('Invalid local TLS fixture.');
    }
  }
  async request(input: AtendeLicenseNetworkRequest): Promise<AtendeLicenseNetworkResponse> {
    if (input.origin !== this.origin) throw new Error('Unexpected local TLS fixture origin.');
    return await new Promise((resolve, reject) => {
      const req = request(new URL(input.path, this.origin), {
        method: 'POST', headers: { ...input.headers, 'content-length': String(input.body.length) },
        ca: this.ca, rejectUnauthorized: true, agent: false, signal: input.signal,
      }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 16_384) { reject(new Error('Local TLS response exceeded contract.')); res.destroy(); req.destroy(); return; }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('Local TLS response aborted.')));
        res.on('end', () => {
          const headers: Record<string, string | undefined> = {};
          for (const [name, value] of Object.entries(res.headers)) headers[name] = typeof value === 'string' ? value : undefined;
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks, size) });
        });
      });
      req.on('error', reject);
      req.end(input.body);
    });
  }
}
