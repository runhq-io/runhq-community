import { platform } from '../platform';

/**
 * The OAuth client id this app is registered as (see `Env.oauthClientId`).
 * Used for the initial grant AND every refresh rotation — the refresh token is
 * bound to the issuing client, so both must present the same id.
 */
export function getOAuthClientId(): string {
  const id = platform().env.oauthClientId;
  if (!id) {
    throw new Error(
      '[oauth] Missing OAuth client id. Web: the id is a constant in ' +
        'client/src/lib/webOAuthClientId.ts, so an empty value here means the platform ' +
        'adapter was built wrong. Mobile: register the mobile OAuth client with the RunHQ API and set ' +
        'expo.extra.oauthClientId in app.json.',
    );
  }
  return id;
}

export function getWebOAuthRedirectUri(): string {
  return `${window.location.origin}/oauth/callback`;
}
