/**
 * lazyPages — the app's routes, each in its own chunk.
 *
 * Every page used to be a static import of App.tsx, so the entry chunk was
 * the whole app (5.8 MB, 1.7 MB compressed) and nothing rendered until all of
 * it had downloaded and parsed. On a slow or lossy link that is minutes of a
 * blank screen, and a connection reset mid-download starts it over. Split per
 * route, the entry is the shell — router, auth, the app-wide banners — and a
 * visit downloads only the page it opens, as separate files the browser
 * caches one by one.
 *
 * The server shell splits the same way below: the sections and tools a member
 * opens now and then (settings, the CRM, Marketing, Evolve, Analytics, Revenue,
 * Reports, Errors) load when opened, so the workspace — jobs, tasks, chat, the
 * terminal — is what a visit waits for. Each view is defined once here, so a
 * view shown from two places shares one loaded component.
 *
 * These are the pages both editions route. The pages only the cloud app
 * routes (its sign-in, billing, invites, share links, …) are defined with the
 * cloud entry (edition/cloud/lazyPages.tsx), so a Community build never
 * imports them.
 *
 * Built on {@link lazyChunk}: a page whose chunk is in flight shows the same
 * spinner the app shows while it routes, and one whose chunk failed shows the
 * reload screen instead of unmounting the app.
 */
import React from 'react';
import { Loader2 } from 'lucide-react';
import { ChunkLoadFailed, lazyChunk } from '@/components/lazyChunk';

/** Fills the page area while a page's chunk loads; matches HomeRedirect's. */
export const PageLoading: React.FC = () => (
  <div className="h-full flex items-center justify-center bg-slate-900">
    <Loader2 className="w-8 h-8 animate-spin text-slate-400" aria-hidden="true" />
  </div>
);

/**
 * A route page, loaded when first shown.
 *
 * Every definition is marked `@__PURE__`: a page no route of this build
 * renders is then dropped with its chunk, instead of kept because the bundler
 * cannot prove that defining it does nothing.
 */
export function lazyPage<P extends object>(load: () => Promise<React.ComponentType<P>>): React.FC<P> {
  return lazyChunk<P>(load, {
    renderLoading: () => <PageLoading />,
    renderError: () => <ChunkLoadFailed what="this page" fill="h-full" />,
  });
}

export const ServerPage = /* @__PURE__ */ lazyPage(() => import('./ServerPage').then((m) => m.ServerPage));
export const Settings = /* @__PURE__ */ lazyPage(() => import('./Settings').then((m) => m.Settings));

// ── Inside the server shell ────────────────────────────────────────────────
export const ServerSettings = /* @__PURE__ */ lazyPage(() => import('./ServerSettings').then((m) => m.ServerSettings));
export const ProjectSettingsPage = /* @__PURE__ */ lazyPage(() => import('./ProjectSettingsPage').then((m) => m.ProjectSettingsPage));
export const ChannelSettingsPage = /* @__PURE__ */ lazyPage(() => import('./ChannelSettingsPage').then((m) => m.ChannelSettingsPage));
export const AgentEntitySettingsPage = /* @__PURE__ */ lazyPage(() =>
  import('./AgentEntitySettingsPage').then((m) => m.AgentEntitySettingsPage),
);
export const AgentsPage = /* @__PURE__ */ lazyPage(() => import('../components/AgentsPage').then((m) => m.AgentsPage));
export const ReportsView = /* @__PURE__ */ lazyPage(() => import('../components/reports/ReportsView').then((m) => m.ReportsView));
export const PullRequestsPage = /* @__PURE__ */ lazyPage(() => import('./home/PullRequestsPage').then((m) => m.PullRequestsPage));
export const MarketingPortfolioPage = /* @__PURE__ */ lazyPage(() =>
  import('./home/MarketingPortfolioPage').then((m) => m.MarketingPortfolioPage),
);
export const CrmView = /* @__PURE__ */ lazyPage(() => import('../components/users/CrmView').then((m) => m.CrmView));
export const EvolveView = /* @__PURE__ */ lazyPage(() => import('../components/evolve/EvolveView').then((m) => m.EvolveView));
export const AnalyticsView = /* @__PURE__ */ lazyPage(() => import('../components/analytics/AnalyticsView').then((m) => m.AnalyticsView));
export const MarketingView = /* @__PURE__ */ lazyPage(() => import('../components/marketing/MarketingView').then((m) => m.MarketingView));
export const RevenueView = /* @__PURE__ */ lazyPage(() => import('../components/revenue/RevenueView').then((m) => m.RevenueView));
export const ErrorsView = /* @__PURE__ */ lazyPage(() => import('../components/errors/ErrorsView').then((m) => m.ErrorsView));
