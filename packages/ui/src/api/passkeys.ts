import {
  startRegistration, startAuthentication, WebAuthnAbortService,
  type RegistrationResponseJSON, type AuthenticationResponseJSON,
} from '@simplewebauthn/browser';
import { platform } from '../platform';
import { authedFetch } from '../lib/authedFetch';
import { NetworkBlockedError, parseIpNotAllowed } from '../lib/networkBlock';

function consoleUrl(): string {
  return platform().env.consoleUrl;
}

export interface PasskeySummary {
  id: string;
  nickname: string;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  transports: string[];
  lastUsedAt: string | null;
  createdAt: string;
  disabledAt: string | null;
}

export async function listPasskeys(): Promise<PasskeySummary[]> {
  const res = await authedFetch(`${consoleUrl()}/api/auth/passkeys`);
  if (!res.ok) throw new Error((await res.json()).error || 'Failed to list passkeys');
  return (await res.json()).passkeys;
}

export async function registerPasskey(): Promise<{ id: string; nickname: string; recoveryCodes: string[] | null }> {
  const optsRes = await authedFetch(`${consoleUrl()}/api/auth/passkeys/register/options`, {
    method: 'POST',
  });
  if (!optsRes.ok) throw new Error((await optsRes.json()).error || 'Could not start passkey registration');
  const { options, registrationToken } = await optsRes.json();

  // startRegistration will throw NotAllowedError if user cancels.
  const response: RegistrationResponseJSON = await startRegistration({ optionsJSON: options });

  const verifyRes = await authedFetch(`${consoleUrl()}/api/auth/passkeys/register/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ registrationToken, response }),
  });
  const body = await verifyRes.json();
  if (!verifyRes.ok) throw new Error(body.error || 'Could not complete passkey registration');
  return body;
}

export async function renamePasskey(id: string, nickname: string): Promise<void> {
  const res = await authedFetch(`${consoleUrl()}/api/auth/passkeys/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nickname }),
  });
  if (!res.ok) throw new Error((await res.json()).error || 'Rename failed');
}

export interface PasskeyReauthAssertion {
  reauthToken: string;
  response: AuthenticationResponseJSON;
}

export interface PasskeyDeleteReauth {
  password?: string;
  code?: string;
  recoveryCode?: string;
  passkeyAssertion?: PasskeyReauthAssertion;
}

export async function deletePasskey(id: string, reauth: PasskeyDeleteReauth): Promise<void> {
  const res = await authedFetch(`${consoleUrl()}/api/auth/passkeys/${id}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reauth),
  });
  if (!res.ok) throw new Error((await res.json()).error || 'Delete failed');
}

export type PasskeyReauthAction =
  | 'disable-mfa'
  | 'regenerate-codes'
  | 'delete-passkey'
  | 'change-password';

/**
 * Prompts the user to reauth with their passkey for a specific destructive
 * action. Returns the assertion which should be included as `passkeyAssertion`
 * in the corresponding request body. The returned token is bound to `action`
 * on the server — a token issued for one action is rejected by any other.
 *
 * Throws NotAllowedError if the user cancels the OS prompt.
 * Throws with error code if the server can't issue a challenge.
 */
export async function reauthWithPasskey(action: PasskeyReauthAction): Promise<PasskeyReauthAssertion> {
  const optsRes = await authedFetch(`${consoleUrl()}/api/auth/passkeys/reauth/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  if (!optsRes.ok) throw new Error((await optsRes.json()).error || 'Could not start passkey reauth');
  const { options, reauthToken } = await optsRes.json();

  const response: AuthenticationResponseJSON = await startAuthentication({ optionsJSON: options });
  return { reauthToken, response };
}

/**
 * Stops a passkey request still waiting (the person turned to a code instead). Its promise rejects with an
 * `AbortError`. Nothing happens when none is waiting.
 */
export function cancelPasskeyPrompt(): void {
  WebAuthnAbortService.cancelCeremony();
}

/** Used at /mfa-verify to authenticate with a passkey. */
export async function authenticateWithPasskey(mfaToken: string, fingerprint?: string | null): Promise<{ token: string; user: any }> {
  const optsRes = await fetch(`${consoleUrl()}/api/auth/passkeys/authenticate/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mfaToken }),
  });
  if (!optsRes.ok) throw new Error((await optsRes.json()).error || 'Could not start passkey auth');
  const { options, authenticationToken } = await optsRes.json();

  // Throws NotAllowedError if user cancels.
  const response: AuthenticationResponseJSON = await startAuthentication({ optionsJSON: options });

  const verifyRes = await fetch(`${consoleUrl()}/api/auth/passkeys/authenticate/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mfaToken, authenticationToken, response, returnToken: true, fingerprint }),
  });
  const body = await verifyRes.json();
  if (!verifyRes.ok) {
    const network = parseIpNotAllowed(body);
    if (network) throw new NetworkBlockedError(network);
    throw new Error(body.error || 'Passkey verification failed');
  }
  return body;
}
