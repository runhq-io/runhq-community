/**
 * useServerTabRouting — owns the URL ↔ tab-store wiring for the project-navbar
 * shell. Keeps three things in sync:
 *
 *   1. store → URL : the selected project's pane selection — a workspace tab or
 *      a chat channel — (and, on the jobs tab, the selected job) drives the
 *      canonical `/server/:id/project/:pid/<seg>` pathname.
 *   2. URL → store : a canonical project pathname (e.g. from back/forward, a
 *      deep link, or a notification click) selects the project / selection /
 *      job, and points the channel layer at the selection.
 *   3. legacy redirects : old pathnames (`/session/:jobId`, `/process/:jobId`,
 *      `/channel/:channelId`, `/dashboard`, `/agent/:eid`, `/todo/:todoId`)
 *      are resolved to the new canonical tab URL.
 *
 * It is intentionally effect-only — it renders nothing. The pure URL-building
 * lives in serverPath.ts (separately unit-tested); this hook just wires the
 * effects, reusing the caller's `urlSyncRef` guard to avoid URL↔store loops.
 */
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router';
import {
  useTabStore,
  useProjectStore,
  useJobStore,
  useChannelStore,
  useChatDockStore,
  useAgentEntityStore,
  useAppStore,
  DEFAULT_SELECTION,
  isToolId,
  selectionsEqual,
  type PaneSelection,
} from '@runhq/ui';
import { useTodoStore } from '@/stores/todoStore';
import {
  buildSelectionPath,
  buildServerSettingsPath,
  buildTabPath,
  isServerDashboardPath,
  isServerHomePath,
  isOnServer,
  parseTabPath,
} from './serverPath';
import { registerTabLayoutSaver, hydrateTabLayout, localChangeCount } from '@/stores/tabLayoutSync';
import { rememberJobsView, resolveJobsViewJob } from '@/stores/jobsTabMemory';
import { rememberJobsToolTask, rememberTodoView, rememberedViewQuery, todoViewQuery } from '@/stores/todoTabMemory';
import { JOB_REPLY_PARAM, useJobReplyStore } from '@runhq/ui';

// Install the debounced tab-layout saver exactly once for the app lifetime.
registerTabLayoutSaver();

/** The project's live pane selection, read outside of React. */
function selectedSelection(projectId: string): PaneSelection {
  return useTabStore.getState().layouts[projectId]?.selection ?? DEFAULT_SELECTION;
}

/** True when the selection is the jobs tab — the one selection a job id hangs off. */
function isJobsSelection(selection: PaneSelection): boolean {
  return selection.kind === 'tab' && selection.tab === 'jobs';
}

/**
 * The canonical URL of a project's live view — its pane selection and, on the
 * jobs tool, the open job — and the settle point that records the project's
 * jobs view so re-entering the project can restore it.
 *
 * A selected job is "foreign" when it is KNOWN to belong to another project —
 * entry re-scoping should prevent this, but another project's job is never
 * canonicalised into this project's URL. An UNKNOWN job (not yet hydrated —
 * e.g. a deep link on a cold open) is trusted as-is. The path alone would drop
 * the Todo tab's open task (`?todo=`, which TodoView reads), so the query
 * carries the project's remembered task.
 */
function settleProjectUrl(serverId: string, projectId: string): { path: string; query: string } {
  const selection = selectedSelection(projectId);
  const { selectedJobId } = useJobStore.getState();
  const selectedJob = selectedJobId ? useJobStore.getState().getJob(selectedJobId) : undefined;
  const foreign = !!selectedJob && selectedJob.projectId !== projectId;
  const onJobs = isJobsSelection(selection) && !foreign;
  const jobId = onJobs ? (selectedJobId ?? undefined) : undefined;
  if (onJobs) rememberJobsView(projectId, jobId ?? null);
  return {
    path: buildSelectionPath(serverId, projectId, selection, jobId),
    query: rememberedViewQuery(projectId, selection),
  };
}

/**
 * Release the channel layer on entering a project tool.
 *
 * A channel lingering under a tab URL used to pin the persistent channel
 * layer over TabContent so tab clicks looked dead; every tool selection
 * therefore clears it. Chat rooms are no longer selections at all — they
 * open in the chat dock (`openChatRoom`) and never touch this layer.
 */
