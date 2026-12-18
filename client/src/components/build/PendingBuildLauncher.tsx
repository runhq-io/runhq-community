/**
 * PendingBuildLauncher — finishes a build that was asked for before the
 * workspace could run it.
 *
 * A first-time user types their idea on the welcome screen, then spends the
 * next minute or two watching a machine boot (with a Stripe round trip in the
 * middle). The prompt is parked against the workspace id (`buildIntent`); this
 * component is what redeems it, the moment the workspace is actually usable.
 *
 * It is a VISIBLE step, not a silent background effect. Creating a project and
 * starting a coding agent are things the user asked for and should watch happen
 * — and when it fails (a workspace that came up wedged, an agent that couldn't
 * start) they get the reason and a retry instead of an empty workspace that
 * quietly forgot what they wanted.
 *
 * It is also NON-BLOCKING, and that is the load-bearing decision here. Waiting
 * for a workspace is a background wait, not a modal interaction: the thing the
 * user most needs to see while it drags on is the workspace's OWN state — the
 * provisioning progress bar, `WorkspaceLoadFailed`, the reconnect overlay. A
 * full-viewport scrim would hide exactly that, so a machine that never comes up
 * would leave the user staring at "waiting…" over an error they were never
 * shown, with clearing site data as the only way out. This renders as a corner
 * card over its own state instead, and never covers the app.
 *
 * Self-contained on purpose: ServerPage mounts it with two props and knows
 * nothing else about builds.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Loader2, Sparkles, X } from 'lucide-react';
import { serverBridge, useAuthStore } from '@runhq/ui';
import { buildCoder } from '@/lib/build/coders';
import {
  clearPendingBuild,
  readPendingBuild,
  stashPendingBuild,
  type BuildIntent,
} from '@/lib/build/buildIntent';
import { resolveLaunchCoder, type LaunchCoderDeps } from '@/lib/build/launchCoder';
import { readCoderAvailability } from '@/lib/build/useCoderAvailability';
import { useBuildLaunch } from './useBuildLaunch';

/** The live workspace, asked through the same bridge every coder sign-in uses. */
const LIVE_LAUNCH_CODER_DEPS: LaunchCoderDeps = {
  readAvailability: readCoderAvailability,
  readAccounts: async () => {
    const api = serverBridge()?.claudeAccounts;
    if (!api) throw new Error('No Claude accounts on this workspace');
    return api.get();
  },
  addRunhqPool: async () => {
    const api = serverBridge()?.claudeAccounts;
    if (!api) throw new Error('No Claude accounts on this workspace');
    return api.addRunhq();
  },
};

export interface PendingBuildLauncherProps {
  serverId: string;
  /**
   * True once this workspace is connected AND its data has hydrated. Creating
   * the project needs the connection; reading the existing projects (to avoid
   * handing the new one a folder another project already owns) needs the
   * hydration.
   */
  ready: boolean;
}

/**
 * One redemption attempt. `discarded` is mutated in place so the in-flight
 * async body — which closes over its OWN ticket — sees the user's decision
 * without needing a dependency on component state that may since have moved on.
 */
interface LaunchTicket {
  /** The (workspace, user) this launch belongs to. */
  key: string;
  serverId: string;
  userId: string;
  discarded: boolean;
}

/** A pending record together with the (workspace, user) it was read for. */
interface LoadedIntent {
  key: string;
  intent: BuildIntent | null;
}

/** Identity of "which record is loaded". Escaped NUL — never a raw one in source. */
function intentKey(serverId: string, userId: string | null): string {
  return `${serverId}\u0000${userId ?? ''}`;
}

