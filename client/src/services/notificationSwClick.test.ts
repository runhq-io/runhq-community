import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

/**
 * Contract test for the web-push service worker's `notificationclick` handler
 * (`client/public/notifications-sw.js`).
 *
 * Why this exists: the SW is registered at scope `/notifications-sw/`, so it
 * does NOT control the app pages (which live at `/`, `/server/...`). Per the
 * Service Worker spec, `WindowClient.navigate()` rejects for a client the SW
 * does not control — so the SW must NOT rely on navigate() to route an open
 * tab. Instead it must postMessage the target URL to the existing tab (which
 * routes client-side) and focus it, and only `openWindow()` when no tab is
 * open. Clicking an OS notification was doing "nothing" because the handler
 * called navigate() (always rejected) on the already-open tab.
 */

const ORIGIN = 'https://app.example.com';

interface FakeClient {
  url: string;
  focused: boolean;
  visibilityState: 'visible' | 'hidden';
  focus: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
  navigate: ReturnType<typeof vi.fn>;
}

function makeClient(
  url: string,
  opts: { focused?: boolean; visibilityState?: 'visible' | 'hidden' } = {},
): FakeClient {
  return {
    url,
    focused: opts.focused ?? false,
    visibilityState: opts.visibilityState ?? 'hidden',
    focus: vi.fn().mockResolvedValue(undefined),
    postMessage: vi.fn(),
    // navigate REJECTS, mirroring the real browser behavior for an
    // out-of-scope (uncontrolled) client. The handler must not depend on it.
    navigate: vi.fn().mockRejectedValue(new TypeError('client not controlled')),
  };
}

/** Load the SW file and return its captured `notificationclick` handler. */
function loadClickHandler(clients: unknown) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const swPath = path.resolve(here, '../../public/notifications-sw.js');
  const code = readFileSync(swPath, 'utf8');

  const handlers: Record<string, (event: unknown) => void> = {};
  const self = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      handlers[type] = fn;
    },
    location: { origin: ORIGIN },
    registration: { showNotification: vi.fn() },
  };

  // Run the SW source in a sandbox whose globals are our fakes, so the SW's
  // references to `self`, `clients`, and `URL` resolve to them.
  const sandbox = vm.createContext({ self, clients, URL });
  vm.runInContext(code, sandbox, { filename: 'notifications-sw.js' });

  return handlers['notificationclick'];
}

/** Build a fake notificationclick event and run the handler to completion. */
async function fireClick(
  handler: (event: unknown) => void,
  data: Record<string, unknown>,
): Promise<void> {
  let waited: Promise<unknown> = Promise.resolve();
  const event = {
    notification: { close: vi.fn(), data },
    waitUntil: (p: Promise<unknown>) => { waited = p; },
  };
  handler(event);
  await waited;
}

