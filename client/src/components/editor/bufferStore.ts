/**
 * bufferStore — open files and their unsaved edits, held outside React.
 *
 * The Editor pane is unmounted by things that have nothing to do with editing:
 * switching projects clears the tab keep-alive set, and navigating to server
 * home or hitting the reconnect screen tears it down too. When the buffers lived
 * in component state, every one of those silently threw away unsaved work.
 *
 * So the buffers live HERE, in module scope, and the component reads and writes
 * them. An unmount is then no longer an event that loses anything — the pane is
 * a view onto this, not the owner of it.
 *
 * Deliberately in memory only. The previous attempt persisted to browser storage
 * and then to the workspace, and both times the persistence — not the editing —
 * was where the data-loss bugs lived: identity across workspaces, two tabs
 * fighting over one slot, conflict handling that deleted the only copy. Keeping
 * it in memory removes that entire class. The cost is honest and bounded: a
 * browser crash or a page reload loses unsaved edits, and the page's own
 * "leave site?" prompt is what stands in front of that — see `beforeunload`
 * below, which this module owns precisely BECAUSE the pane does not outlive the
 * data.
 */
import type { OpenDocument } from './useOpenDocuments';
import type { TabsState } from '../reviewEditor/tabsModel';

interface ProjectBuffers {
  docs: Map<string, OpenDocument>;
  /** The open tab strip, so coming back looks like you left it. */
  tabs: TabsState | null;
}

/**
 * The identity of a set of buffers: *which files are these?*
 *
 * `projectId` alone is not that answer. Repointing a project at a different
 * folder keeps the id but changes every path, and a workspace restored from
 * another one carries its project ids across. Either way the remembered buffers
 * would be handed to a pane looking at different files — and the paths in them
 * are what a save writes to. So the key is the whole answer: which workspace,
 * which project, which folder.
 */
export function bufferKey(parts: {
  serverId: string | undefined;
  projectId: string;
  root: string;
}): string {
  // Joined on an escaped NUL, which cannot occur in an id or a path, so no
  // combination of parts can collide with another. Written as `\u0000`
  // rather than the raw byte: a literal NUL makes git classify this file as
  // binary, and the whole module then shows up in reviews with no diff body.
  return [parts.serverId ?? 'local', parts.projectId, parts.root].join('\u0000');
}

const byKey = new Map<string, ProjectBuffers>();

function forKey(key: string): ProjectBuffers {
  let entry = byKey.get(key);
  if (!entry) {
    entry = { docs: new Map(), tabs: null };
    byKey.set(key, entry);
  }
  return entry;
}

/** Nothing worth remembering — so merely visiting a project leaves no residue. */
function dropIfEmpty(key: string): void {
  const entry = byKey.get(key);
  if (entry && entry.docs.size === 0 && (entry.tabs === null || entry.tabs.tabs.length === 0)) {
    byKey.delete(key);
  }
}

/**
 * `saving` describes a write that is in flight, and that write belongs to the
 * pane that started it. Once a different pane is reading these buffers, that
 * pane is gone and its reply will never arrive — so handing `saving` back would
 * leave the file dirty with its Save button disabled forever.
 *
 * The honest resting state is "we do not know whether that write landed", which
 * is an error the user can act on: the content and the disk baseline are kept,
 * so the file is dirty and saveable, and `savedHash` still guards the save. If
 * the interrupted write DID land, the next save is refused as stale and the user
 * is told the file changed underneath — which is exactly the truth.
 */
function settle(doc: OpenDocument): OpenDocument {
  if (doc.status !== 'saving') return doc;
  return {
    ...doc,
    status: 'error',
    error: 'A save was interrupted, so it is not known whether it reached disk. Save again.',
  };
}

/** The documents this project had open, as a fresh Map the caller owns. */
export function readDocs(key: string): Map<string, OpenDocument> {
  const docs = new Map<string, OpenDocument>();
  for (const [path, doc] of forKey(key).docs) docs.set(path, settle(doc));
  return docs;
}

/** Replace the remembered documents for a project. */
export function writeDocs(key: string, docs: Map<string, OpenDocument>): void {
  forKey(key).docs = new Map(docs);
  dropIfEmpty(key);
  syncUnloadGuard();
}

/** The tab strip this project had open, or null if it has never been opened. */
export function readTabs(key: string): TabsState | null {
  return forKey(key).tabs;
}

export function writeTabs(key: string, tabs: TabsState): void {
  forKey(key).tabs = tabs;
  dropIfEmpty(key);
}

/** Forget everything under a key. Exposed for tests and teardown. */
export function forgetProject(key: string): void {
  byKey.delete(key);
  syncUnloadGuard();
}

/** Paths with unsaved edits across EVERY project — what an unload prompt needs. */
export function anyUnsaved(): boolean {
  for (const { docs } of byKey.values()) {
    for (const doc of docs.values()) {
      if (doc.status !== 'loading' && doc.status !== 'unreadable' && doc.status !== 'binary') {
        if (doc.content !== doc.saved) return true;
      }
    }
  }
  return false;
}

/**
 * The unload prompt is installed by this module, not by the editor pane.
 *
 * It has to be: the buffers outlive the pane, so a listener owned by the pane is
 * removed exactly when it is most needed — you edit a file, navigate to server
 * home, and the guard over your unsaved work goes with the unmount. Tying the
 * listener's lifetime to the DATA instead means it is present whenever, and only
 * when, there is something to lose.
 */
function onBeforeUnload(e: BeforeUnloadEvent): void {
  if (!anyUnsaved()) return;
  e.preventDefault();
  e.returnValue = '';
}

let guardInstalled = false;

function syncUnloadGuard(): void {
  if (typeof window === 'undefined') return;
  const wanted = anyUnsaved();
  if (wanted === guardInstalled) return;
  if (wanted) window.addEventListener('beforeunload', onBeforeUnload);
  else window.removeEventListener('beforeunload', onBeforeUnload);
  guardInstalled = wanted;
}

/** Whether the unload prompt is currently armed. For tests. */
export function unloadGuardInstalled(): boolean {
  return guardInstalled;
}