export function PendingBuildLauncher({ serverId, ready }: PendingBuildLauncherProps) {
  const { t } = useTranslation('welcome');
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const currentKey = intentKey(serverId, userId);
  // The loaded record and the identity it was loaded FOR, held as one value so
  // they cannot be observed out of step. Read once per (workspace, user): a
  // re-render must not resurrect an intent the launch just consumed, and must
  // not miss one cleared in another tab.
  const [loaded, setLoaded] = useState<LoadedIntent>(
    () => ({ key: currentKey, intent: userId ? readPendingBuild(serverId, userId) : null }),
  );
  // Only trust the record while it still belongs to the workspace on screen.
  // A prop change lands a render BEFORE the effect that reloads state, so
  // without this the launch effect would run with the previous workspace's
  // intent and the new workspace's id — claiming the new workspace's record
  // and running the OLD prompt on it, destroying the real one.
  const intent = loaded.key === currentKey ? loaded.intent : null;
  const { launch, launching, error, clearError, reset } = useBuildLaunch();
  const [retry, setRetry] = useState(0);
  // The launch currently owned by this component, if any. Per-LAUNCH rather
  // than per-component, because the component is reused across a workspace
  // change (ServerPage renders one instance and only its `serverId` prop
  // changes). A single shared "discarded" flag was therefore reset by the
  // switch, so a discarded launch on A could re-park its prompt after the user
  // had moved to B — and A's late success could blank out B's launcher. Each
  // launch now carries its own ticket and only touches shared state while its
  // ticket is still the current one.
  const ticketRef = useRef<LaunchTicket | null>(null);

  // Reload ONLY when the workspace or the signed-in user actually changes.
  // Re-reading on mount as well looks harmless but is not: `useState` has
  // already loaded the same record, so re-setting it would hand the launch
  // effect a structurally identical object with a NEW IDENTITY, changing its
  // deps, firing its cleanup, and abandoning the launch it had just started —
  // the result would be discarded, so a failure never re-parked the prompt and
  // a success never dismissed the card.
  useEffect(() => {
    const key = intentKey(serverId, userId);
    if (loaded.key === key) return;
    // Any launch still in flight belongs to the workspace we just left. Drop
    // our claim on it — it keeps its own ticket and will finish honestly — so
    // its completion cannot write over the new workspace's state. `reset` also
    // clears its spinner and error, which would otherwise be read as belonging
    // to the workspace now on screen.
    ticketRef.current = null;
    reset();
    setLoaded({ key, intent: userId ? readPendingBuild(serverId, userId) : null });
  }, [serverId, userId, loaded.key, reset]);

  useEffect(() => {
    if (!intent || !ready || !userId) return;

    // CLAIM the record before doing any work, and re-park it only if the launch
    // fails. Clearing it afterwards instead made the intent a shared resource:
    // a second tab on the same booting workspace would read the same record and
    // run the same prompt again, and React's Strict Mode effect replay did the
    // same thing single-tab in development. Deleting first makes redemption
    // single-consumer — whoever removes the record owns it.
    //
    // RESIDUAL: read-then-clear is two localStorage operations with no CAS, so
    // two tabs whose workspaces become ready within the same instant could both
    // read before either clears. Closing that needs a server-side claim (the
    // same shape as the folder-allocation follow-up); the realistic repeats —
    // a reload, and Strict Mode's replay — are closed here.
    if (!readPendingBuild(serverId, userId)) return;
    clearPendingBuild(serverId);

    // Deliberately NOT gated on an effect-cleanup "cancelled" flag: cleanup
    // fires on a real unmount and on Strict Mode's replay, and skipping the
    // re-park there destroyed the prompt outright — claimed from storage, then
    // dropped on the floor when the launch failed. The claim already makes this
    // run unique, and the ticket (not the effect's lifetime) decides what the
    // completion is still entitled to touch.
    const ticket: LaunchTicket = { key: currentKey, serverId, userId, discarded: false };
    ticketRef.current = ticket;
    void (async () => {
      // The coder was picked before this workspace existed: now it can say
      // which one can actually run (and put Claude Code on the RunHQ pool when
      // none can). The intent keeps the person's own pick, so a retry asks again.
      const coder = await resolveLaunchCoder(intent.coder, LIVE_LAUNCH_CODER_DEPS);
      if (ticket.discarded) return;
      const result = await launch({ ...intent, coder }, { shouldReveal: () => !ticket.discarded });
      // Re-parking is DURABLE state belonging to this launch's own workspace,
      // so it happens whether or not this component still cares — a failed
      // launch must leave the prompt recoverable by a reload or the retry
      // button, unless the user discarded it meanwhile.
      if (!result && !ticket.discarded) {
        stashPendingBuild(ticket.serverId, intent, ticket.userId);
        return;
      }
      // UI state, by contrast, belongs to whatever the component is showing
      // NOW. A launch the component has since moved on from must not blank out
      // the card of the workspace it moved on to.
      if (result && ticketRef.current === ticket) setLoaded({ key: ticket.key, intent: null });
    })();
  }, [intent, ready, retry, launch, serverId, userId]);

  const onRetry = useCallback(() => {
    if (!intent || !userId) return;
    ticketRef.current = null;
    clearError();
    // Re-park before re-running: the effect only launches what it can CLAIM,
    // and the failed attempt's own re-park lands a tick later. Writing it here
    // too is idempotent and removes the ordering question entirely. If the
    // write itself cannot land (storage full or disabled) the retry no-ops —
    // which is consistent, since localStorage IS the medium this whole handoff
    // travels on; a reload is the recovery there.
    stashPendingBuild(serverId, intent, userId);
    setRetry((n) => n + 1);
  }, [clearError, intent, serverId, userId]);

  const onDiscard = useCallback(() => {
    // Marks THIS launch (if one is running) — never a later one, which is what
    // a component-wide flag would have done after a workspace change.
    if (ticketRef.current) ticketRef.current.discarded = true;
    clearPendingBuild(serverId);
    setLoaded({ key: currentKey, intent: null });
  }, [serverId, currentKey]);

  if (!intent) return null;

  const working = ready || launching;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={t('buildLaunchRegionLabel')}
      className="fixed bottom-4 right-[var(--runhq-corner-right,1rem)] z-[70] w-[min(22rem,calc(100vw-2rem))] rounded-xl border border-slate-700 bg-slate-800 shadow-2xl shadow-black/40"
    >
      <div className="flex items-start gap-3 px-4 py-3">
        <div
          className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
            error ? 'bg-red-500/15' : 'bg-blue-600/15'
          }`}
        >
          {error ? (
            <AlertCircle className="w-4 h-4 text-red-400" />
          ) : (
            <Sparkles className="w-4 h-4 text-blue-400" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-white truncate">
            {error ? t('buildLaunchFailedTitle') : t('buildLaunchTitle', { name: intent.projectName })}
          </p>

          {/* The prompt, quoted back. It is the thing the user is waiting on, and
              seeing it is the proof that nothing was lost across the round trip. */}
          <p className="text-xs text-slate-400 mt-1 line-clamp-3 whitespace-pre-wrap break-words">
            {intent.prompt}
          </p>

          {error ? (
            <>
              <p className="text-xs text-red-300 mt-2">{error}</p>
              <div className="flex items-center gap-2 mt-3">
                <button
                  onClick={onRetry}
                  className="px-3 py-1.5 text-xs font-medium bg-blue-300 hover:bg-blue-200 text-slate-950 rounded-lg transition-colors"
                >
                  {t('buildLaunchRetry')}
                </button>
                <button
                  onClick={onDiscard}
                  className="px-2.5 py-1.5 text-xs text-slate-400 hover:text-white transition-colors"
                >
                  {t('buildLaunchDiscard')}
                </button>
              </div>
            </>
          ) : (
            <div className="flex items-start gap-2 mt-2 text-xs text-slate-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 mt-px" />
              {/* Wraps rather than truncates — this line is the only thing that
                  says WHY nothing is happening yet, so it must be readable. */}
              <span className="min-w-0">
                {working ? t('buildLaunchCreating') : t('buildLaunchWaiting')}
              </span>
            </div>
          )}

          {!error && (
            <p className="text-[11px] text-slate-500 mt-1.5">
              {t('buildLaunchWith', { coder: buildCoder(intent.coder).label })}
            </p>
          )}
        </div>

        {/* Always available, in every state. A workspace that never comes online
            must not leave the user with a card they cannot get rid of. */}
        <button
          onClick={onDiscard}
          aria-label={t('buildLaunchDiscard')}
          title={launching ? t('buildLaunchDiscardInFlight') : t('buildLaunchDiscard')}
          className="shrink-0 -mr-1 -mt-0.5 p-1 rounded text-slate-500 hover:text-white hover:bg-slate-700 transition-colors"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