function releaseChannelLayer(): void {
  if (useChannelStore.getState().selectedChannelId !== null) {
    useChannelStore.getState().selectChannel(null);
  }
}

/**
 * A chat-room deep link (`/project/:pid/chat/:cid`, or the legacy
 * `/channel/:cid`) opens the room in the chat dock, for its project. The URL
 * itself is not canonical: the store→URL effect rewrites it to the project's
 * tool path, which is exactly right — the dock is state beside the page, not
 * a page.
 */
function openChatRoom(channelId: string): void {
  useChatDockStore.getState().showChannel(channelId);
}

export interface UseServerTabRoutingOptions {
  serverId: string | undefined;
  /** WS-connected + initial data hydrated — gate URL→store reconciliation. */
  ready: boolean;
  /** Shared guard (owned by ServerPage) preventing URL↔store ping-pong. */
  urlSyncRef: MutableRefObject<boolean>;
}

export function useServerTabRouting({ serverId, ready, urlSyncRef }: UseServerTabRoutingOptions): void {
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType(); // 'POP' (back/forward) | 'PUSH' | 'REPLACE'
  // react-router hands out a NEW `navigate` on every location change, so an
  // effect depending on it re-runs on every navigation. Effects #1 and #2 must
  // run only on what they are about — a project entry, a store change — or a
  // Back re-runs #1, which restores the project's remembered job over the URL
  // the member just went back to.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const selectedProjectId = useProjectStore((s) => s.selectedProjectId);
  const selectedJobId = useJobStore((s) => s.selectedJobId);
  // Referentially stable: layouts[pid].selection is the stored object and
  // DEFAULT_SELECTION is a module constant, so this never yields a fresh object
  // and can safely be an effect dependency.
  const selection = useTabStore((s) =>
    selectedProjectId ? (s.layouts[selectedProjectId]?.selection ?? DEFAULT_SELECTION) : DEFAULT_SELECTION,
  );

  // Bumped when a navigation lands while effect #1 holds the guard across the
  // layout load: effect #3 stood back from that address then, and nothing else
  // would make it look again (see `superseded` in effect #1).
  const [supersededEntry, setSupersededEntry] = useState(0);
  // A store change effect #2 stood back from because the guard was up (a tool
  // picked in the task between effect #1 settling the address and the guard
  // lifting). Nothing else may come along to make it look again, so lifting
  // the guard runs the same store → URL sync on the live state.
  const storeSyncSkipped = useRef(false);
  const serverIdRef = useRef(serverId);
  serverIdRef.current = serverId;
  const resumeUrlSync = () => setTimeout(() => {
    urlSyncRef.current = false;
    if (!storeSyncSkipped.current) return;
    storeSyncSkipped.current = false;
    syncUrlFromStore(serverIdRef.current, useProjectStore.getState().selectedProjectId);
  }, 0);

  /** Effect #2's sync: settle the address on what the stores select, read live. */
  function syncUrlFromStore(serverId: string | undefined, selectedProjectId: string | null): void {
    if (!serverId || !selectedProjectId) return;
    // The address is another server's: a switch is under way (the router has
    // moved, this render still has the server being left). Canonicalising it
    // onto this server would take the member back to the workspace they left.
    if (!isOnServer(serverId, window.location.pathname)) return;
    // While on the server-home landing or the Dashboard, the project tab store
    // is intentionally "parked" — a background store change (e.g. a job
    // selection arriving over the socket) must not yank the URL back to a
    // project tab and eject the page the user is on.
    if (isServerHomePath(serverId, window.location.pathname)) return;
    if (isServerDashboardPath(serverId, window.location.pathname)) return;
    // Same for any legacy / non-canonical sub-path (`/channel/:cid?todo=`,
    // `/session/:jobId`, `/todo/:tid`, reports, …): effect #3 owns resolving
    // those to a canonical URL, and it can only run once `ready`. On a cold
    // open ServerPage seeds selectedProjectId BEFORE hydration completes — a
    // zustand flush that lands here with ready still false — and canonicalising
    // the seeded project would `replace` the URL and DESTROY the deep-link
    // before the bridge ever sees it (the /task/<shortId> share-link bug).
    // Mirrors effect #1's bail above; effect #3 navigates explicitly in every
    // legacy branch, so deferring costs nothing once it runs.
    const sub = window.location.pathname.replace(`/server/${serverId}`, '').replace(/^\//, '');
    if (!parseTabPath(serverId, window.location.pathname).projectId && sub.length > 0) return;
    const target = settleProjectUrl(serverId, selectedProjectId);
    // Compare against the LIVE pathname (not a closed-over value) so this effect
    // only fires when the store actually diverged from the URL — avoids a
    // redundant re-navigate/re-save micro-loop on project switch.
    // A move from one of this project's own tool URLs — opening a job,
    // leaving it for the list, switching tool — is a step the member took, so
    // it PUSHES: the browser's (and Android's) Back undoes it instead of
    // leaving the app. Only a URL that never named a tool here (the tab-less
    // project URL) is rewritten in place, so it is never a Back stop.
    if (window.location.pathname !== target.path) {
      const current = parseTabPath(serverId, window.location.pathname);
      const step = current.projectId === selectedProjectId && !!current.selection;
      navigateRef.current(target.path + target.query, { replace: !step });
    }
  }


  // 1. On project selected → hydrate its persisted layout, honour any deep-link
  //    tab/job in the current URL, then settle the canonical URL. Runs whenever
  //    the selected project changes to a non-null value.
  //
  //    A deep-link (e.g. refreshing `/project/:pid/jobs/:jobId`) must win over
  //    the persisted active tab AND must not be clobbered: we set urlSyncRef
  //    SYNCHRONOUSLY so the store→URL effect (which runs later in this same flush)
  //    can't strip the jobId before we've resolved it, and only release the guard
  //    after the async hydrate + selection settle.
  useEffect(() => {
    if (!serverId || !selectedProjectId) return;
    let cancelled = false;

    // Capture deep-link intent from the URL for THIS project (a picker switch
    // leaves the previous project's path here, so guard on the project id).
    const entryPath = window.location.pathname;
    const parsed = parseTabPath(serverId, entryPath);
    // The address names a tool — unless the member picks one themselves before
    // the layout has loaded: theirs is the newer choice (see `memberChose` below).
    const changesBefore = localChangeCount(selectedProjectId);
    const isDeepLink = parsed.projectId === selectedProjectId;
    const linkSelection = isDeepLink ? parsed.selection : undefined;
    const deepToolPlace = isDeepLink ? parsed.toolPlace : undefined;
    const deepSettingsTarget = isDeepLink ? parsed.settingsTarget : undefined;
    const linkJob = isDeepLink ? parsed.jobId : undefined;
    const deepChat = isDeepLink ? parsed.chatChannelId : undefined;

    // If the URL is a legacy / non-canonical deep-link path (e.g.
    // `/channel/:cid?todo=`, `/session/:jobId`, `/todo/:tid`, or the server-home
    // landing) DON'T canonicalise the currently-selected project here — that
    // project may just be the seeded last-viewed one (ServerPage seeds it from
    // localStorage on a cold load), and canonicalising it would `replace` the
    // URL to its persisted tab and DESTROY the deep-link before the legacy
    // bridge (effect #3 below) resolves the channel/job to its real project +
    // tab. Effect #3 owns those paths; defer to it.
    const sub = window.location.pathname.replace(`/server/${serverId}`, '').replace(/^\//, '');
    if (!parsed.projectId && sub.length > 0) return;
    // The address still shows ANOTHER project's tool: the member switched
    // project in the app (the picker selects, then this settles the URL), so
    // the move gets its own history entry and the phone's Back returns to the
    // project they left. Anything else here — a deep link, a cold load, a
    // Back/Forward that already moved the URL — is canonicalised in place.
    const switchedFrom = !isDeepLink && !!parsed.projectId && !!parsed.selection;

    urlSyncRef.current = true; // suppress store→URL until we've settled
    // A navigation landed while the layout loaded (a link, Back/Forward): the
    // address no longer is the one this entry read its intent from, and
    // settling would `replace` it with this project's stored view — the newer
    // address lost. Leave it, and hand it to the URL → store reconciliation
    // (effect #3), which stood back from it while the guard was held.
    const superseded = () => window.location.pathname !== entryPath;
    const handOff = () => setTimeout(() => {
      urlSyncRef.current = false;
      setSupersededEntry((n) => n + 1);
    }, 0);

    void hydrateTabLayout(selectedProjectId)
      .then(() => {
        if (cancelled) return;
        if (superseded()) { handOff(); return; }
        // The member picked a tool while the layout loaded: that choice stands,
        // over the address they opened and the saved layout alike.
        const memberChose = localChangeCount(selectedProjectId) !== changesBefore;
        const deepSelection = memberChose ? undefined : linkSelection;
        const deepJob = memberChose ? undefined : linkJob;
        // A deep-linked selection/job wins over the persisted layout.
        if (deepSelection) useTabStore.getState().select(selectedProjectId, deepSelection);
        if (!memberChose && deepToolPlace && parsed.selection?.kind === 'tab') useTabStore.getState().setToolPlace(selectedProjectId, parsed.selection.tab, deepToolPlace);
        if (!memberChose && deepSettingsTarget) useAppStore.getState().setProjectSettingsSection(deepSettingsTarget.section, deepSettingsTarget.tab);
        // Re-scope the (global) job selection to this project: a deep-linked
        // job wins (trusted as-is — on a cold open the jobs may not be
        // hydrated yet), else the project's own last-settled jobs view (so a
        // picker round-trip restores the job the user had open), else none —
        // another project's lingering selection must never leak in here.
        const resolved = deepSelection ?? selectedSelection(selectedProjectId);
        // A `?todo=` link names the ticket to show, in Tickets or (a job with
        // no agent run yet) in Jobs — so it wins over the ticket remembered
        // for the tool (and an old `/todo` address keeps it on its way to
        // `/tickets`), and in Jobs the job last open must not be restored over it.
        const onTickets = resolved.kind === 'tab' && resolved.tab === 'todo';
        const deepTask = !memberChose && ((isJobsSelection(resolved) && !deepJob) || onTickets)
          ? new URLSearchParams(window.location.search).get('todo')
          : null;
        const job = deepTask && !onTickets ? undefined : deepJob ?? resolveJobsViewJob(selectedProjectId);
        useJobStore.getState().selectJob(job ?? null);
        // Entering a project releases any legacy channel selection, or
        // ServerPage's persistent channel layer pins itself over TabContent
        // and tab clicks appear dead. A room deep link opens the dock instead.
        releaseChannelLayer();
        if (!memberChose && deepChat) openChatRoom(deepChat);
        const onJobs = isJobsSelection(resolved);
        if (onJobs) rememberJobsView(selectedProjectId, job ?? null);
        const target = buildSelectionPath(
          serverId, selectedProjectId, resolved, onJobs ? job : undefined,
        );
        if (window.location.pathname !== target) {
          navigateRef.current(
            target + (deepTask ? todoViewQuery(deepTask) : rememberedViewQuery(selectedProjectId, resolved)),
            { replace: !switchedFrom },
          );
        }
        resumeUrlSync();
      })
      .catch(() => { if (superseded()) handOff(); else resumeUrlSync(); });

    return () => { cancelled = true; };
    // location.pathname intentionally omitted — we only want this on project change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId, selectedProjectId]);

  // 2. store → URL : pane-selection / selected-job changes drive the canonical URL.
  useEffect(() => {
    if (!serverId || !selectedProjectId) return;
    if (urlSyncRef.current) { storeSyncSkipped.current = true; return; }
    syncUrlFromStore(serverId, selectedProjectId);
    // location.pathname intentionally omitted — see window.location.pathname above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // `selection` is a dependency, not just `selectedJobId`: while only tabs had
    // a URL a chat selection could never drive one, so picking a chat row left
    // the address bar on the previous tab.
  }, [serverId, selectedProjectId, selection, selectedJobId]);

  // 3. URL → store : reconcile canonical + legacy pathnames into selections.
  //    Gated on `ready` so stores are populated before we try to resolve
  //    jobs/channels/todos by id.
  useEffect(() => {
    if (urlSyncRef.current || !serverId || !ready) return;

    // Canonical project-tab path → drive selections directly.
    const parsed = parseTabPath(serverId, location.pathname);
    if (parsed.projectId) {
      const projectChanged = useProjectStore.getState().selectedProjectId !== parsed.projectId;
      // The URL may only drive the ACTIVE TAB on a genuine browser back/forward
      // (POP) or when entering a different project (deep link / fresh load). For
      // programmatic same-project navigations (REPLACE/PUSH) — e.g. our own
      // store→URL sync, or TodoView's `?todo=` writes racing a tab switch — the
      // store is authoritative; honoring the (often transient) URL here would
      // revert the tab the user just clicked. The store→URL effect re-aligns the
      // URL afterwards.
      const allowTabFromUrl = projectChanged || navigationType === 'POP';
      // ...and only when the URL actually NAMES a selection. A bare project URL
      // (`/project/:pid` — the picker's row href, opened in a new tab, and the
      // mobile shell's project path; also `/project/:pid/chat` with no channel)
      // expresses no preference, so reading DEFAULT_SELECTION out of it would
      // pin — and, through the tab store's saver, PERSIST — 'jobs' over the
      // selection the user actually left the project on. Effect #1 owns that
      // case: it hydrates the layout and settles the URL on the remembered one.
      const urlSelection = parsed.selection;
      const selectionChanged =
        allowTabFromUrl
        && !!urlSelection
        && !selectionsEqual(selectedSelection(parsed.projectId), urlSelection);
      const jobChanged = !!parsed.jobId && useJobStore.getState().selectedJobId !== parsed.jobId;
      // Back from an open job lands on the jobs list's URL, which names no
      // job: that is the list, so the open job closes. Only on Back/Forward —
      // for our own writes the store leads (`openTask` navigates to the bare
      // jobs URL before it clears the job).
      const jobClosed = navigationType === 'POP'
        && !parsed.jobId
        && !!urlSelection && isJobsSelection(urlSelection)
        && useJobStore.getState().selectedJobId !== null;
      // Any channel lingering on a canonical project path is drift: it comes
      // from legacy flows that select-then-navigate (View Task, Reports,
      // notification clicks) and from selections restored during a reconnect
      // window, and it would pin the channel layer over the tool.
      const channelDrifted = useChannelStore.getState().selectedChannelId !== null;
      // A chat URL on an otherwise-settled project still has work to do: the
      // sidebar must open on the room the deep link names.
      const chatToOpen = parsed.chatChannelId;
      // A retired segment that names a CRM section (`/support`) has work to do
      // even when the CRM is already the selection: the section. One that names
      // a page of the CRM's settings (`/sales`) likewise.
      const toolPlace = allowTabFromUrl ? parsed.toolPlace : undefined;
      const settingsTarget = allowTabFromUrl ? parsed.settingsTarget : undefined;
      if (!projectChanged && !selectionChanged && !jobChanged && !jobClosed && !channelDrifted && !chatToOpen && !toolPlace && !settingsTarget) {
        // The project's tab-less URL (a picker row, a "the project" link) for
        // the project already on screen names nothing to change: settle the
        // address on what is on screen. (Entering ANOTHER project this way
        // is effect #1's: it restores that project's remembered view.)
        if (!urlSelection) {
          const target = settleProjectUrl(serverId, parsed.projectId);
          navigate(target.path + target.query, { replace: true });
        }
        return;
      }
      urlSyncRef.current = true;
      useProjectStore.getState().selectProject(parsed.projectId);
      if (selectionChanged && urlSelection) {
        useTabStore.getState().select(parsed.projectId, urlSelection);
      }
      if (toolPlace && parsed.selection?.kind === 'tab') useTabStore.getState().setToolPlace(parsed.projectId, parsed.selection.tab, toolPlace);
      if (settingsTarget) useAppStore.getState().setProjectSettingsSection(settingsTarget.section, settingsTarget.tab);
      if (parsed.jobId) {
        useJobStore.getState().selectJob(parsed.jobId);
        // A URL-driven job entry (back/forward, deep navigation) settles the
        // project's jobs view — record it so a later re-entry restores it.
        rememberJobsView(parsed.projectId, parsed.jobId);
      } else if (jobClosed) {
        useJobStore.getState().selectJob(null);
        rememberJobsView(parsed.projectId, null);
      } else if (projectChanged) {
        // Entering a different project without a job in the URL: drop a
        // selection KNOWN to belong to another project so it can't leak into
        // this project's jobs URL (unknown ids are left for hydration).
        const jobs = useJobStore.getState();
        const lingering = jobs.selectedJobId ? jobs.getJob(jobs.selectedJobId) : undefined;
        if (lingering && lingering.projectId !== parsed.projectId) jobs.selectJob(null);
      }
      if (channelDrifted) releaseChannelLayer();
      if (chatToOpen) openChatRoom(chatToOpen);
      if (chatToOpen || toolPlace || settingsTarget) {
        // Neither a chat URL nor a retired segment is canonical; settle the
        // URL on the project's tool now rather than waiting for a store
        // change to trigger effect #2 (there may be none to wait for).
        const settled = selectedSelection(parsed.projectId);
        const onJobs = isJobsSelection(settled);
        navigate(
          buildSelectionPath(serverId, parsed.projectId, settled, onJobs ? useJobStore.getState().selectedJobId ?? undefined : undefined)
            + rememberedViewQuery(parsed.projectId, settled),
          { replace: true },
        );
      }
      resumeUrlSync();
      return;
    }

    // Legacy pathnames → resolve to the new canonical URL.
    const sub = location.pathname.replace(`/server/${serverId}`, '').replace(/^\//, '');
    const parts = sub.split('/').filter(Boolean);
    if (parts.length === 0) {
      // The bare server URL (the rail's "back into this server", leaving the
      // Home hub) shows the project parked in the stores: settle the address
      // on it. With no project yet, ServerPage's seed + effect #1 own it.
      const projectId = useProjectStore.getState().selectedProjectId;
      if (!projectId) return;
      const target = settleProjectUrl(serverId, projectId);
      navigate(target.path + target.query, { replace: true });
      return;
    }
    const [legacyType, legacyId] = parts;

    const currentProjectId = (): string | null =>
      useProjectStore.getState().selectedProjectId
        ?? useProjectStore.getState().getProjectList()[0]?.id
        ?? null;

    if (legacyType === 'session' || legacyType === 'process') {
      if (!legacyId) return;
      const job = useJobStore.getState().getJob(legacyId);
      urlSyncRef.current = true;
      useJobStore.getState().selectJob(legacyId);
      useChannelStore.getState().selectChannel(null);
      // The query rides along: a job link's `?reply=` (the app's notification
      // "Answer") must reach the canonical URL, where effect #5 takes it.
      const sessionSearch = location.search;
      const openInProject = (projectId: string) => {
        useProjectStore.getState().selectProject(projectId);
        useTabStore.getState().selectTab(projectId, 'jobs');
        navigate(buildTabPath(serverId, projectId, 'jobs', legacyId) + sessionSearch, { replace: true });
      };
      if (job?.projectId) {
        openInProject(job.projectId);
      } else {
        // The job id is all this URL carries, and the hydrated list does not
        // hold it — list hydration leaves archived jobs out. Nothing else
        // re-runs this branch when it turns up (the store→URL effect stands
        // back from legacy paths), so fetch it by id here and finish the
        // redirect, unless the person has moved on meanwhile. This is the
        // project-less job link: notifications, and the RunHQ app opening a
        // job it knows only by id.
        const sessionPath = location.pathname;
        void useJobStore.getState().ensureJob(legacyId).then(() => {
          const fetched = useJobStore.getState().getJob(legacyId);
          if (!fetched?.projectId || window.location.pathname !== sessionPath) return;
          urlSyncRef.current = true;
          openInProject(fetched.projectId);
          resumeUrlSync();
        });
      }
      resumeUrlSync();
      return;
    }

    if (legacyType === 'channel') {
      if (!legacyId) return;
      const channel = useChannelStore.getState().getChannel(legacyId);
      const projectId = channel?.projectId ?? currentProjectId();
      if (!projectId) return;
      // A `?todo=<taskId>` deep-link (ticket share-links, "open ticket" navigations)
      // always targets the Tickets tool, which opens that ticket beside its list. So
      // when it's present, force the Tickets tool and, crucially, CARRY THE QUERY STRING through the canonical rewrite
      // (the path builders only build the path). Dropping it lands the user on
      // the tab with no task open — the post-navbar-redesign deep-link
      // regression. Every other `/channel/:cid` is a chat room: it opens in
      // the chat dock over the project's remembered tool, so folding it onto
      // the jobs tab (what `tabForChannelType` did while standalone chat
      // channels had no home) would not discard the one thing the link named.
      const hasTodoParam = new URLSearchParams(location.search).has('todo');
      const selection: PaneSelection = hasTodoParam
        ? { kind: 'tab', tab: 'todo' }
        : selectedSelection(projectId);
      urlSyncRef.current = true;
      useProjectStore.getState().selectProject(projectId);
      useTabStore.getState().select(projectId, selection);
      // The tool owns the content, so the channel selection the legacy caller
      // made (select-then-navigate flows like "View Task") is dropped or it
      // pins the persistent channel layer over the tab content.
      releaseChannelLayer();
      if (!hasTodoParam) openChatRoom(legacyId);
      navigate(
        buildSelectionPath(serverId, projectId, selection) + location.search,
        { replace: true },
      );
      resumeUrlSync();
      return;
    }

    if (legacyType === 'todo') {
      if (!legacyId) return;
      const todo = useTodoStore.getState().todos.get(legacyId);
      const channel = todo ? useChannelStore.getState().getChannel(todo.channelId) : undefined;
      const projectId = channel?.projectId ?? currentProjectId();
      if (!projectId) return;
      // The ticket id lives in the PATH here (`/todo/:taskId`) but the Tickets
      // tool reads it from `?todo=`, so move it into the query on the canonical URL.
      urlSyncRef.current = true;
      useProjectStore.getState().selectProject(projectId);
      useTabStore.getState().selectTab(projectId, 'todo');
      useChannelStore.getState().selectChannel(null);
      navigate(
        `${buildTabPath(serverId, projectId, 'todo')}?todo=${encodeURIComponent(legacyId)}`,
        { replace: true },
      );
      resumeUrlSync();
      return;
    }

    if (legacyType === 'agent') {
      // Agents live in Server settings › Agents now (they are the server's,
      // not a project's). Select the agent so the section opens on its editor.
      if (legacyId) useAgentEntityStore.getState().selectAgentEntity(legacyId);
      useAppStore.getState().setServerSettingsTab(null);
      navigate(buildServerSettingsPath(serverId, 'agents'), { replace: true });
      return;
    }

    // The server-home landing ('home'), the Dashboard ('dashboard') and any
    // unknown legacy segment (e.g. reports, settings pages) are left untouched
    // — they are server-level pages ServerPage renders off the pathname, not
    // project tabs this hook owns.
  }, [location.pathname, serverId, ready, navigate, urlSyncRef, navigationType, supersededEntry]);

  // 5. A job URL's `?reply=<text>` — what someone typed into a notification's
  //    "Answer" in the RunHQ app. The text goes to
  //    that job's composer as a draft (useJobReplyStore; never sent for them)
  //    and leaves the URL at once, replacing the entry, so a reload or a Back
  //    does not put it in again. Runs on the canonical job path only: the
  //    project-less `/session/:jobId` keeps its query through effect #3's
  //    redirect and lands here.
  useEffect(() => {
    if (!serverId) return;
    const params = new URLSearchParams(location.search);
    if (!params.has(JOB_REPLY_PARAM)) return;
    const { jobId } = parseTabPath(serverId, location.pathname);
    if (!jobId) return;
    const text = params.get(JOB_REPLY_PARAM) ?? '';
    params.delete(JOB_REPLY_PARAM);
    useJobReplyStore.getState().offer(jobId, text);
    const rest = params.toString();
    navigate(`${location.pathname}${rest ? `?${rest}` : ''}${location.hash}`, { replace: true });
  }, [serverId, location.pathname, location.search, location.hash, navigate]);

  // 4. Todo-tab memory : while the URL is a project's Todo tab, its `?todo=`
  //    IS the tab's settled view — opening, switching and closing a task all
  //    land here — so record it for the store→URL effect to restore on the
  //    next entry. Leaving the tab rewrites the path, never this record.
  useEffect(() => {
    if (!serverId) return;
    const parsed = parseTabPath(serverId, location.pathname);
    if (!parsed.projectId || parsed.selection?.kind !== 'tab') return;
    const todoId = new URLSearchParams(location.search).get('todo');
    if (parsed.selection.tab === 'todo') rememberTodoView(parsed.projectId, todoId);
    if (parsed.selection.tab === 'jobs') rememberJobsToolTask(parsed.projectId, parsed.jobId ? null : todoId);
  }, [serverId, location.pathname, location.search]);
}

// Re-export so callers can keep building canonical paths without a second import.
export { isToolId };
