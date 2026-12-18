/**
 * TurnRegistry — the live assistant turns a coder CLI may reach back into.
 *
 * A CLI engine (`ClaudeSessionEngine`, `CodexExecEngine`) runs a coder CLI as
 * a child process and gives it the assistant's tools through an MCP server — the stdio shim in
 * `stdioBridge.ts`, which the CLI spawns and which forwards every tool call
 * over loopback HTTP to `/api/internal/assistant-turns/:turnId/tools/*`.
 * Those routes sit under the `/api/internal/` prefix, so they carry NO user
 * session. The security model is this registry:
 *
 *  - The token IS the caller. `open` mints 32 random bytes per turn and the
 *    engine hands them to the shim through its environment only; nothing else
 *    ever learns them. A request that presents the token is, by construction,
 *    the CLI the engine spawned for that turn — so the route runs the turn's
 *    own `call`, which already carries the user, their permissions, the action
 *    log and the call cap.
 *  - A process that outlives its turns keeps ONE credential — a lane. A chat
 *    that runs as a resumable `claude` session spawns the shim once, so its
 *    environment cannot carry a per-turn token; the engine mints the lane's
 *    handle and token when it spawns the process and re-`open`s each new turn
 *    under them. The entry then names whichever turn is CURRENT on that
 *    process, and between turns (the engine `close`s the lane at each turn's
 *    end) the credential resolves to nothing at all — an idle CLI that calls
 *    back late gets the same 401 a stale token does.
 *  - Loopback only. The routes refuse any remote address that is not the
 *    machine itself (checked in the route, not here): a leaked token is
 *    useless from anywhere but inside the workspace.
 *  - Dies with the turn. The engine `close`s the entry as soon as the CLI
 *    exits, and a ttl bounds the damage if it never does (a crashed engine, a
 *    hung child). `get` never distinguishes "unknown", "wrong token" and
 *    "expired" — the shim sees one 401 and there is nothing to enumerate.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { EngineTurn } from '../engines/AssistantEngine.js';

/** The request header the shim presents the turn token in. */
export const ASSISTANT_TURN_HEADER = 'x-runhq-assistant-turn';

/** The MCP server name a coder CLI sees the assistant's tools under (`mcp__runhq__<tool>`). */
export const ASSISTANT_MCP_SERVER = 'runhq';

/**
 * Upper bound on one coder run. Generous on purpose: a long design turn can
 * legitimately take a while, and the engine closes the entry itself the moment
 * the CLI exits — the ttl only catches an engine that never got to.
 */
const DEFAULT_TTL_MS = 30 * 60 * 1000;

export interface LiveTurn {
  /** What the shim's URL names: the turn id, or a lane's handle. */
  handle: string;
  token: string;
  turn: EngineTurn;
  expiresAt: number;
}

/**
 * A credential fixed for the life of a CLI process rather than a turn — see
 * the header. Both halves sit in the shim's environment (`RUNHQ_ASSISTANT_TURN`
 * = the handle, `RUNHQ_ASSISTANT_TOKEN` = the token) from spawn to exit.
 */
export interface TurnLane {
  handle: string;
  token: string;
}

/** What `open` hands back: the credential the shim must present for this turn. */
export interface OpenedTurn {
  handle: string;
  token: string;
}

export interface TurnRegistryOptions {
  ttlMs?: number;
  now?: () => number;
  randomToken?: () => string;
}

export class TurnRegistry {
  private readonly live = new Map<string, LiveTurn>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly randomToken: () => string;

  constructor(opts: TurnRegistryOptions = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.now = opts.now ?? Date.now;
    this.randomToken = opts.randomToken ?? (() => randomBytes(32).toString('hex'));
  }

  /**
   * Registers the turn. Without a lane the entry is keyed by the turn id and
   * a fresh token is minted; re-opening a turn id replaces the previous
   * entry, so the old token stops working — what a retried engine run wants.
   * With a lane the entry is keyed by the lane's handle under the lane's own
   * token, replacing whatever turn the lane pointed at before: one process,
   * one credential, always the current turn.
   */
  open(turn: EngineTurn, lane?: TurnLane): OpenedTurn {
    const handle = lane?.handle ?? turn.turnId;
    const token = lane?.token ?? this.randomToken();
    this.live.set(handle, { handle, token, turn, expiresAt: this.now() + this.ttlMs });
    return { handle, token };
  }

  /**
   * A credential for a process that will run many turns: the handle is the
   * caller's (a session id it already owns), the token is minted here so
   * every token in the system comes from one source.
   */
  mintLane(handle: string): TurnLane {
    return { handle, token: this.randomToken() };
  }

  /**
   * The turn behind a (handle, token) pair, or null when the handle is unknown,
   * the token does not match, or the entry expired. One answer for all three
   * on purpose — see the header.
   */
  get(handle: string, token: string): EngineTurn | null {
    const entry = this.live.get(handle);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.live.delete(handle);
      return null;
    }
    if (!tokensMatch(entry.token, token)) return null;
    return entry.turn;
  }

  /** Forgets the entry under `handle` — a turn id, or a lane's handle at the end of its current turn. */
  close(handle: string): void {
    this.live.delete(handle);
  }
}

/**
 * Constant-time comparison. `timingSafeEqual` throws on unequal lengths, and
 * a length check on its own is safe to short-circuit: the expected length is
 * public (it is the header's format, not its content).
 */
function tokensMatch(expected: string, presented: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(presented, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
