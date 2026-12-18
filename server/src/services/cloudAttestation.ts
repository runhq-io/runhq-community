/**
 * Workspace attestation on calls to the BE.
 *
 * When this process calls the BE with a USER's token (the cloud Claude proxy,
 * the assistant's cloud reads, the cloud browser pool), the BE must tell that
 * call apart from the same token replayed from somewhere else: an IP-restricted
 * workspace's session token is only usable against the BE from the workspace
 * machine itself (the threat: a stolen workspace session token used against
 * the BE). The BE's door middleware treats a request carrying this
 * workspace's valid `X-Server-Token` as attested
 * (`NetworkPolicyService.attestCurrentRequestFromWorkspace`).
 *
 * The SERVER_TOKEN is this machine's own secret, so it is attached ONLY to
 * requests whose origin is exactly the configured CLOUD_API_URL — never to an
 * `API_URL` override, a tenant URL or a third party.
 */

let attestation: { origin: string; serverToken: string } | null = null;

/** Configure once at boot. Without both values nothing is ever attached. */
export function configureCloudAttestation(opts: { cloudApiUrl: string | null; serverToken: string | null }): void {
  const origin = originOf(opts.cloudApiUrl);
  attestation = origin && opts.serverToken ? { origin, serverToken: opts.serverToken } : null;
}

/**
 * The attestation headers for a request to `url`: `X-Server-Token` when `url`
 * is the BE, nothing otherwise.
 */
export function cloudAttestationHeaders(url: string | URL): Record<string, string> {
  if (!attestation) return {};
  return originOf(String(url)) === attestation.origin ? { 'X-Server-Token': attestation.serverToken } : {};
}

function originOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}
