import { describe, it, expect, vi } from 'vitest';
import { assertExternalHost, isPrivateOrLocalHost, resolveAndAssertExternal } from './ssrf.js';

describe('isPrivateOrLocalHost', () => {
  it.each([
    ['127.0.0.1', true],
    ['localhost', true],
    ['10.0.0.5', true],
    ['172.16.5.1', true],
    ['172.31.255.255', true],
    ['192.168.1.1', true],
    ['169.254.169.254', true],     // AWS/GCP metadata
    ['100.64.5.1', true],          // CGNAT
    ['0.0.0.0', true],
    ['fd00::1', true],              // ULA IPv6
    ['fc12::abcd', true],           // ULA IPv6
    ['::1', true],                  // loopback IPv6
    ['fe80::abc', true],            // link-local IPv6
    ['fly-test.internal', true],    // Fly internal suffix
    ['some-host.local', true],      // mDNS
    ['app.localhost', true],        // localhost subdomain
    ['203.0.113.8', false],
    ['example.com', false],
    ['198.51.100.1', false],
    ['172.15.0.1', false],          // outside 172.16/12
    ['172.32.0.1', false],          // outside 172.16/12
  ])('classifies %s as private=%s', (host, expected) => {
    expect(isPrivateOrLocalHost(host)).toBe(expected);
  });
});

describe('assertExternalHost', () => {
  it('throws on private IPv4', () => {
    expect(() => assertExternalHost('http://10.0.0.5/path')).toThrow(/ssrf/);
  });
  it('throws on metadata service', () => {
    expect(() => assertExternalHost('http://169.254.169.254/latest/meta-data/')).toThrow(/ssrf/);
  });
  it('throws on .internal suffix', () => {
    expect(() => assertExternalHost('http://fly-thing.internal/')).toThrow(/ssrf/);
  });
  it('throws on localhost', () => {
    expect(() => assertExternalHost('http://localhost:8080/')).toThrow(/ssrf/);
  });
  it('throws on IPv6 loopback', () => {
    expect(() => assertExternalHost('http://[::1]/admin')).toThrow(/ssrf/);
  });
  it('throws on IPv6 ULA', () => {
    expect(() => assertExternalHost('http://[fc00::1]/')).toThrow(/ssrf/);
  });
  it('passes on public host', () => {
    expect(() => assertExternalHost('https://api.example.com/v1/endpoint')).not.toThrow();
  });
  it('passes on public IPv4', () => {
    expect(() => assertExternalHost('https://203.0.113.8/')).not.toThrow();
  });
  it('rejects file:// scheme', () => {
    expect(() => assertExternalHost('file:///etc/passwd')).toThrow(/scheme/);
  });
  it('rejects ftp:// scheme', () => {
    expect(() => assertExternalHost('ftp://example.com')).toThrow(/scheme/);
  });
  it('rejects gopher:// scheme', () => {
    expect(() => assertExternalHost('gopher://internal:1234/')).toThrow(/scheme/);
  });
  it('rejects malformed URLs', () => {
    expect(() => assertExternalHost('not a url')).toThrow(/ssrf/);
  });
  it('respects allowlist', () => {
    expect(() => assertExternalHost('http://internal-api.local/x', { allowlist: ['internal-api.local'] })).not.toThrow();
  });
  it('returns parsed URL on success', () => {
    const u = assertExternalHost('https://api.example.com/v1?x=1');
    expect(u.hostname).toBe('api.example.com');
    expect(u.pathname).toBe('/v1');
  });
  it('rejects IPv4-mapped IPv6 to RFC1918', () => {
    expect(() => assertExternalHost('http://[::ffff:10.0.0.1]/')).toThrow(/ssrf/);
  });
  it('rejects IPv4-mapped IPv6 to loopback', () => {
    expect(() => assertExternalHost('http://[::ffff:127.0.0.1]/')).toThrow(/ssrf/);
  });
  it('rejects IPv4-mapped IPv6 to metadata service', () => {
    expect(() => assertExternalHost('http://[::ffff:169.254.169.254]/')).toThrow(/ssrf/);
  });
  it('rejects IPv4-mapped IPv6 hex form (::ffff:0102:0304)', () => {
    expect(() => assertExternalHost('http://[::ffff:0102:0304]/')).toThrow(/ssrf/);
  });
});

describe('resolveAndAssertExternal (DNS)', () => {
  it('rejects hostnames that resolve to private IPs', async () => {
    const lookupFn: any = async (host: string) => {
      if (host === 'evil.example.com') return [{ address: '10.0.0.5', family: 4 }];
      return [{ address: '203.0.113.8', family: 4 }];
    };
    await expect(
      resolveAndAssertExternal('http://evil.example.com/', { lookupFn })
    ).rejects.toThrow(/private/);
  });

  it('passes hostnames that resolve to public IPs', async () => {
    const lookupFn: any = async (_host: string) => [{ address: '203.0.113.8', family: 4 }];
    await expect(
      resolveAndAssertExternal('http://public.example.com/', { lookupFn })
    ).resolves.toBeDefined();
  });

  it('skips DNS for literal IP hosts (already validated by sync assertExternalHost)', async () => {
    // This should not call lookupFn at all — literal IPs don't need DNS.
    const lookupFn = vi.fn(async () => { throw new Error('should not be called'); }) as any;
    await expect(
      resolveAndAssertExternal('https://198.51.100.1/', { lookupFn })
    ).resolves.toBeDefined();
    expect(lookupFn).not.toHaveBeenCalled();
  });

  it('rejects when ANY resolved IP is private (multi-A-record case)', async () => {
    const lookupFn: any = async (_host: string) => [
      { address: '203.0.113.8', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];
    await expect(
      resolveAndAssertExternal('http://multi.example.com/', { lookupFn })
    ).rejects.toThrow(/private/);
  });

  it('respects allowlist by hostname — skips DNS', async () => {
    // lookupFn should not be called if host is allowlisted.
    const lookupFn = vi.fn(async () => { throw new Error('should not be called'); }) as any;
    await expect(
      resolveAndAssertExternal('http://internal-api.local/', { allowlist: ['internal-api.local'], lookupFn })
    ).resolves.toBeDefined();
    expect(lookupFn).not.toHaveBeenCalled();
  });

  it('throws with a useful error when DNS lookup fails', async () => {
    const lookupFn: any = async (_host: string) => { throw new Error('SERVFAIL'); };
    await expect(
      resolveAndAssertExternal('http://unresolvable.example.com/', { lookupFn })
    ).rejects.toThrow(/DNS lookup failed/);
  });

  it('still blocks literal private IP before DNS is even attempted', async () => {
    const lookupFn = vi.fn(async () => { throw new Error('should not be called'); }) as any;
    await expect(
      resolveAndAssertExternal('http://10.0.0.5/x', { lookupFn })
    ).rejects.toThrow(/ssrf/);
    expect(lookupFn).not.toHaveBeenCalled();
  });
});
