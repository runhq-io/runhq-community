/**
 * Shared node-identity helpers used by both client and server.
 *
 * Every workflow node's id is `${type}_${shortId}` where `shortId` is a 6-char
 * uppercase alphanumeric tag (e.g. `agent_4BE2KL`). Edge ids follow the same
 * pattern (`edge_${shortId}`). The short id is surfaced in node tile headers
 * and inspector path labels so authors can tell apart multiple nodes of the
 * same type — particularly in a router's outgoing-paths list, where every
 * Agent target would otherwise read just "Agent".
 *
 * Lives in @runhq/server-protocol (cross-consumed by client and server) so
 * there is exactly one source of truth.
 */

// Crockford-style alphabet without I, L, O, U so visually-confusable
// characters (1/I/L, 0/O, V/U) don't appear in displayed ids.
const SHORT_ID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SHORT_ID_LEN = 6;

/** Generate a fresh 6-char uppercase alphanumeric short id. */
export function generateNodeShortId(): string {
  const buf = new Uint32Array(SHORT_ID_LEN);
  crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < SHORT_ID_LEN; i++) {
    out += SHORT_ID_ALPHABET[buf[i] % SHORT_ID_ALPHABET.length];
  }
  return out;
}

/** Build a full node id (`${type}_${shortId}`) for a new node of `type`. */
export function makeNodeId(type: string): string {
  return `${type}_${generateNodeShortId()}`;
}

/** Build a fresh edge id (`edge_${shortId}`). */
export function makeEdgeId(): string {
  return `edge_${generateNodeShortId()}`;
}

/**
 * Extract the display suffix from a node's full id. Legacy ids generated
 * before the uppercase-6-char scheme (e.g. `agent_a3f9k2p1`) are uppercased
 * here for visual consistency — the underlying id on the wire is unchanged.
 * Ids without an underscore (test fixtures like `'n'`) return uppercased as-is.
 */
export function shortIdFromNodeId(id: string): string {
  const i = id.indexOf('_');
  const suffix = i === -1 ? id : id.slice(i + 1);
  return suffix.toUpperCase();
}
