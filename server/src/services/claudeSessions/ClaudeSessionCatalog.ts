/**
 * Reads the `claude` CLI's own transcript store so RunHQ can list, preview and
 * replay conversations it did not start.
 *
 * This is what makes a conversation portable between surfaces: a session begun
 * in a terminal tab on a laptop is just a file, and the chat tab on a phone can
 * summarise it, render its history, and resume it. Nothing here writes — the
 * CLI owns the files.
 *
 * Every read is bounded. Transcripts routinely reach tens of megabytes, so the
 * session list reads only a head and a tail slice of each file, and a full
 * replay reads at most a capped tail. Losing the beginning of an enormous
 * conversation is reported as `trimmed`, never silently.
 */

import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  parseTranscriptLines,
  refusedForSignIn,
  refusedForUsageLimit,
  summarizeTranscript,
  transcriptCwd,
  transcriptSettings,
  transcriptToEvents,
  type TranscriptSettings,
  type ClaudeSessionSummary,
  type TranscriptEvents,
  type TranscriptRecord,
} from './transcriptRecords.js';
import { canonicalizeCwd, isValidSessionId, projectsRoot, sessionIdFromFilename, slugOfNamedCwd } from './transcriptPaths.js';
import type { CoderConfinement } from '../coderSandbox.js';
import type { ClaudeUserContentBlock } from './sessionSettings.js';

/** Bytes read from the start of a transcript when summarising (title + first prompt live there). */
const DEFAULT_HEAD_BYTES = 64 * 1024;
/** Bytes read from the end of a transcript when summarising (latest prompt lives there). */
const DEFAULT_TAIL_BYTES = 64 * 1024;
/** Hard cap on the raw tail read for a full replay. */
const DEFAULT_MAX_REPLAY_READ_BYTES = 8 * 1024 * 1024;
/** Most sessions ever returned by one list call. */
const DEFAULT_MAX_SESSIONS = 60;

/** A conversation replayed from its transcript — see {@link ClaudeSessionCatalog.transcript}. */
export type ClaudeTranscriptReplay = TranscriptEvents & {
  readTo: number;
  settings: TranscriptSettings;
  /** What the conversation ends asking that was refused for want of a sign-in — see {@link refusedForSignIn}. */
  refusedForSignIn: Array<string | ClaudeUserContentBlock[]>;
  /** What the conversation ends asking that was refused for a usage limit — held, not sent, by the next process; see {@link refusedForUsageLimit}. */
  refusedForUsageLimit: Array<string | ClaudeUserContentBlock[]>;
};

export interface ClaudeSessionCatalogOptions {
  homeDir?: string;
  /**
   * The name the CLI knows a working directory by — what it files the
   * directory's transcripts under and stamps on their records. Default: the
   * resolved path, which is what a CLI running on the host reports. A CLI in a
   * sandbox reports the sandbox's name for it instead (see
   * `CoderConfinement.asSeen`), and a catalog over that CLI's HOME must
   * address its transcripts by that name.
   */
  cwdAsSeen?: (cwd: string) => string;
  headBytes?: number;
  tailBytes?: number;
  maxSessions?: number;
  maxReplayReadBytes?: number;
}

/** Read at most `bytes` from the start of a file. */
async function readHead(file: string, bytes: number): Promise<string> {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Read at most `bytes` from the end of a file. The first line of the slice is
 * usually a fragment; `parseTranscriptLines` drops it.
 */
async function readTail(file: string, bytes: number, size: number): Promise<{ text: string; truncated: boolean }> {
  if (size <= bytes) return { text: await fsp.readFile(file, 'utf8'), truncated: false };
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, size - bytes);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), truncated: true };
  } finally {
    await handle.close();
  }
}

export class ClaudeSessionCatalog {
  private readonly homeDir: string;
  private readonly cwdAsSeen: (cwd: string) => string;
  private readonly headBytes: number;
  private readonly tailBytes: number;
  private readonly maxSessions: number;
  private readonly maxReplayReadBytes: number;

  constructor(options: ClaudeSessionCatalogOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.cwdAsSeen = options.cwdAsSeen ?? canonicalizeCwd;
    this.headBytes = options.headBytes ?? DEFAULT_HEAD_BYTES;
    this.tailBytes = options.tailBytes ?? DEFAULT_TAIL_BYTES;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.maxReplayReadBytes = options.maxReplayReadBytes ?? DEFAULT_MAX_REPLAY_READ_BYTES;
  }

  /** Directory the CLI keeps `cwd`'s transcripts in. Exposed for diagnostics. */
  directoryFor(cwd: string): string {
    return path.join(projectsRoot(this.homeDir), slugOfNamedCwd(this.cwdAsSeen(cwd)));
  }

