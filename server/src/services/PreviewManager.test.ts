import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PreviewManager, previewBaseUrlFor } from './PreviewManager.js';
import * as configModule from '../config.js';

/**
 * Port-block allocation. We stub the OS bind-probe (`isPortInUse`) so the tests
 * exercise the allocator's internal reservation/window-scan logic deterministically
 * without touching real sockets.
 */
describe('PreviewManager port-block allocation', () => {
  let mgr: PreviewManager;

  beforeEach(() => {
    mgr = new PreviewManager({ portMin: 3100, portMax: 3110, baseUrl: 'http://localhost' });
    // Pretend nothing is externally bound.
    vi.spyOn(mgr as unknown as { isPortInUse: (p: number) => Promise<boolean> }, 'isPortInUse')
      .mockResolvedValue(false);
  });

  afterEach(() => vi.restoreAllMocks());

  it('allocatePort returns a single port (block size 1)', async () => {
    const p = await mgr.allocatePort('s1');
    expect(p).toBe(3100);
  });

  it('allocatePortBlock reserves a contiguous block and the next allocation starts past it', async () => {
    const base = await mgr.allocatePortBlock('s1', 3); // reserves 3100,3101,3102
    expect(base).toBe(3100);
    // A second session must not overlap the reserved block.
    const next = await mgr.allocatePort('s2');
    expect(next).toBe(3103);
  });

  it('re-allocating the same session is idempotent (returns the existing base, ignores size)', async () => {
    const base = await mgr.allocatePortBlock('s1', 2);
    expect(base).toBe(3100);
    expect(await mgr.allocatePortBlock('s1', 5)).toBe(3100);
  });

  it('releasing a block frees every port in it for reuse', async () => {
    await mgr.allocatePortBlock('s1', 3); // 3100-3102
    await mgr.allocatePort('s2'); // 3103
    mgr.releasePort('s1');
    // The freed window is reused from the bottom of the range.
    expect(await mgr.allocatePortBlock('s3', 2)).toBe(3100);
  });

  it('skips a window when one of its ports is externally in use', async () => {
    // 3101 is externally bound → the size-2 window starting at 3100 is rejected,
    // and the next viable window starts at 3102.
    (mgr as unknown as { isPortInUse: (p: number) => Promise<boolean> }).isPortInUse =
      vi.fn(async (p: number) => p === 3101);
    expect(await mgr.allocatePortBlock('s1', 2)).toBe(3102);
  });

  it('throws when no window of the requested size fits in the range', async () => {
    // Range is 3100-3110 = 11 ports; a block of 12 can never fit.
    await expect(mgr.allocatePortBlock('s1', 12)).rejects.toThrow(/block of 12 ports/);
  });

  it('treats size < 1 as a single-port allocation', async () => {
    expect(await mgr.allocatePortBlock('s1', 0)).toBe(3100);
    expect(await mgr.allocatePort('s2')).toBe(3101);
  });

  it('concurrent allocations for different sessions get distinct ports', async () => {
    // Both calls are in flight at once: the async external bind-probe suspends
    // each between "saw the port free" and "recorded it as mine". They must
    // still never hand out the same port.
    const [a, b] = await Promise.all([
      mgr.allocatePort('s1'),
      mgr.allocatePort('s2'),
    ]);
    expect(a).not.toBe(b);
  });

  it('concurrent block allocations never overlap', async () => {
    const [a, b] = await Promise.all([
      mgr.allocatePortBlock('s1', 3),
      mgr.allocatePortBlock('s2', 3),
    ]);
    const windowA = new Set([a, a + 1, a + 2]);
    expect([b, b + 1, b + 2].some((p) => windowA.has(p))).toBe(false);
  });

  it('concurrent calls for the SAME session return the same port and track it', async () => {
    const [a, b] = await Promise.all([
      mgr.allocatePort('same'),
      mgr.allocatePort('same'),
    ]);
    expect(a).toBe(b);
    expect(mgr.getPort('same')).toBe(a);
    // The other ports in the range must still be free for other sessions.
    expect(await mgr.allocatePort('other')).toBe(a + 1);
  });

  it('re-allocating an owned session answers immediately and cannot undo a later release', async () => {
    await mgr.allocatePort('s1'); // owns 3100
    // A slow allocation for another session occupies the queue.
    let resolveProbe!: (inUse: boolean) => void;
    (mgr as unknown as { isPortInUse: (p: number) => Promise<boolean> }).isPortInUse =
      vi.fn(() => new Promise<boolean>((r) => { resolveProbe = r; }));
    const slow = mgr.allocatePort('s2');
    await Promise.resolve(); // let s2 enter its probe

    // s1 already owns a port, so this must answer from current state, not
    // queue behind s2 — otherwise it would run after the release below and
    // silently resurrect the allocation.
    const dup = mgr.allocatePort('s1');
    mgr.releasePort('s1');

    resolveProbe(false);
    expect(await slow).toBe(3101);
    expect(await dup).toBe(3100);
    expect(mgr.getPort('s1')).toBeNull(); // the release stands
  });

  it('does not report exhaustion while another allocation is still probing a window it will reject', async () => {
    // Range of exactly 2 ports. 3101 is externally bound, so a size-2 block can
    // never fit — but a size-1 allocation of 3100 is always possible. The
    // size-1 caller must not fail just because the doomed size-2 attempt was
    // mid-probe when it arrived.
    const small = new PreviewManager({ portMin: 3100, portMax: 3101, baseUrl: 'http://localhost' });
    vi.spyOn(small as unknown as { isPortInUse: (p: number) => Promise<boolean> }, 'isPortInUse')
      .mockImplementation(async (p: number) => p === 3101);

    const [block, single] = await Promise.allSettled([
      small.allocatePortBlock('s-block', 2),
      small.allocatePort('s-single'),
    ]);
    expect(block.status).toBe('rejected'); // genuinely can't fit
    expect(single.status).toBe('fulfilled');
    expect((single as PromiseFulfilledResult<number>).value).toBe(3100);
  });
});

