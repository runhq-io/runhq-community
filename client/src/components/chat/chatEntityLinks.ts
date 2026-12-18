/**
 * Where a reference found in chat text actually GOES.
 *
 * {@link ./entityRefs} says what a message names; this says whether that
 * thing exists and what opening it means. The split matters because the two
 * halves fail differently: a scan is a fact about the text, a destination is
 * a fact about this workspace right now — the job may be gone, the ticket may
 * live on another server, the project may have no repo. Anything that cannot
 * be resolved returns null and the reference stays plain text, so chat never
 * shows a link that leads nowhere.
 *
 * Navigation is NOT restated here. App surfaces are reached through
 * `resolveAssistantNavigation` (injected as `surface`), the one function that
 * knows which store writes and which URL put the browser on a job or a task —
 * the same one the assistant's `navigate` tool uses. This module only decides
 * WHICH surface a reference names.
 */
import type { AssistantSurface } from '@runhq/server-protocol';
import type { ChatEntityRef } from './entityRefs';
import type { AppDestination } from './surfaceLink';

/** What clicking a reference does — the same shape any link in chat leads to. */
export type ChatEntityDestination = AppDestination;

/** What a workspace has to answer for a reference to become a destination. */
export interface ChatEntityLookups {
  /**
   * An app surface's URL and the selections that open it —
   * `resolveAssistantNavigation` bound to the connected server. Null when the
   * surface does not resolve (an unknown project, no server).
   */
  surface: (target: AssistantSurface) => { path: string; apply: () => void } | null;
  /** The project's tab-less entry URL — `buildProjectPath`; null with no server. */
  projectPath: (projectId: string) => string | null;
  findJob: (jobId: string) => { projectId: string; name?: string | null } | null;
  /** A task by workspace id, canonical id, or its eight-hex short id. */
  findTask: (key: string) => { id: string; projectId: string | null; title?: string | null } | null;
  findProject: (projectId: string) => { name: string } | null;
  /** Selecting a project — the other half of opening one. */
  selectProject: (projectId: string) => void;
  /**
   * The GitHub repo a bare `#123` belongs to: the project whose conversation
   * this is. Null when that project has no linked repo, which is exactly when
   * a `#123` must stay plain text.
   */
  repo: () => { owner: string; name: string } | null;
}

/** Enough of a name to read in a tooltip without wrapping the whole row. */
function shorten(name: string, max = 60): string {
  return name.length > max ? `${name.slice(0, max - 1)}…` : name;
}

/** The task surface for a task we found locally. */
function taskDestination(
  task: { id: string; projectId: string | null; title?: string | null },
  lookups: ChatEntityLookups,
): ChatEntityDestination | null {
  if (!task.projectId) return null;
  const nav = lookups.surface({ kind: 'task', projectId: task.projectId, taskId: task.id });
  if (!nav) return null;
  return {
    href: nav.path,
    external: false,
    title: task.title ? `Open ticket “${shorten(task.title)}”` : 'Open ticket',
    apply: nav.apply,
  };
}

/**
 * A ticket named by its eight-hex short id that this workspace does not know.
 *
 * `/task/<shortId>` is the product's own share-link route: it asks the cloud
 * which server and channel own the task and routes there
 * (`resolveTaskShareLink`). That is the right destination for a ticket the
 * local store has not hydrated — or one that lives on another server
 * entirely — and it is why an explicit `ticket-…` slug can be linked without
 * first proving the ticket is here.
 */
function taskShareDestination(shortId: string): ChatEntityDestination {
  return { href: `/task/${shortId}`, external: false, title: `Open ticket ${shortId}` };
}

/** Where `ref` goes, or null when nothing here answers to it. */
export function resolveChatEntity(ref: ChatEntityRef, lookups: ChatEntityLookups): ChatEntityDestination | null {
  switch (ref.kind) {
    case 'job': {
      const job = lookups.findJob(ref.value);
      if (!job) return null;
      const nav = lookups.surface({ kind: 'job', projectId: job.projectId, jobId: ref.value });
      if (!nav) return null;
      return {
        href: nav.path,
        external: false,
        title: job.name ? `Open job “${shorten(job.name)}”` : 'Open job',
        apply: nav.apply,
      };
    }
    case 'task': {
      const task = lookups.findTask(ref.value);
      return task ? taskDestination(task, lookups) : null;
    }
    case 'taskBranch': {
      // The `ticket-` slug is explicit enough to link on sight: when the
      // ticket is not in this workspace's store, the share-link route finds it.
      const task = lookups.findTask(ref.value);
      return (task && taskDestination(task, lookups)) ?? taskShareDestination(ref.value);
    }
    case 'taskShort': {
      // A bare hex word could equally be an abbreviated commit sha, so it is
      // linked only when a task here actually answers to it.
      const task = lookups.findTask(ref.value);
      return task ? taskDestination(task, lookups) : null;
    }
    case 'project': {
      const project = lookups.findProject(ref.value);
      const path = lookups.projectPath(ref.value);
      if (!project || !path) return null;
      return {
        href: path,
        external: false,
        title: `Open project “${shorten(project.name)}”`,
        apply: () => lookups.selectProject(ref.value),
      };
    }
    case 'pullRequest': {
      const repo = lookups.repo();
      if (!repo) return null;
      return {
        href: `https://github.com/${repo.owner}/${repo.name}/pull/${ref.value}`,
        external: true,
        title: `Open pull request #${ref.value} on GitHub`,
      };
    }
    default:
      return null;
  }
}
