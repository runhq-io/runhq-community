/**
 * Pure decision helpers for the todo publish/visibility coupling.
 * Kept side-effect-free so the gate + visibility rules are unit-testable
 * independently of the cloud-coupled PATCH /todos/:id handler.
 */

/** True when the request changes isPublished — such a change requires
 *  manage_todos even for the task creator (creators do NOT bypass publish). */
export function isPublishChange(
  body: { isPublished?: boolean },
  existing: { isPublished: boolean },
): boolean {
  return body.isPublished !== undefined && body.isPublished !== existing.isPublished;
}

/** Visibility to send to the canonical update; undefined = leave unchanged.
 *  Explicit body.visibility always wins; otherwise publishing a non-public
 *  task promotes it to 'public'. */
export function canonicalVisibilityUpdate(
  body: { visibility?: 'public' | 'private'; isPublished?: boolean },
  existing: { visibility: 'public' | 'private' },
): 'public' | 'private' | undefined {
  if (body.visibility === 'public') return 'public';
  if (body.visibility === 'private') return 'private';
  if (body.isPublished === true && existing.visibility !== 'public') return 'public';
  return undefined;
}

/** Effective visibility after this update — used for the attachment
 *  promote/demote decision (never undefined). */
export function effectiveVisibility(
  body: { visibility?: 'public' | 'private'; isPublished?: boolean },
  existing: { visibility: 'public' | 'private' },
): 'public' | 'private' {
  return canonicalVisibilityUpdate(body, existing) ?? existing.visibility;
}