  /**
   * Conversations available for `cwd`, newest first.
   *
   * The directory name is a lossy slug of the cwd, so a transcript that names a
   * *different* working directory is discarded rather than offered as a resume
   * candidate — resuming it would drop the user into another project.
   */
  async list(cwd: string): Promise<ClaudeSessionSummary[]> {
    // The records' `cwd` is the CLI's name for the directory (the resolved
    // path, on the host), so the comparison below has to be against that name
    // too — whichever name the caller holds this directory by.
    const dir = this.directoryFor(cwd);
    cwd = this.cwdAsSeen(cwd);
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch {
      // No conversations here yet (or no permission) — an empty list, not an error.
      return [];
    }

    const candidates: Array<{ sessionId: string; file: string; size: number; mtimeMs: number }> = [];
    for (const entry of entries) {
      const sessionId = sessionIdFromFilename(entry);
      if (!sessionId) continue;
      const file = path.join(dir, entry);
      try {
        const stat = await fsp.stat(file);
        if (!stat.isFile() || stat.size === 0) continue;
        candidates.push({ sessionId, file, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        continue;
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const summaries: ClaudeSessionSummary[] = [];
    for (const candidate of candidates.slice(0, this.maxSessions)) {
      try {
        const headText = await readHead(candidate.file, this.headBytes);
        const headRecords = parseTranscriptLines(headText);
        const { text: tailText } = await readTail(candidate.file, this.tailBytes, candidate.size);
        const tailRecords = parseTranscriptLines(tailText);

        const declaredCwd = transcriptCwd([...headRecords, ...tailRecords]);
        if (declaredCwd && declaredCwd !== cwd) continue;

        summaries.push(
          summarizeTranscript({
            sessionId: candidate.sessionId,
            headRecords,
            tailRecords,
            sizeBytes: candidate.size,
            updatedAt: candidate.mtimeMs,
          }),
        );
      } catch {
        continue;
      }
    }
    return summaries;
  }

  /**
   * The conversation as a replayable event stream, in the same shape the live
   * `stream-json` process emits — so history and live output render through one
   * client reducer.
   *
   * Returns null when the session has no transcript yet, which is the normal
   * state for a session id that was minted but never written to.
   */
  async transcript(
    cwd: string,
    sessionId: string,
    options: { maxBytes?: number } = {},
  ): Promise<ClaudeTranscriptReplay | null> {
    if (!isValidSessionId(sessionId)) return null;
    // See list(): the declared-cwd check is against the CLI's own name for it.
    return this.read(this.fileFor(cwd, sessionId), { ...options, declaredCwd: this.cwdAsSeen(cwd) });
  }

  /**
   * The same replay for a transcript already located by session id — see
   * `ClaudeConversationStore.locate`, which finds a conversation wherever the
   * CLI filed it, the way `--resume <id>` does. A file named by the exact id is
   * that conversation whichever directory it sits under, so there is no
   * declared-cwd check here: that check exists to disambiguate the lossy
   * directory slug, and an id is not lossy.
   */
  async transcriptAt(file: string, options: { maxBytes?: number } = {}): Promise<ClaudeTranscriptReplay | null> {
    return this.read(file, options);
  }

  /**
   * Read `file` as a replay. With `declaredCwd`, a transcript whose records
   * name a different working directory is rejected (null) — the caller reached
   * it through a directory slug that another directory shares.
   */
  private async read(
    file: string,
    options: { maxBytes?: number; declaredCwd?: string },
  ): Promise<ClaudeTranscriptReplay | null> {
    let size: number;
    try {
      const stat = await fsp.stat(file);
      if (!stat.isFile()) return null;
      size = stat.size;
    } catch {
      return null;
    }

    let text: string;
    let truncatedRead: boolean;
    let headRecords: TranscriptRecord[];
    try {
      const tail = await readTail(file, this.maxReplayReadBytes, size);
      text = tail.text;
      truncatedRead = tail.truncated;
      // The ownership check must not depend on what happened to land in the
      // tail window: a transcript whose recent records are all bookkeeping
      // would otherwise pass unverified, and the directory slug is lossy enough
      // that a neighbouring project's conversation can sit in the same folder.
      headRecords = truncatedRead ? parseTranscriptLines(await readHead(file, this.headBytes)) : [];
    } catch {
      return null;
    }

    const records = parseTranscriptLines(text);
    if (options.declaredCwd) {
      const declaredCwd = transcriptCwd([...headRecords, ...records]);
      if (declaredCwd && declaredCwd !== options.declaredCwd) return null;
    }

    const result = transcriptToEvents(records, options);
    // `readTo` is the file size the read covered: a follower that tails from
    // there sees exactly what was appended after this history, no overlap.
    return {
      events: result.events,
      trimmed: result.trimmed || truncatedRead,
      inFlight: result.inFlight,
      readTo: size,
      // Read from the tail: the latest assistant model and permission-mode
      // record are what the conversation is running with now.
      settings: transcriptSettings(records),
      refusedForSignIn: refusedForSignIn(records),
      refusedForUsageLimit: refusedForUsageLimit(records),
    };
  }

  /** Absolute path of a session's transcript, whether or not it exists yet. */
  fileFor(cwd: string, sessionId: string): string {
    return path.join(this.directoryFor(cwd), `${sessionId}.jsonl`);
  }

  /**
   * The session in `cwd` the CLI knows by `name` (`--name`, `/rename`), or
   * null. A job's coder is launched as `--name task:<id>`, so this is how the
   * chat surface opens a job's own conversation when no terminal is running it.
   */
  async findByName(cwd: string, name: string): Promise<ClaudeSessionSummary | null> {
    const sessions = await this.list(cwd);
    return sessions.find((session) => session.name === name) ?? null;
  }
}

/**
 * The conversations of a CONFINED `claude`: the ones in its per-agent coder
 * HOME, addressed by the sandbox's name for each directory — where that CLI
 * files them, and what it will `--resume` from.
 */
export function confinedClaudeCatalog(
  confinement: Pick<CoderConfinement, 'homeDir' | 'asSeen'>,
  options: Omit<ClaudeSessionCatalogOptions, 'homeDir' | 'cwdAsSeen'> = {},
): ClaudeSessionCatalog {
  return new ClaudeSessionCatalog({ ...options, homeDir: confinement.homeDir, cwdAsSeen: (cwd) => confinement.asSeen(cwd) });
}
