/**
 * THE OWNERSHIP SCAN MUST STAY LINEAR-ISH IN THE HEADER LENGTH.
 *
 * `Authorization` is attacker-supplied on a public preview port, and the scan
 * that decides ownership runs on every request before anything else. Detection
 * is ANCHORED — every `eyJ`, every `rhqpv1.`, every port-shaped digit run is
 * evaluated in place — so the number of evaluations grows with the header.
 * That is correct, and it is only safe because of three properties, each of
 * which some shape below is aimed at:
 *
 *   - ATOMIC SEGMENTS. A base64url segment is the maximal run from its start,
 *     so a run that does not end at the delimiter the shape wants has no
 *     shorter prefix that could. Matching it atomically turns a full segment
 *     window of doomed backtracking, at every anchor, into a single failure.
 *   - ONE SURVIVING WIDTH CEILING, on the JWT protected header only
 *     (`MAX_JWT_HEADER_SEGMENT_CHARS`). It bounds how many `eyJ` anchors can
 *     reach the same segment boundary, which is what stops the unbounded
 *     payload behind that boundary from being re-walked once per anchor.
 *     The other ceilings are GONE — a payload carries `userName`/`userEmail`
 *     and has no length limit, so bounding it cost detection on ordinary
 *     traffic. See THE CEILING INVARIANT in `preview-proxy.ts`.
 *   - OVERLAPPING RESTARTS THAT DO NOT RE-WALK. When a structural staff-token
 *     match fails its port-range check the scan resumes one character after
 *     that match's START, so a genuine token inside it is still found. Because
 *     `lastIndex` still advances every iteration and matches come at strictly
 *     increasing offsets, each start offset is examined exactly once overall.
 *
 * Remove any of them and a 12KB header becomes quadratic work. These cases are
 * the shapes that trigger it. The time bound is deliberately loose — roughly
 * sixty times the real cost — because this is a guard against an algorithmic
 * regression, not a benchmark, and it must not flake under parallel load.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { handlePreviewRequest } from './preview-proxy.js';
import type { PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import { signPreviewToken } from '../services/prPreview/previewToken.js';

const PREVIEW_DOMAIN = 'preview.example.com';
const MACHINE_ID = 'testmachine';
const SESSION = 'valid-session-token';

/** Sixty times the observed cost of the worst case below. */
const SCAN_BUDGET_MS = 2000;

let origin: http.Server;
let originPort: number;
let proxy: http.Server;
let proxyPort: number;
let seen: { auth?: string } = {};

beforeAll(async () => {
  origin = http.createServer((req, res) => {
    seen = { auth: req.headers.authorization };
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
  originPort = (origin.address() as AddressInfo).port;

  const deps = {
    auth: {
      mode: 'token',
      authenticate: vi.fn(async (t?: string) =>
        (t === SESSION
          ? { success: true, userId: 'u', isOwner: true }
          : { success: false, error: 'no' }) as AuthResult,
      ),
    } as unknown as AuthService,
    previewDomain: PREVIEW_DOMAIN,
    isPortPublic: vi.fn().mockResolvedValue(false),
  } as PreviewProxyDeps;

  proxy = http.createServer((req, res) => {
    void (async () => {
      if (await handlePreviewRequest(req, res, deps)) return;
      res.writeHead(404);
      res.end();
    })();
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => { proxy.close(() => r()); });
  await new Promise<void>((r) => { origin.close(() => r()); });
});

function hit(authorization: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = http.request({
      hostname: '127.0.0.1', port: proxyPort, path: '/a.js',
      headers: {
        host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization,
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode || 0));
    });
    r.on('error', reject); r.end();
  });
}

