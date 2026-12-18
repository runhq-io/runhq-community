/**
 * On open of a job (when the user has no explicit saved tab choice), the job
 * UI should land on the tool the agent most recently opened/used — typically
 * a terminal it ran in during the job — rather than the static Graph. Only
 * when the agent has no usable tool does it fall back to Graph.
 *
 * This is the corrected form of the old "promote to latest tool" behavior.
 * The original "empty job UI" bug was NOT caused by the chat-backing
 * `terminal_chat`: that screenshot had no terminal tab at all (no terminal
 * instance), and the blank pane came from a closed chat + the old broken
 * promote — fixed separately by the pinned-chat job default + Graph fallback.
 *
 * `terminal_chat` is the terminal JobCreator pre-creates for every job. It is
 * a fully live terminal: createSession() spawns a PTY immediately (shell
 * prompt replays on connect), and for chat/agentic jobs the agent's work runs
 * *inside* it (ServerToolExecutor writes commands to that session). It is
 * never blank, so it is a valid — and usually the primary — landing target.
 *
 * Pure and recomputed from live job state on every open — it is NOT persisted.
 * An explicit user tab choice (see jobTabState) takes precedence over this and
 * is checked by the caller before consulting this function.
 */

export interface LandingInstance {
  instanceId: string;
  /**
   * Mirrors the pane's instance union. Only `terminal` is a landing
   * candidate; the rest are accepted so a pane's whole list can be passed in,
   * and are simply never chosen.
   */
  modalityType: 'terminal' | 'files' | 'claude-code';
  label: string;
  lastActivityAt: number;
}

/**
 * The tab id of the most-recently-active terminal the agent has, or null if
 * there is none (caller should then land on Graph).
 *
 * - Every terminal counts, including the pre-created `terminal_chat` — it is
 *   the agent's working terminal for chat/agentic jobs and is never blank.
 * - Other instances are ignored (Files is not a job-UI tool surface). The
 *   job's Browser tab is not an instance: it comes forward on its own when
 *   the job needs its member at the page.
 */
export function pickJobLandingTab(instances: LandingInstance[]): string | null {
  const terminals = instances.filter((inst) => inst.modalityType === 'terminal');
  if (terminals.length === 0) return null;
  return terminals.reduce((a, b) => (b.lastActivityAt > a.lastActivityAt ? b : a)).instanceId;
}
