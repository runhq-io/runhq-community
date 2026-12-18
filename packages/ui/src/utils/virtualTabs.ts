/**
 * Tool tabs that are NOT backed by a modality instance record.
 *
 * Most tool tabs are addressed by the instance id the server handed back when
 * the instance was created (`terminal-3`, and so on). A handful are not: Files,
 * Browser, SSH, Preview and a channel's chat are addressed by a synthetic
 * `${agentId}_<kind>` id, because the pane either has no server-side instance
 * at all or creates one lazily, after the tab already exists.
 *
 * The distinction matters because `ModalityServer` reconciles the active tab
 * against the live instance list: an active tab pointing at an instance that is
 * gone (a terminal that did not survive a server restart, say) has to move
 * somewhere real. A virtual tab has no instance to find, so running it through
 * that check reads as "gone" and bounces the user away.
 *
 * That is not hypothetical. This list used to be a hand-maintained `||` chain
 * inside the effect, and when a Claude Code tab was briefly added it was not
 * added here — so selecting it rendered the pane and, on the very next commit,
 * threw the user back to the job's terminal. The tab appeared to flash and
 * vanish. One list, exported and tested, is why this file exists. (The Claude
 * Code chat is no longer a tab at all: it is a view of a terminal pane, so it
 * is addressed by that terminal's real instance id.)
 */

export const VIRTUAL_TAB_KINDS = [
  'chat',
  'files',
  'browser',
  'ssh',
  'preview',
] as const;

export type VirtualTabKind = (typeof VIRTUAL_TAB_KINDS)[number];

/** The synthetic tab id for one of the instance-less panes. */
export function virtualTabId(agentId: string, kind: VirtualTabKind): string {
  return `${agentId}_${kind}`;
}

/**
 * Whether `tabId` names one of this channel's instance-less panes — i.e.
 * whether looking it up in the instance list would be meaningless.
 */
export function isVirtualTabId(tabId: string | null | undefined, agentId: string): boolean {
  if (!tabId || !agentId) return false;
  return VIRTUAL_TAB_KINDS.some((kind) => tabId === `${agentId}_${kind}`);
}