describe('the ownership scan is bounded on adversarial headers', () => {
  /**
   * Each of these is ~12KB — near Node's 16KB header ceiling — and each targets
   * one arm's anchor: thousands of decoy JWT anchors, thousands of staff-token
   * prefixes, one enormous alphabet run, a sea of dotted digits.
   */
  const PAYLOADS: [name: string, body: string][] = [
    ['four thousand decoy JWT anchors over a reachable dot', `${'eyJ'.repeat(4000)}.a.b`],
    ['four thousand decoy JWT anchors with no dot at all', 'eyJ'.repeat(4000)],
    ['repeated staff-token prefixes', `${'1.1755000000000.'.repeat(700)}${'a'.repeat(500)}`],
    ['one unbroken alphabet run', 'a'.repeat(12000)],
    ['a sea of dotted digits', '10.2.3.4.'.repeat(1250)],
    // Every one of these matches the staff-token SHAPE and every one fails the
    // port range, so each drives the resume-inside-a-rejected-match path — five
    // times per block, once for each surviving prefix of the port segment, each
    // re-running the atomic jobId segment. The port is spelled `00000` rather
    // than `99999` precisely so that NO shift of it is a valid port: `9999` is,
    // and would (correctly, now) make this a credential rather than a cost
    // case. If the overlap ever re-walked what it had already examined, this is
    // where it would show.
    [
      'back-to-back staff matches whose every port shift fails the range',
      `00000.1755000000000.${'j'.repeat(200)}.${'f'.repeat(43)}.`.repeat(45),
    ],
    // The payload window is unbounded now, so the header ceiling is the only
    // thing keeping this from being re-walked once per anchor: 86 reachable
    // `eyJ` anchors in front of each dot, and a long dot-free payload behind
    // it. Lift `MAX_JWT_HEADER_SEGMENT_CHARS` and this goes quadratic.
    [
      'anchors packed against a boundary with a long unbounded payload behind it',
      `${'eyJ'.repeat(86)}.${'a'.repeat(1400)}.`.repeat(7),
    ],
  ];

  for (const [name, body] of PAYLOADS) {
    it(`stays bounded and forwards the header untouched: ${name}`, async () => {
      const value = `Digest opaque="${body}"`;
      const started = Date.now();
      expect(await hit(value)).toBe(200);
      expect(Date.now() - started).toBeLessThan(SCAN_BUDGET_MS);
      // None of these is a credential, so all of them are the application's.
      expect(seen.auth).toBe(value);
    });
  }

  /**
   * The absolute budget above catches a catastrophe; this catches the shape of
   * the algorithm. Quadrupling the header must cost roughly four times as
   * much, not sixteen. Measured as a RATIO because both halves are taken under
   * whatever load the suite happens to be running at, so contention cancels
   * out where an absolute threshold would simply flake.
   *
   * With atomic segments and the header ceiling the ratio is under 2 (most of
   * each measurement is the HTTP round trip, not the scan). Restore
   * backtracking — the pre-anchoring shape of this code — and it is nearly 10,
   * on measurements an order of magnitude slower. Five separates them with room
   * on both sides.
   */
  const SHAPES: [name: string, build: (units: number) => string][] = [
    // The JWT arm: `units` decoy anchors in front of a reachable boundary.
    ['decoy JWT anchors', (units) => `Digest opaque="${'eyJ'.repeat(units)}.a.b"`],
    // The staff arm's overlap: `units / 45` blocks, each producing five
    // rejected matches that the scan restarts INSIDE. A restart policy that
    // re-scanned from the top, or an atomic segment that lost its atomicity,
    // shows up here and nowhere else.
    [
      'rejected staff matches the scan restarts inside',
      (units) =>
        `Digest opaque="${`00000.1755000000000.${'j'.repeat(200)}.${'f'.repeat(43)}.`.repeat(
          Math.round(units / 45),
        )}"`,
    ],
  ];

  for (const [name, build] of SHAPES) {
    it(`scales linearly, not quadratically, with header length: ${name}`, async () => {
      async function cost(units: number): Promise<number> {
        const value = build(units);
        await hit(value); // warm the path before timing it
        const started = Date.now();
        for (let i = 0; i < 5; i++) await hit(value);
        return Date.now() - started;
      }
      const small = await cost(1000);
      const quadrupled = await cost(4000);
      expect(quadrupled / Math.max(small, 1)).toBeLessThan(5);
    }, 60_000);
  }

  // Bounding the work must not stop the scan reaching a token that really is
  // ours, however much decoy sits in front of it.
  it('still finds a genuine token buried behind 12KB of decoy anchors', async () => {
    const token = signPreviewToken('staff-secret', 3000, Date.now() + 60_000, 'job_x');
    const value = `Digest opaque="${'eyJ'.repeat(3800)}${token}x"`;
    seen = {};
    const started = Date.now();
    expect(await hit(value)).toBe(200);
    expect(Date.now() - started).toBeLessThan(SCAN_BUDGET_MS);
    expect(seen.auth).toBeUndefined();
  });
});