/**
 * Pinned-block reservation. Slot mode binds one specific block because that
 * base port is the preview's stable public URL — so unlike the scanning
 * allocator, a conflict must surface as an error rather than a different port.
 */
describe('reservePortBlock', () => {
  function stubProbe(pm: PreviewManager, inUse: (p: number) => boolean) {
    vi.spyOn(pm as unknown as { isPortInUse: (p: number) => Promise<boolean> }, 'isPortInUse')
      .mockImplementation(async (p: number) => inUse(p));
  }

  it('reserves the exact requested block', async () => {
    const pm = new PreviewManager({ portMin: 4000, portMax: 4099, baseUrl: 'http://localhost' });
    stubProbe(pm, () => false);
    await expect(pm.reservePortBlock('slot:proj_1', 4050, 2)).resolves.toBe(4050);
    expect(pm.getPort('slot:proj_1')).toBe(4050);
  });

  it('is idempotent for an already-reserved session', async () => {
    const pm = new PreviewManager({ portMin: 4000, portMax: 4099, baseUrl: 'http://localhost' });
    stubProbe(pm, () => false);
    await pm.reservePortBlock('slot:proj_1', 4050, 2);
    await expect(pm.reservePortBlock('slot:proj_1', 4050, 2)).resolves.toBe(4050);
  });

  it('rejects — never slides — when the block overlaps another reservation', async () => {
    const pm = new PreviewManager({ portMin: 4000, portMax: 4099, baseUrl: 'http://localhost' });
    stubProbe(pm, () => false);
    await pm.reservePortBlock('slot:proj_1', 4050, 2);
    // Sliding would break the pinned URL that slot mode exists to keep stable.
    await expect(pm.reservePortBlock('slot:proj_2', 4051, 2)).rejects.toThrow(/4051/);
    expect(pm.getPort('slot:proj_2')).toBeNull();
  });

  it('names the outside process port when one is externally bound', async () => {
    const pm = new PreviewManager({ portMin: 4000, portMax: 4099, baseUrl: 'http://localhost' });
    stubProbe(pm, (p) => p === 4061);
    await expect(pm.reservePortBlock('slot:proj_1', 4060, 2)).rejects.toThrow(/4061/);
    expect(pm.getPort('slot:proj_1')).toBeNull();
  });

  it('releases the whole block', async () => {
    const pm = new PreviewManager({ portMin: 4000, portMax: 4099, baseUrl: 'http://localhost' });
    stubProbe(pm, () => false);
    await pm.reservePortBlock('slot:proj_1', 4050, 3);
    pm.releasePort('slot:proj_1');
    await expect(pm.reservePortBlock('slot:proj_2', 4051, 2)).resolves.toBe(4051);
  });

  it('serializes against a concurrent scanning allocation', async () => {
    // reservePortBlock and allocatePortBlock share one queue, so a pinned
    // reservation can never interleave with a scan and double-book a port.
    const pm = new PreviewManager({ portMin: 4050, portMax: 4051, baseUrl: 'http://localhost' });
    stubProbe(pm, () => false);
    const [pinned, scanned] = await Promise.allSettled([
      pm.reservePortBlock('slot:proj_1', 4050, 2),
      pm.allocatePortBlock('pr-preview:job_1', 2),
    ]);
    expect(pinned.status).toBe('fulfilled');
    expect(scanned.status).toBe('rejected'); // the only 2-port window is taken
  });
});

