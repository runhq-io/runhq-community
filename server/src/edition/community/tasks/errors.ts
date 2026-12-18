/**
 * Errors the Community stores throw. Each carries the HTTP status the cloud API
 * answers the same condition with, so a route that maps store errors to
 * responses (and a caller that reads `status`) behaves the same in both
 * editions.
 */
export abstract class LocalTaskStoreError extends Error {
  abstract readonly status: 400 | 403 | 404 | 409;
}

/** The task (or the comment / attachment on it) does not exist here. */
export class TaskStoreNotFoundError extends LocalTaskStoreError {
  readonly status = 404 as const;
  constructor(readonly what: 'task' | 'comment' | 'attachment', readonly id: string) {
    super(`${what[0].toUpperCase()}${what.slice(1)} not found: ${id}`);
    this.name = 'TaskStoreNotFoundError';
  }
}

/** A body the store cannot accept (a missing title, a malformed id list). */
export class TaskStoreValidationError extends LocalTaskStoreError {
  readonly status = 400 as const;
  constructor(message: string) {
    super(message);
    this.name = 'TaskStoreValidationError';
  }
}

/**
 * Someone who is not one of this server's people was named where only they may
 * be: a voter, a notification's recipient. Refused, never stored (the cloud's
 * `ForeignVoterError` / `not_a_member`).
 */
export class NotAMemberError extends LocalTaskStoreError {
  readonly status = 403 as const;
  constructor(readonly userId: string, readonly role: 'voter' | 'recipient') {
    super(`${role === 'voter' ? 'Voter' : 'Recipient'} ${userId} is not a member of this server`);
    this.name = 'NotAMemberError';
  }
}

/** The write would duplicate something recorded once by design (a branch push per task). */
export class TaskStoreConflictError extends LocalTaskStoreError {
  readonly status = 409 as const;
  constructor(message: string) {
    super(message);
    this.name = 'TaskStoreConflictError';
  }
}
