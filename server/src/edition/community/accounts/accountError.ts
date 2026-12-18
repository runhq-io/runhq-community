/** A refusal of the local accounts, answered by the routes as `{ error: code, message }` with `status`. */
export type AccountErrorCode =
  | 'invalid_credentials'
  | 'too_many_attempts'
  | 'invalid_owner_token'
  | 'setup_required'
  | 'owner_exists'
  | 'invalid_invite'
  | 'email_taken'
  | 'invalid_email'
  | 'invalid_name'
  | 'weak_password'
  | 'not_found'
  | 'forbidden'
  | 'invalid_port'
  | 'previews_unavailable';

export class AccountError extends Error {
  constructor(readonly code: AccountErrorCode, readonly status: number, message: string, readonly retryAfterS?: number) {
    super(message);
    this.name = 'AccountError';
  }
}
