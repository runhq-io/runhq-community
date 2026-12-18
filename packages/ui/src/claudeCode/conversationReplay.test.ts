import { describe, expect, it, vi } from 'vitest';
import {
  attachClaudeReplay,
  type ClaudeArchiveCursor,
  type ClaudeEarlierHistory,
  type ClaudeReplayArchiveResult,
  type ClaudeReplayConnectResult,
  type ClaudeReplayOutlineResult,
  type ClaudeReplaySource,
  type ConversationOutlineEntry,
} from './conversationReplay';
import { initialClaudeState, reduceClaudeEvent, type ClaudeRenderState, type ClaudeStreamEvent } from './reducer';

/** A conversation where a tool call and its result can land on different pages. */
function conversation(turns: number): ClaudeStreamEvent[] {
  const log: ClaudeStreamEvent[] = [];
  const push = (event: ClaudeStreamEvent) => log.push({ ...event, runhqSeq: log.length });
  push({ type: 'runhq:session', claudeSessionId: 'sess', cwd: '/w', resumed: true, kind: 'mirror' });
  for (let t = 0; t < turns; t++) {
    push({ type: 'user', message: { role: 'user', content: `prompt ${t}` } });
    push({ type: 'assistant', message: { id: `a${t}`, content: [{ type: 'text', text: `on it ${t}` }] } });
    push({ type: 'assistant', message: { id: `a${t}`, content: [{ type: 'tool_use', id: `tu${t}`, name: 'Bash', input: { command: `ls ${t}` } }] } });
    push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${t}`, content: `out ${t}` }] } });
    push({ type: 'assistant', message: { id: `b${t}`, content: [{ type: 'text', text: `done ${t}` }] } });
    push({ type: 'result', subtype: 'success' });
  }
  push({ type: 'runhq:history', trimmed: false });
  return log;
}

const CONNECT_INFO = { claudeSessionId: 'sess', cwd: '/w', resumed: true, kind: 'mirror' as const, coder: 'claude' as const };

/**
 * A server holding `log`, paging it in `pageSize` events — deliberately cut
 * anywhere, mid-message included, so the fold is shown not to depend on
 * where the server cut.
 */
function server(log: ClaudeStreamEvent[], pageSize: number) {
  let listener: ((data: { instanceId: string; event: ClaudeStreamEvent }) => void) | null = null;
  const page = (end: number) => {
    const start = Math.max(0, end - pageSize);
    return { events: log.slice(start, end), earlier: start > 0 ? (log[start].runhqSeq as number) : null };
  };
  const history = vi.fn(async (_id: string, before: number) => ({ success: true, ...page(log.findIndex((e) => e.runhqSeq === before)) }));
  const source: ClaudeReplaySource = {
    onEvent: (cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    },
    connect: vi.fn(async (_id: string, options?: { paged?: boolean }): Promise<ClaudeReplayConnectResult> => ({
      success: true,
      ...CONNECT_INFO,
      ...(options?.paged ? page(log.length) : { events: log, earlier: null }),
    })),
    history,
  };
  return {
    source,
    history,
    emit: (event: ClaudeStreamEvent) => listener?.({ instanceId: 'i1', event }),
  };
}

function attach(source: ClaudeReplaySource, paged: boolean) {
  const states: Array<{ state: ClaudeRenderState; cause: string }> = [];
  const earlier: ClaudeEarlierHistory[] = [];
  const errors: string[] = [];
  const attachment = attachClaudeReplay(source, 'i1', {
    onState: (state, cause) => states.push({ state, cause }),
    onError: (message) => errors.push(message),
    onEarlier: (h) => earlier.push(h),
  }, { paged });
  return { attachment, states, earlier, errors, latest: () => states.at(-1)!.state };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('attachClaudeReplay', () => {
  it('draws the newest page first, then folds earlier pages in until it is the full conversation', async () => {
    const log = conversation(10);
    const full = attach(server(log, 1_000).source, false);
    await flush();

    const s = server(log, 7);
    const paged = attach(s.source, true);
    await flush();

    // The first thing drawn is the tail: the conversation's end, not its start.
    const first = paged.states[0];
    expect(first.cause).toBe('replay');
    const firstTexts = first.state.turns.flatMap((t) => t.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])));
    expect(firstTexts).toContain('done 9');
    expect(firstTexts).not.toContain('prompt 0');

    // Every page after it arrives as `earlier`, and the end state is exactly
    // what one full read draws — pages were cut mid-message and between a
    // tool call and its result.
    expect(paged.states.slice(1).every((x) => x.cause === 'earlier')).toBe(true);
    expect(s.history.mock.calls.length).toBeGreaterThan(5);
    expect(paged.latest()).toEqual(full.latest());
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });
  });

  it('keeps what streamed live after the connect below the history folded in later', async () => {
    const log = conversation(6);
    const s = server(log, 5);
    let releaseHistory!: () => void;
    const gate = new Promise<void>((resolve) => (releaseHistory = resolve));
    const realHistory = s.source.history!;
    s.source.history = async (id, before) => {
      await gate;
      return realHistory(id, before);
    };
    const paged = attach(s.source, true);
    await flush();

    // A new turn streams in while the history is still on its way.
    const next = { type: 'user', runhqSeq: log.length, message: { role: 'user', content: 'and one more' } };
    s.emit(next);
    expect(paged.states.at(-1)!.cause).toBe('live');
    releaseHistory();
    await flush();
    await flush();

    const expected = [...log, next].reduce(reduceClaudeEvent, initialClaudeState);
    const turns = paged.latest().turns;
    expect(turns).toEqual(expected.turns);
    expect(turns.at(-1)!.blocks).toEqual([{ kind: 'text', text: 'and one more' }]);
  });

  it('lets a live settings change outrank the connect it followed, after history is folded in', async () => {
    const log = conversation(4);
    const s = server(log, 5);
    const connect = s.source.connect;
    s.source.connect = async (id, options) => ({ ...(await connect(id, options)), settings: { ...initialClaudeState.settings, model: 'old' } });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const history = s.source.history!;
    s.source.history = async (id, before) => {
      await held;
      return history(id, before);
    };
    const paged = attach(s.source, true);
    await flush();
    s.emit({ type: 'runhq:settings', runhqSeq: log.length, model: 'new', permissionMode: 'default' });
    release();
    await flush();
    await flush();
    expect(paged.latest().settings.model).toBe('new');
  });

  it('reports a failed earlier read, keeps what is drawn, and resumes from where it stopped on retry', async () => {
    const log = conversation(6);
    const s = server(log, 6);
    const history = s.source.history!;
    let fail = true;
    s.source.history = async (id, before) => (fail ? { success: false, error: 'Not connected' } : history(id, before));
    const paged = attach(s.source, true);
    await flush();
    expect(paged.earlier.at(-1)).toEqual({ pending: true, error: 'Not connected', older: false });
    const drawn = paged.latest();
    expect(drawn.turns.length).toBeGreaterThan(0);

    fail = false;
    paged.attachment.retryEarlier();
    await flush();
    await flush();
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });
    expect(paged.latest().turns).toEqual(log.reduce(reduceClaudeEvent, initialClaudeState).turns);
  });

  it('reads the replay whole when not paged, and from a server that does not page', async () => {
    const log = conversation(3);
    const s = server(log, 4);
    const whole = attach(s.source, false);
    await flush();
    expect(s.source.connect).toHaveBeenCalledWith('i1', undefined);
    expect(s.history).not.toHaveBeenCalled();
    expect(whole.earlier).toEqual([{ pending: false, error: null, older: false }]);

    // An older server ignores `paged` and answers with everything, no `earlier`.
    const old = server(log, 4);
    old.source.connect = async () => ({ success: true, ...CONNECT_INFO, events: log });
    const paged = attach(old.source, true);
    await flush();
    expect(old.history).not.toHaveBeenCalled();
    expect(paged.latest()).toEqual(whole.latest());
  });

  it('stops reading history once detached', async () => {
    const log = conversation(10);
    const s = server(log, 5);
    const paged = attach(s.source, true);
    paged.attachment.detach();
    await flush();
    expect(paged.states).toEqual([]);
    expect(s.history).not.toHaveBeenCalled();
  });

  it('reports a failed connect as an error and draws nothing', async () => {
    const s = server(conversation(2), 5);
    s.source.connect = async () => ({ success: false, error: 'Not connected' });
    const paged = attach(s.source, true);
    await flush();
    expect(paged.errors).toEqual(['Not connected']);
    expect(paged.states).toEqual([]);
  });
});

describe('attachClaudeReplay — once the history is complete', () => {
  it('keeps applying live events, and holds no event copies for a rebuild nobody will need', async () => {
    const log = conversation(4);
    const s = server(log, 5);
    const paged = attach(s.source, true);
    await flush();
    await flush();
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });

    const next = { type: 'assistant', runhqSeq: log.length, message: { id: 'late', content: [{ type: 'text', text: 'after it all' }] } };
    s.emit(next);
    expect(paged.latest().turns).toEqual([...log, next].reduce(reduceClaudeEvent, initialClaudeState).turns);
    // There is nothing left to read: a retry asks for nothing.
    const calls = s.history.mock.calls.length;
    paged.attachment.retryEarlier();
    await flush();
    expect(s.history.mock.calls.length).toBe(calls);
  });
});

/**
 * A conversation of `turns` exchanges as its transcript files it — every
 * message with the uuid the CLI gives it — and the session that holds only
 * its newest `held` events, seeded after its identity and closed by the
 * history marker that says it was trimmed.
 */
function trimmedConversation(turns: number, held: number) {
  const filed: ClaudeStreamEvent[] = [];
  for (let t = 0; t < turns; t++) {
    filed.push({ type: 'user', uuid: `u${t}`, message: { role: 'user', content: `prompt ${t}` } });
    filed.push({ type: 'assistant', uuid: `a${t}-1`, message: { id: `a${t}`, content: [{ type: 'text', text: `on it ${t}` }] } });
    filed.push({ type: 'assistant', uuid: `a${t}-2`, message: { id: `a${t}`, content: [{ type: 'tool_use', id: `tu${t}`, name: 'Bash', input: { command: `ls ${t}` } }] } });
    filed.push({ type: 'user', uuid: `r${t}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${t}`, content: `out ${t}` }] } });
    filed.push({ type: 'assistant', uuid: `b${t}`, message: { id: `b${t}`, content: [{ type: 'text', text: `done ${t}` }] } });
  }
  const seed = filed.slice(-held);
  const log: ClaudeStreamEvent[] = [];
  const push = (event: ClaudeStreamEvent) => log.push({ ...event, runhqSeq: log.length });
  push({ type: 'runhq:session', claudeSessionId: 'sess', cwd: '/w', resumed: true, kind: 'process' });
  seed.forEach(push);
  push({ type: 'runhq:history', trimmed: true });
  return { filed, log, archived: filed.slice(0, filed.length - held) };
}

/**
 * The transcript behind a trimmed session: read back from a message by its
 * uuid, then from where the last page started, `pageSize` events a page —
 * cut anywhere, so the fold is shown not to depend on where.
 */
function withArchive(s: ReturnType<typeof server>, filed: ClaudeStreamEvent[], pageSize: number) {
  const archive = vi.fn(async (_id: string, cursor: ClaudeArchiveCursor): Promise<ClaudeReplayArchiveResult> => {
    const end = 'anchor' in cursor
      ? filed.findIndex((e) => e.uuid === cursor.anchor)
      : 'through' in cursor
        ? filed.findIndex((e) => e.uuid === cursor.through) + 1 || -1
        : cursor.before;
    if (end < 0) return { success: false, unavailable: true, error: 'The earlier conversation is not on file' };
    const start = Math.max(0, end - pageSize);
    return { success: true, events: filed.slice(start, end), earlier: start > 0 ? start : null };
  });
  s.source.archive = archive;
  return archive;
}

const textsOf = (state: ClaudeRenderState) => state.turns.flatMap((t) => t.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])));

describe('attachClaudeReplay — a trimmed conversation, read further back from its transcript', () => {
  it('offers what is on file, reads it a page per request from the oldest held message, and is untrimmed at the start', async () => {
    const { filed, log } = trimmedConversation(6, 7);
    const s = server(log, 4);
    const archive = withArchive(s, filed, 8);
    const paged = attach(s.source, true);
    await flush();
    await flush();

    // The replay is in; it was trimmed, and the rest can be read — on request only.
    expect(paged.latest().trimmed).toBe(true);
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: true });
    expect(archive).not.toHaveBeenCalled();

    paged.attachment.loadOlder();
    expect(paged.earlier.at(-1)).toEqual({ pending: true, error: null, older: true });
    await flush();
    // Anchored on the oldest message the session held: the seed's first.
    expect(archive.mock.calls[0][1]).toEqual({ anchor: log[1].uuid });
    expect(paged.states.at(-1)!.cause).toBe('earlier');
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: true });

    while (paged.earlier.at(-1)!.older) {
      paged.attachment.loadOlder();
      await flush();
    }
    expect(archive.mock.calls.slice(1).every(([, cursor]) => 'before' in cursor)).toBe(true);

    // The whole conversation, as if it had never been trimmed.
    const whole = [log[0], ...filed, ...log.slice(1)].reduce(reduceClaudeEvent, initialClaudeState);
    expect(paged.latest().turns).toEqual(whole.turns);
    expect(textsOf(paged.latest())).toContain('prompt 0');
    expect(paged.latest().trimmed).toBe(false);
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });
  });

  it('keeps what streamed live while the transcript was being read below it', async () => {
    const { filed, log } = trimmedConversation(3, 4);
    const s = server(log, 100);
    withArchive(s, filed, 100);
    const paged = attach(s.source, true);
    await flush();

    const next = { type: 'assistant', runhqSeq: log.length, message: { id: 'live', content: [{ type: 'text', text: 'still going' }] } };
    // A preview of a reply, then the reply: only the reply is needed to rebuild.
    s.emit({ type: 'stream_event', runhqSeq: log.length + 1, event: { type: 'content_block_delta' } });
    s.emit({ ...next, runhqSeq: log.length + 2 });
    paged.attachment.loadOlder();
    await flush();

    const expected = [log[0], ...filed, ...log.slice(1), { ...next, runhqSeq: log.length + 2 }].reduce(reduceClaudeEvent, initialClaudeState);
    expect(paged.latest().turns).toEqual(expected.turns);
    expect(textsOf(paged.latest()).at(-1)).toBe('still going');
  });

  it('says the conversation was trimmed when there is no transcript to read it from', async () => {
    const { log } = trimmedConversation(3, 4);
    const s = server(log, 100);
    const archive = withArchive(s, [], 100);
    const paged = attach(s.source, true);
    await flush();
    paged.attachment.loadOlder();
    await flush();
    expect(archive).toHaveBeenCalledTimes(1);
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });
    expect(paged.latest().trimmed).toBe(true);

    // And an older client offers nothing to read.
    const old = server(log, 100);
    const oldPaged = attach(old.source, true);
    await flush();
    expect(oldPaged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });
  });

  it('reports a failed read, and reads the same page again on retry', async () => {
    const { filed, log } = trimmedConversation(3, 4);
    const s = server(log, 100);
    const archive = withArchive(s, filed, 100);
    const real = archive.getMockImplementation()!;
    archive.mockImplementationOnce(async () => ({ success: false, error: 'Not connected' }));
    const paged = attach(s.source, true);
    await flush();
    paged.attachment.loadOlder();
    await flush();
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: 'Not connected', older: true });
    expect(paged.latest().trimmed).toBe(true);

    archive.mockImplementation(real);
    paged.attachment.retryEarlier();
    await flush();
    expect(archive.mock.calls[1][1]).toEqual(archive.mock.calls[0][1]);
    expect(textsOf(paged.latest())).toContain('prompt 0');
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });
  });

  /**
   * A live run whose ring dropped its oldest events while subagents were
   * working: what it holds opens on their turns (`parent_tool_use_id` set),
   * which the CLI files in each subagent's own transcript — the main one,
   * which the archive reads, has never heard of their uuids. `mainHeld` of
   * the main thread's newest messages follow; `throughUuid` is what the ring's
   * trim marker says it dropped last of the main thread.
   */
  function trimmedDuringSubagents(mainHeld: number, throughUuid?: string) {
    const { filed } = trimmedConversation(4, 0);
    const log: ClaudeStreamEvent[] = [];
    const push = (event: ClaudeStreamEvent) => log.push({ ...event, runhqSeq: log.length });
    push({ type: 'runhq:trimmed', ...(throughUuid ? { filedThrough: throughUuid } : {}) });
    for (let i = 0; i < 3; i++) {
      push({ type: 'assistant', uuid: `sub-a${i}`, parent_tool_use_id: 'tu-agent', message: { id: `s${i}`, content: [{ type: 'text', text: `sub ${i}` }] } });
      push({ type: 'user', uuid: `sub-r${i}`, parent_tool_use_id: 'tu-agent', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `stu${i}`, content: 'x' }] } });
    }
    filed.slice(filed.length - mainHeld).forEach(push);
    return { filed, log, archived: filed.slice(0, filed.length - mainHeld) };
  }

  it("anchors on the main thread's oldest held message, not a subagent's the transcript does not hold", async () => {
    const { filed, log, archived } = trimmedDuringSubagents(5);
    const s = server(log, 100);
    const archive = withArchive(s, filed, 100);
    const paged = attach(s.source, true);
    await flush();
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: true });

    paged.attachment.loadOlder();
    await flush();
    expect(archive.mock.calls[0][1]).toEqual({ anchor: filed[archived.length].uuid });
    expect(textsOf(paged.latest())).toContain('prompt 0');
    expect(paged.latest().trimmed).toBe(false);
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });
  });

  it('reads through the last main-thread message the ring dropped when it holds only subagent turns', async () => {
    const { filed, log } = trimmedDuringSubagents(0, 'b3');
    const s = server(log, 100);
    const archive = withArchive(s, filed, 100);
    const paged = attach(s.source, true);
    await flush();
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: true });

    paged.attachment.loadOlder();
    await flush();
    expect(archive.mock.calls[0][1]).toEqual({ through: 'b3' });
    expect(textsOf(paged.latest())).toEqual(expect.arrayContaining(['prompt 0', 'done 3']));
    expect(paged.latest().trimmed).toBe(false);
  });

  it('says it was trimmed when the ring holds only subagent turns and names nothing it dropped (an older server)', async () => {
    const { filed, log } = trimmedDuringSubagents(0);
    const s = server(log, 100);
    const archive = withArchive(s, filed, 100);
    const paged = attach(s.source, true);
    await flush();
    paged.attachment.loadOlder();
    await flush();
    expect(archive).not.toHaveBeenCalled();
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });
    expect(paged.latest().trimmed).toBe(true);
  });

  it('offers nothing further back for a conversation that was not trimmed', async () => {
    const log = conversation(3);
    const s = server(log, 100);
    const archive = withArchive(s, [], 100);
    const paged = attach(s.source, true);
    await flush();
    paged.attachment.loadOlder();
    await flush();
    expect(archive).not.toHaveBeenCalled();
    expect(paged.earlier.at(-1)).toEqual({ pending: false, error: null, older: false });
  });
});

describe('attachClaudeReplay — the outline of what is not read in yet', () => {
  /** The transcript's outline: each person's message in `filed` before `cursor`, at its index (the offset a page read back starts at). */
  function withOutline(s: ReturnType<typeof server>, filed: ClaudeStreamEvent[]) {
    const outline = vi.fn(async (_id: string, cursor: ClaudeArchiveCursor): Promise<ClaudeReplayOutlineResult> => {
      const end = 'anchor' in cursor ? filed.findIndex((e) => e.uuid === cursor.anchor) : 'before' in cursor ? cursor.before : -1;
      if (end < 0) return { success: false, unavailable: true };
      const entries: ConversationOutlineEntry[] = filed.slice(0, end).flatMap((e, offset) =>
        e.type === 'user' && typeof (e.message as { content?: unknown }).content === 'string'
          ? [{ offset, uuid: e.uuid as string, prompt: (e.message as { content: string }).content, images: 0, reply: '' }]
          : []);
      return { success: true, entries };
    });
    s.source.outline = outline;
    return outline;
  }

  function attachListing(source: ClaudeReplaySource) {
    const outlines: ConversationOutlineEntry[][] = [];
    const base = { states: [] as ClaudeRenderState[] };
    const attachment = attachClaudeReplay(source, 'i1', {
      onState: (state) => base.states.push(state),
      onError: () => {},
      onOutline: (entries) => outlines.push(entries),
    }, { paged: true });
    return { attachment, outlines, latest: () => base.states.at(-1)! };
  }

  it('lists the messages before the replay, and drops each from the list as the page holding it is read in', async () => {
    const { filed, log } = trimmedConversation(6, 7);
    const s = server(log, 100);
    const archive = withArchive(s, filed, 8);
    const outline = withOutline(s, filed);
    const { attachment, outlines, latest } = attachListing(s.source);
    await flush();
    await flush();

    // Asked once the replay is in, from where the first read back would end.
    expect(outline).toHaveBeenCalledTimes(1);
    expect(outline.mock.calls[0][1]).toEqual({ anchor: log[1].uuid });
    expect(outlines.at(-1)!.map((e) => e.prompt)).toEqual(['prompt 0', 'prompt 1', 'prompt 2', 'prompt 3', 'prompt 4']);
    expect(archive).not.toHaveBeenCalled();

    // Going to the oldest: read down to it, page by page.
    const first = outlines.at(-1)![0];
    await expect(attachment.loadThrough(first.offset)).resolves.toBe(true);
    expect(textsOf(latest())).toContain('prompt 0');
    expect(outlines.at(-1)).toEqual([]);
    // Each report was what was still not drawn — never a message twice.
    for (const listed of outlines) {
      const drawn = new Set(textsOf(latest()).filter((t) => t.startsWith('prompt')));
      expect(listed.every((e) => drawn.has(e.prompt))).toBe(true);
    }
    expect(archive.mock.calls.length).toBeGreaterThan(1);
  });

  it('reads only what it must for a message near what is drawn, and nothing for one drawn already', async () => {
    const { filed, log } = trimmedConversation(6, 7);
    const s = server(log, 100);
    const archive = withArchive(s, filed, 8);
    withOutline(s, filed);
    const { attachment, outlines } = attachListing(s.source);
    await flush();
    await flush();
    const newest = outlines.at(-1)!.at(-1)!;
    await expect(attachment.loadThrough(newest.offset)).resolves.toBe(true);
    expect(archive).toHaveBeenCalledTimes(1);
    expect(outlines.at(-1)!.some((e) => e.offset === newest.offset)).toBe(false);
    await expect(attachment.loadThrough(newest.offset)).resolves.toBe(true);
    expect(archive).toHaveBeenCalledTimes(1);
  });

  it('is not asked for by a surface that lists nothing, nor for a conversation that was not trimmed', async () => {
    const trimmed = trimmedConversation(6, 7);
    const s = server(trimmed.log, 100);
    withArchive(s, trimmed.filed, 8);
    const outline = withOutline(s, trimmed.filed);
    attach(s.source, true);
    await flush();
    await flush();
    expect(outline).not.toHaveBeenCalled();

    const whole = server(conversation(3), 100);
    withArchive(whole, [], 8);
    const wholeOutline = withOutline(whole, []);
    attachListing(whole.source);
    await flush();
    await flush();
    expect(wholeOutline).not.toHaveBeenCalled();
  });
});
