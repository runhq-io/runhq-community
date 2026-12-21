// Must be first import: kicks off platform-abstraction configuration.
// Stores read platform() at use-site, so configuration must complete
// before bootstrapAuth() runs or any UI renders. The web path resolves
// synchronously (microtask) but RunHQ desktop must ask its main process (the
// secure-storage check), so the module exports a Promise we await below.
import { platformReady } from './platform-web';
import { desktopBridge } from '@runhq/ui/platform/desktopBridge';
// Error monitoring next, so it sees errors from the rest of boot (the cloud's; a Community build gets a stub that reports nothing).
import { initSentry } from './lib/sentry';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import {
  registerTodoStoreAdapter,
  registerWorkflowStoreAdapter,
} from '@runhq/ui';
import { i18nReady, registerEditionCatalogs } from './i18n';
// The edition this bundle is — cloud or Community — resolved at build time
// (vite.config.ts): its boot, its sign-in and its routes (edition/types.ts).
import { edition } from '@edition/entry';
import './index.css';
import { installServerApi } from './edition/installServerApi';
import { useTodoStore } from './stores/todoStore';
import { useWorkflowStore } from './stores/workflowStore';
import { installRunHqBridge } from './lib/nativeBridge';
import { awaitAppHost } from './lib/appHost';
import { installLongFrameReporter } from './lib/longFrameReporter';
import { installDragTracker } from './lib/dragTracker';
import { installMainThreadWatchdog } from './lib/mainThreadWatchdog';
import { installStaleDeployReload } from './lib/staleDeployReload';

initSentry();

// A deploy that replaces this page's assets while it is open breaks every
// code-split import from then on (the file editor first, in practice). Reload
// once, on the first failed chunk, so the page picks up the new build — see
// staleDeployReload for why once, and why this is the right signal.
installStaleDeployReload({ buildId: import.meta.url });

// Before the router reads the URL: whatever the edition takes from the address
// bar (the cloud's sign-up attribution; Community's one-time owner token).
edition.beforeRouting();

// Install the window.runhq RPC bridge BEFORE React renders so any component
// can synchronously check `if (window.runhq)` to feature-detect native
// services (image picker, document picker, biometric). No-op when running
// in a plain browser — only installs when window.ReactNativeWebView is
// present (i.e. the page is loaded inside apps/mobile's WebViewPane).
installRunHqBridge();

// Inside the RunHQ app (an injected, nonce'd handshake)
// the app owns the session: hand it the auth store's refresh and sign-out
// BEFORE bootstrapAuth() below reads the stored session. On Android the
// handshake (and the access token it stores) can land after this script
// starts, so boot waits for it whenever the user agent says we are in the app.
// Settles at once in a browser.
const appHostReady = awaitAppHost();

// Initialize browser-compatible server API (replaces Electron preload), then
// add what only this edition has to it (the cloud's billing, computers and
// members-only edge) before anything connects.
installServerApi(edition);

// The page's own record of a freeze, shipped to the connected workspace's
// log (`GET /api/logs?category=browser`); a stall before any workspace is
// connected has nowhere to go and is dropped by the transport. Two
// recorders share one record of the pointer drag in flight:
//  - the long-frame reporter: a main-thread stall that ENDS, with the
//    scripts that ran in it — this names the cause;
//  - the main-thread watchdog: a worker thread that reports the hang while
//    it is happening — this lands even when the tab is killed, or says the
//    main thread was fine and the freeze is elsewhere (compositor, GPU).
// Installed once, for the page's lifetime; tracker first (see the
// watchdog's note on capture-listener order).
const dragTracker = installDragTracker();
installLongFrameReporter({
  drag: dragTracker,
  report: (report) => { void window.server?.diagnostics?.report({ kind: 'long-frame', report }); },
});
installMainThreadWatchdog({
  drag: dragTracker,
  transport: () => window.server?.diagnostics?.transport() ?? null,
});

// Wire cross-store adapters for jobStore (extracted into @runhq/ui in
// Task 1.8). jobStore needs to coordinate with todoStore + workflowStore,
// which still live in client/ — the adapter pattern lets the package call
// out to them without an upward package -> app dependency. Register before
// any UI renders so the listeners set up by setupListeners() find them.
registerTodoStoreAdapter({
  clearAssignmentForJob: (jobId) => {
    const todoState = useTodoStore.getState();
    for (const [id, todo] of todoState.todos) {
      if (todo.jobId === jobId) {
        useTodoStore.setState((state) => {
          const todos = new Map(state.todos);
          todos.set(id, { ...todo, assignedAgentId: null, jobId: null });
          return { todos };
        });
        break;
      }
    }
  },
  // Used by channelStore (Task 1.11) when marking a todo-type channel read:
  // the "last seen count" baseline must be the current todo count, not the
  // chat-message count. Same adapter so channelStore and jobStore share one
  // registration instead of duplicating wiring.
  getTodoCountByChannel: (channelId) =>
    useTodoStore.getState().getTodoCountByChannel(channelId),
  // Reactive bridge for unreadStore's `useUnreadCount` hook (Task 1.9):
  // todoStore is still in client/, so the package can't subscribe to it
  // directly. Zustand's `subscribe` fires on any state change, which is
  // exactly what useSyncExternalStore needs.
  subscribeChange: (listener) => useTodoStore.subscribe(listener),
});

registerWorkflowStoreAdapter({
  applyEvent: (event) => {
    useWorkflowStore.getState().applyEvent(event as any);
  },
});

// Wait for platform configuration (and, inside the RunHQ app, the host
// handshake — see appHostReady above) before bootstrapping auth or rendering.
// In the web build platformReady resolves on the next microtask; in RunHQ
// desktop it awaits the secure-storage check. Either way, the UI never observes an
// unconfigured platform — bootstrapAuth() needs secureStorage immediately.
//
// bootstrapAuth() itself stays fire-and-forget: the store starts with
// isLoading=true so the UI already shows a loading state until it
// resolves. We only need to await platform readiness, not the auth check
// completing.
// The detected language's catalog is awaited too (i18n: only English is
// bundled), so the first frame is already in the visitor's language.
void Promise.all([platformReady, appHostReady, i18nReady.then(() => registerEditionCatalogs(edition.catalogs))]).then(async () => {
  // A desktop view preloaded on standby waits for the server it is assigned,
  // and starts its session and routing on that server's page.
  const servers = desktopBridge()?.servers;
  if (location.pathname === '/__server-standby' && servers?.onAssign) {
    const serverId = await new Promise<string>((resolve) => {
      servers.onAssign!(resolve);
      void servers.shellReady();
    });
    history.replaceState(null, '', `/server/${encodeURIComponent(serverId)}`);
  }
  edition.startSession();

  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <BrowserRouter>
        <edition.App />
      </BrowserRouter>
    </React.StrictMode>
  );
});
