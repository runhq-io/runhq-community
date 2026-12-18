/**
 * The `runhq:create-project` window event — how any surface opens the New
 * Project modal that Layout mounts, in the mode it wants.
 *
 * One typed constructor + one typed reader, so the mode a button asks for and
 * the mode the modal opens in can never be spelled differently. Kept free of
 * React so the modal's module is not pulled in by every button that merely
 * dispatches the event.
 */

/**
 * `build` — describe what you want and a coding agent starts on it (the
 * prompt-first path, and the default). `blank` — an empty project; by default
 * a new GitHub repository is created and cloned into it. `github` — from an
 * existing GitHub repository.
 */
export type NewProjectMode = 'build' | 'blank' | 'github';

export const CREATE_PROJECT_EVENT = 'runhq:create-project';

export const DEFAULT_NEW_PROJECT_MODE: NewProjectMode = 'build';

const MODES: ReadonlySet<string> = new Set<NewProjectMode>(['build', 'blank', 'github']);

export function isNewProjectMode(value: unknown): value is NewProjectMode {
  return typeof value === 'string' && MODES.has(value);
}

export function createProjectEvent(mode: NewProjectMode = DEFAULT_NEW_PROJECT_MODE): CustomEvent<{ mode: NewProjectMode }> {
  return new CustomEvent(CREATE_PROJECT_EVENT, { detail: { mode } });
}

/** The mode a received event asks for; an unrecognised or missing one opens the default. */
export function newProjectModeOf(event: Event): NewProjectMode {
  const mode = (event as CustomEvent<{ mode?: unknown }>).detail?.mode;
  return isNewProjectMode(mode) ? mode : DEFAULT_NEW_PROJECT_MODE;
}