describe('notifications-sw notificationclick', () => {
  it('routes the visible tab via postMessage + focus (not navigate)', async () => {
    const client = makeClient(`${ORIGIN}/server/other`, { visibilityState: 'visible' });
    const clients = {
      matchAll: vi.fn().mockResolvedValue([client]),
      openWindow: vi.fn().mockResolvedValue(null),
    };
    const handler = loadClickHandler(clients);

    await fireClick(handler, { serverId: 'srv-1', jobId: 'job-1' });

    const expectedUrl = '/server/srv-1/session/job-1';
    expect(client.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'runhq-notification-click', url: expectedUrl }),
    );
    expect(client.focus).toHaveBeenCalled();
    // Must not open a second tab when one is already open.
    expect(clients.openWindow).not.toHaveBeenCalled();
  });

  it('opens a new window when no app tab is open', async () => {
    const clients = {
      matchAll: vi.fn().mockResolvedValue([]),
      openWindow: vi.fn().mockResolvedValue(null),
    };
    const handler = loadClickHandler(clients);

    await fireClick(handler, { serverId: 'srv-1', jobId: 'job-1' });

    expect(clients.openWindow).toHaveBeenCalledWith('/server/srv-1/session/job-1');
  });

  it('routes the tab already on the target server, not an arbitrary first tab', async () => {
    // matchAll order puts an unrelated, hidden tab first — the old handler
    // routed/focused that one ("wrong tab, goes nowhere").
    const unrelated = makeClient(`${ORIGIN}/server/other`, { visibilityState: 'hidden' });
    const onTarget = makeClient(`${ORIGIN}/server/srv-1/channel/x`, { visibilityState: 'hidden' });
    const clients = {
      matchAll: vi.fn().mockResolvedValue([unrelated, onTarget]),
      openWindow: vi.fn().mockResolvedValue(null),
    };
    const handler = loadClickHandler(clients);

    await fireClick(handler, { serverId: 'srv-1', jobId: 'job-1' });

    expect(onTarget.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: '/server/srv-1/session/job-1' }),
    );
    expect(onTarget.focus).toHaveBeenCalled();
    expect(unrelated.postMessage).not.toHaveBeenCalled();
    expect(unrelated.focus).not.toHaveBeenCalled();
  });

  it('routes the focused tab when none is on the target server', async () => {
    const hidden = makeClient(`${ORIGIN}/server/a`, { visibilityState: 'hidden' });
    const focused = makeClient(`${ORIGIN}/server/b`, { focused: true, visibilityState: 'visible' });
    const clients = {
      matchAll: vi.fn().mockResolvedValue([hidden, focused]),
      openWindow: vi.fn().mockResolvedValue(null),
    };
    const handler = loadClickHandler(clients);

    await fireClick(handler, { serverId: 'srv-1', jobId: 'job-1' });

    expect(focused.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: '/server/srv-1/session/job-1' }),
    );
    expect(hidden.postMessage).not.toHaveBeenCalled();
  });

  it('opens a new window rather than hijacking a hidden unrelated tab', async () => {
    // All tabs are hidden and none is on the target server — silently routing
    // one would leave the user staring at an unchanged window ("goes nowhere").
    const hidden1 = makeClient(`${ORIGIN}/server/a`, { visibilityState: 'hidden' });
    const hidden2 = makeClient(`${ORIGIN}/server/b`, { visibilityState: 'hidden' });
    const clients = {
      matchAll: vi.fn().mockResolvedValue([hidden1, hidden2]),
      openWindow: vi.fn().mockResolvedValue(null),
    };
    const handler = loadClickHandler(clients);

    await fireClick(handler, { serverId: 'srv-1', jobId: 'job-1' });

    expect(clients.openWindow).toHaveBeenCalledWith('/server/srv-1/session/job-1');
    expect(hidden1.postMessage).not.toHaveBeenCalled();
    expect(hidden2.postMessage).not.toHaveBeenCalled();
  });

  it('falls back to the channel deep-link when there is no job', async () => {
    const client = makeClient(`${ORIGIN}/server/srv-1`);
    const clients = {
      matchAll: vi.fn().mockResolvedValue([client]),
      openWindow: vi.fn().mockResolvedValue(null),
    };
    const handler = loadClickHandler(clients);

    await fireClick(handler, { serverId: 'srv-1', channelId: 'chan-9' });

    expect(client.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: '/server/srv-1/channel/chan-9' }),
    );
  });

  it('opens the specific task via ?todo= on the channel deep-link when there is no job', async () => {
    const client = makeClient(`${ORIGIN}/server/srv-1`);
    const clients = {
      matchAll: vi.fn().mockResolvedValue([client]),
      openWindow: vi.fn().mockResolvedValue(null),
    };
    const handler = loadClickHandler(clients);

    await fireClick(handler, { serverId: 'srv-1', channelId: 'chan-9', taskId: 'task-42' });

    expect(client.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ url: '/server/srv-1/channel/chan-9?todo=task-42' }),
    );
  });
});