describe('reservePortBlock — staleness', () => {
  it('a superseded reservation abandons inside the queue instead of holding the block', async () => {
    // Without the in-queue check, a stale generation reserves first, and the
    // CURRENT generation queued behind it is rejected with "already reserved".
    const pm = new PreviewManager({ portMin: 4000, portMax: 4099, baseUrl: 'http://localhost' });
    vi.spyOn(pm as unknown as { isPortInUse: (p: number) => Promise<boolean> }, 'isPortInUse')
      .mockImplementation(async () => false);

    const [stale, current] = await Promise.allSettled([
      pm.reservePortBlock('gen-1', 4050, 2, { isStale: () => true }),
      pm.reservePortBlock('gen-2', 4050, 2, { isStale: () => false }),
    ]);
    expect(stale.status).toBe('rejected');
    expect(current.status).toBe('fulfilled');
    expect(pm.getPort('gen-2')).toBe(4050);
    expect(pm.getPort('gen-1')).toBeNull();
  });
});

describe('PreviewManager base URL', () => {
  const urlOfFirstPreview = async (publicUrl: string | null) => {
    const pm = new PreviewManager({ portMin: 4000, portMax: 4099, publicUrl });
    vi.spyOn(pm as unknown as { isPortInUse: (p: number) => Promise<boolean> }, 'isPortInUse').mockResolvedValue(false);
    await pm.allocatePort('s');
    return pm.getPreviewUrl('s');
  };

  it('is the configured public URL host, without its port or path', async () => {
    expect(await urlOfFirstPreview('https://server.example.com:8443/base')).toBe('https://server.example.com:4000');
  });

  it('is localhost without a public URL', async () => {
    expect(await urlOfFirstPreview(null)).toBe('http://localhost:4000');
  });
});

describe('preview base URL', () => {
  it('is the public URL\'s scheme and host, else localhost', () => {
    expect(previewBaseUrlFor('https://ws.example.com:8443/some/path')).toBe('https://ws.example.com');
    expect(previewBaseUrlFor(null)).toBe('http://localhost');
    expect(previewBaseUrlFor('not a url')).toBe('http://localhost');
  });

  it('comes from what the composer hands in — never from the process-global config', () => {
    // A server started with an explicit config (tests, the Community boot)
    // must not have its environment read behind its back.
    const read = vi.spyOn(configModule, 'getConfig').mockImplementation(() => { throw new Error('read the global config'); });
    try {
      expect((new PreviewManager({ publicUrl: 'https://ws.example.com' }) as unknown as { baseUrl: string }).baseUrl).toBe('https://ws.example.com');
      expect((new PreviewManager() as unknown as { baseUrl: string }).baseUrl).toBe('http://localhost');
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });
});
