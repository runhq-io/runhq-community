/**
 * WebSocket messages an edition handles itself (its own features' live
 * channels: the cloud's browser screens). The shared server hands it every
 * message whose type it names, from an authenticated client only, and tells it
 * when a client's socket closes so it can let go of what it held for it.
 *
 * Each type it handles is classified by the edition itself, the way the shared
 * handlers' types are in `WS_PRIVACY` (http/privacyRegistry.ts): a type is
 * handled only if it is classified, and the frame guard reads its class from
 * here.
 */
import type { PrivacyClass } from '../http/privacyRegistry.js';


/** The authenticated client a message came from. */
export interface WsEditionClient {
  readonly id: string;
  readonly userId: string;
  /** Send to this client, if its socket is still open. */
  send(message: unknown): void;
  /** Answer this client with an error frame. */
  sendError(message: string, code: string): void;
}

export interface WsEditionMessages {
  /** The message types it handles, each with its privacy class; every other type reaches the shared handlers. */
  readonly privacy: Readonly<Record<string, PrivacyClass>>;
  handle(client: WsEditionClient, message: { type: string } & Record<string, unknown>): Promise<void>;
  /** A client's socket closed. */
  disconnected(client: { id: string; userId: string | null }): Promise<void>;
}

/** The edition's class for `type`, or undefined when it does not handle it. */
export function editionPrivacyOf(messages: WsEditionMessages | undefined, type: string): PrivacyClass | undefined {
  return messages && Object.hasOwn(messages.privacy, type) ? messages.privacy[type] : undefined;
}
