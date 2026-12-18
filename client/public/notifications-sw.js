// Service worker for cross-server notification platform — Web Push delivery.
//
// Registered by client/src/services/webPush.ts at the scope `/notifications-sw/`
// so it doesn't conflict with any future general-purpose service worker.
//
// Receives 'push' events from Mozilla/Google/Apple push services, shows an
// OS notification, and on click opens the deep-link tab.

// The picture on the toast. The app renders each server's icon to a PNG and
// keeps it in Cache Storage (client/src/services/notificationIcons.ts — the
// cache name and key below must match it); a server without one shows RunHQ's
// logo. Handed over as a data: URL because the browser fetches a notification
// icon over the network, never from Cache Storage.
const ICON_CACHE = 'runhq-notification-icons-v1';
const RUNHQ_ICON = '/favicon-192x192.png';
// Android's status-bar glyph: a white silhouette on transparent.
const BADGE = '/notification-badge.png';

async function serverIcon(serverId) {
  if (!serverId || typeof caches === 'undefined') return null;
  const cache = await caches.open(ICON_CACHE);
  const res = await cache.match(`/notification-icons/${encodeURIComponent(serverId)}.png`);
  if (!res) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return `data:image/png;base64,${btoa(bin)}`;
}

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {}
  const title = data.title || 'Notification';
  const body = data.body || '';
  const d = data.data || {};
  const tag = d.notificationId ? String(d.notificationId) : undefined;
  event.waitUntil((async () => {
    // An unreadable cache costs the server's picture, never the notification.
    let icon = null;
    try { icon = await serverIcon(d.serverId); } catch (err) { console.warn('[notifications-sw] server icon', err); }
    await self.registration.showNotification(title, {
      body,
      icon: icon || RUNHQ_ICON,
      badge: BADGE,
      data: d,
      tag,
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  const { serverId, channelId, jobId, taskId } = d;
  // Deep-link priority: the running job/session > the task's channel > the
  // server home. ServerPage hydrates the selection from this path on a cold
  // open (connect effect) or, when a tab is already open, via its URL→store
  // reconciliation effects.
  //
  // For the channel fallback (no running job) carry `?todo=<taskId>` so the
  // app opens the SPECIFIC task, not just its Todo list — TodoView reads which
  // task to open solely from that query param.
  let url = '/';
  if (serverId && jobId) {
    url = `/server/${serverId}/session/${jobId}`;
  } else if (serverId && channelId) {
    url = taskId
      ? `/server/${serverId}/channel/${channelId}?todo=${encodeURIComponent(taskId)}`
      : `/server/${serverId}/channel/${channelId}`;
  } else if (serverId) {
    url = `/server/${serverId}`;
  }
  event.waitUntil((async () => {
    // Route an already-open tab, else open a new one.
    //
    // We must NOT use `client.navigate()` here: this SW is registered at scope
    // `/notifications-sw/` (so it can't collide with a future general SW), which
    // means it does NOT control the app pages at `/` and `/server/...`. Per the
    // Service Worker spec, `WindowClient.navigate()` rejects for a client the SW
    // doesn't control — so navigate() always threw, the open tab just got
    // focused without moving, and the click appeared to do nothing.
    //
    // Instead, postMessage the target URL to the open tab and let it route
    // client-side (App listens on navigator.serviceWorker and calls the router).
    //
    // Tab selection matters when several RunHQ tabs are open: picking an
    // arbitrary one routes/focuses a tab the user isn't looking at, so the
    // window they see never moves ("wrong tab, goes nowhere"). Score the
    // same-origin tabs and route the best one:
    //   +4 already on the target server (right context, no jarring switch)
    //   +2 currently focused
    //   +1 visible
    // If the best tab has no positive signal (only hidden, unrelated tabs) or
    // there are none, open a fresh window instead — that reliably surfaces in
    // front of the user rather than silently routing a hidden background tab.
    const sameOrigin = (await clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .filter((c) => { try { return new URL(c.url).origin === self.location.origin; } catch (_) { return false; } });

    const targetPrefix = serverId ? `/server/${serverId}` : null;
    const onTargetServer = (c) => {
      if (!targetPrefix) return false;
      try {
        const p = new URL(c.url).pathname;
        return p === targetPrefix || p.startsWith(`${targetPrefix}/`);
      } catch (_) { return false; }
    };
    const score = (c) =>
      (onTargetServer(c) ? 4 : 0) + (c.focused ? 2 : 0) + (c.visibilityState === 'visible' ? 1 : 0);

    let best = null;
    let bestScore = 0;
    for (const c of sameOrigin) {
      const s = score(c);
      if (s > bestScore) { bestScore = s; best = c; }
    }

    if (best && bestScore > 0) {
      best.postMessage({ type: 'runhq-notification-click', url });
      // focus() is best-effort: a rejection here must not fall through to
      // opening a duplicate tab — the postMessage above already routes it.
      try { await best.focus(); } catch (_) {}
      return;
    }
    await clients.openWindow(url);
  })());
});
