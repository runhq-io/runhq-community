/**
 * ToolLibraryPane — the tool library, wired to this app's stores.
 *
 * `ToolLibraryView` is deliberately presentational (it takes lists and gives
 * back callbacks); this is the one place that knows where those lists come
 * from: the user's own arrangement of this project in the tab store, the
 * tool counts the strip and the pane's project rows show, and the URL builder.
 * Keeping the two apart is what lets the page be rendered in a test — and in
 * a screenshot rig — without a connected server.
 *
 * It is mounted by `TabContent` for the `library` pane selection, so it lives
 * inside the same keep-alive host as every tool: leaving the library and
 * coming back keeps its scroll position.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  DEFAULT_STRIP_TOOLS,
  useAppStore,
  useProjectStore,
  useTabStore,
  resolveToolId,
  type ProjectToolCounts,
  type ToolRequirement,
} from '@runhq/ui';
import { isAssistantAnchor } from '@runhq/server-protocol';
import { useProjectToolCounts } from '@/hooks/useToolCounts';
import { useProjectGithubLinked } from '@/hooks/useProjectGithubLinked';
import { usePaneVisible } from '../navbar/paneVisibility';
import { useSdkRequirementState } from './sdkRequirement';
import { focusAnchor } from '../chat/assistant/anchors';
import { buildTabPath, TOOL_LIBRARY_FOCUS_PARAM } from '../../pages/serverPath';
import { ToolLibraryView, type ToolRequirementState } from './ToolLibraryView';

export interface ToolLibraryPaneProps {
  projectId: string;
}

export function ToolLibraryPane({ projectId }: ToolLibraryPaneProps) {
  const serverId = useProjectStore((s) => s.projects.get(projectId)?.serverId);
  // Read the stored list directly, falling back to the module-level
  // default — NOT through `getStripTabs`, which builds a
  // fresh layout object for a project that has none yet. A selector that
  // returns a new array on every call makes React's store subscription
  // decide the snapshot never settles. Same rule the shell follows in
  // `Layout.tsx`.
  const enabled = useTabStore((s) => s.layouts[projectId]?.stripTabs ?? DEFAULT_STRIP_TOOLS);
  const counts = useToolCounts(projectId);
  const requirementState = useRequirementState(serverId, projectId);

  // `?tool=<id>` — a deep link straight to one card (the chat agent's own,
  // when it offers a tool the user has not enabled). Validated here: a
  // hallucinated or retired id simply focuses nothing.
  const [params] = useSearchParams();
  const focusTool = resolveToolId(params.get(TOOL_LIBRARY_FOCUS_PARAM)) ?? null;

  const store = useTabStore.getState;

  return (
    <ToolLibraryView
      enabled={enabled}
      counts={counts}
      hrefFor={serverId ? (tool) => buildTabPath(serverId, projectId, tool) : undefined}
      focusTool={focusTool}
      onOpen={(tool) => store().selectTab(projectId, tool)}
      onEnable={(tool) => store().showTab(projectId, tool)}
      onDisable={(tool) => store().hideTab(projectId, tool)}
      onOpenRequirement={(requirement) => openRequirement(projectId, requirement)}
      requirementState={requirementState}
    />
  );
}

/**
 * Open the settings place a tool's requirement names — a section, and in the
 * CRM a tab. The catalog types it as a `ProjectSettingsTarget`, so a typo in a
 * definition fails the build rather than landing on a blank section.
 */
function openRequirement(projectId: string, requirement: ToolRequirement): void {
  useAppStore.getState().setProjectSettingsSection(requirement.section, requirement.tab);
  useTabStore.getState().selectTab(projectId, 'settings');
  // The same highlight the chat agent's `navigate` uses: it polls for the
  // element, so it does not matter that the section has not rendered yet.
  if (requirement.focus && isAssistantAnchor(requirement.focus)) void focusAnchor(requirement.focus);
}

/**
 * Whether this project already has what each requirement names, from the same
 * reads Settings draws: the GitHub link (Settings › GitHub) and the SDK's
 * readiness (Settings › SDK). A linked project's Git card used to say "Needs
 * a GitHub repo" regardless, as if nothing were set up. Requirements with no
 * live read here (a deploy environment, Stripe) stay `unchecked` and are
 * drawn as before.
 */
function useRequirementState(
  serverId: string | undefined,
  projectId: string,
): (requirement: ToolRequirement) => ToolRequirementState {
  // The library stays mounted behind other panes: read the link again each
  // time it comes back on screen, so one just made in Settings › GitHub counts.
  const shown = useTimesShown();
  const github = useProjectGithubLinked(projectId, shown);
  const sdk = useSdkRequirementState(serverId, projectId);
  return useCallback((requirement: ToolRequirement): ToolRequirementState => {
    switch (requirement.section) {
      case 'github':
        if (github.loading) return 'checking';
        return github.linked ? 'met' : 'missing';
      case 'sdk':
        return sdk;
      default:
        return 'unchecked';
    }
  }, [github.loading, github.linked, sdk]);
}

/** How many times this keep-alive pane has come back on screen (0 until it first does). */
function useTimesShown(): number {
  const visible = usePaneVisible();
  const [times, setTimes] = useState(0);
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current) setTimes((n) => n + 1);
    wasVisible.current = visible;
  }, [visible]);
  return times;
}

/**
 * One project's tool counts — the same numbers the strip and the pane's
 * project rows show, from the same store projection. A pure read: opening the library
 * fires no request of its own.
 */
function useToolCounts(projectId: string): ProjectToolCounts | undefined {
  const ids = useMemo(() => [projectId], [projectId]);
  return useProjectToolCounts(ids).get(projectId);
}
