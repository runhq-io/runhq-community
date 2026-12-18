/**
 * useCoderTerminalChat — the actions that move a job's agent conversation
 * between its coder terminal and the Formatted view, shared by every host of
 * a job's coder pane (the web's ModalityServer, the native job screen).
 *
 * There is no chat tab. The job's coder terminal — the pane its agent works
 * in, named by the job's workflow — may be attached to ONE chat session: a
 * live process the pane owns, or a read-only mirror of the conversation the
 * terminal's own coder is having. The attachment is server state — a
 * `claude-code` instance bound to the terminal by `state.terminalId` — so the
 * host derives it from its instance list ({@link claudeAttachmentsByTerminal})
 * and every device viewing the job sees the same one.
 *
 * Every action here is a SWITCH of one terminal's attachment: open (watch the
 * terminal's coder, or start/resume one here), take over (mirror → process),
 * hand back (process → the terminal's shell), or replace the conversation.
 * Switches on one pane can overlap (an automatic open and a press, a slow
 * refusal behind a fast success), so a ledger decides two things a bare flag
 * gets wrong: `pending` holds until the LAST one ends, and only the most
 * recently started switch's outcome is shown.
 *
 * The host owns the instance list: it folds in what a switch created
 * (`adoptInstance`, before the server's event lands) and drops what it
 * retired (`dropInstance`).
 */
import { useCallback, useRef, useState } from 'react';
import { serverBridge } from '../api/bridge';
import { SwitchLedger } from '../utils/instanceList';
import type { ClaudeEffortLevel } from './sessionSettings';
import { autoOpenDecision, defaultConversationFor, type ChatOffer, type ClaudeAttachment, type CoderKind, type CoderTerminal } from './terminalPane';

/** The part of an instance the attachment is read from. */
export interface CoderChatInstanceLike {
  instanceId: string;
  modalityType: string;
  state: Record<string, unknown>;
}

/** The chat attached to each terminal, by terminal instance id, read from the instance list. */
export function claudeAttachmentsByTerminal(instances: readonly CoderChatInstanceLike[]): Map<string, ClaudeAttachment> {
  const byTerminal = new Map<string, ClaudeAttachment>();
  for (const inst of instances) {
    if (inst.modalityType !== 'claude-code') continue;
    const state = inst.state as { terminalId?: unknown; claudeSessionId?: unknown; kind?: unknown; coder?: unknown };
    if (typeof state.terminalId !== 'string') continue;
    byTerminal.set(state.terminalId, {
      instanceId: inst.instanceId,
      // '' is a Codex session that has not been named a thread yet.
      claudeSessionId: typeof state.claudeSessionId === 'string' && state.claudeSessionId ? state.claudeSessionId : null,
      kind: state.kind === 'mirror' ? 'mirror' : 'process',
      coder: state.coder === 'codex' ? 'codex' : 'claude',
    });
  }
  return byTerminal;
}

/** A refusal, as the one line the pane shows. `coder` is the job's coder (Claude when unknown). */
export function describeCoderSwitchFailure(
  result: { error?: string; code?: string } | undefined | null,
  coder: CoderKind | undefined,
  fallback: string,
): string {
  switch (result?.code) {
    case 'CLAUDE_SESSION_BUSY': return 'That conversation is already open in another chat or terminal.';
    case 'CLAUDE_UNIDENTIFIED': return `Couldn't identify which conversation this terminal's ${coder === 'codex' ? 'codex' : 'claude'} is having.`;
    case 'TERMINAL_BUSY': return 'The terminal is running something else — free it first.';
    case 'NO_CLAUDE_IN_TERMINAL': return `${coder === 'codex' ? 'Codex' : 'Claude'} is no longer running in this terminal.`;
    case 'TERMINAL_NOT_FOUND': return 'This terminal is gone — reopen the job to see its current panes.';
    default: return result?.error || fallback;
  }
}

/** A spawn-time setting carried by a re-attach of the same conversation (the CLI cannot change effort live). */
export interface CoderReattachSettings {
  effort?: ClaudeEffortLevel;
  model?: string;
  permissionMode?: string;
}

export interface CoderTerminalChatHost {
  /** The channel the job's terminals belong to. */
  agentId: string;
  /** The job's coder terminal (which pane, which coder), or null while unknown. */
  coderTerminal: CoderTerminal | null;
  /** The host's current attachments ({@link claudeAttachmentsByTerminal} over its instance list). */
  attachments: Map<string, ClaudeAttachment>;
  /** Fold a freshly created chat instance into the host's list before its event lands. */
  adoptInstance: (instanceId: string, terminalId: string, claudeSessionId: string | null, kind: 'process' | 'mirror', coder?: CoderKind) => void;
  /** Drop an instance the server retired, before its closed event lands. */
  dropInstance: (instanceId: string) => void;
  /**
   * The conversation moved into the shell at this person's request: their
   * view follows (recorded as their choice for this job, in the same tick the
   * attachment is dropped, so the pane never sees "chat wanted, nothing
   * attached").
   */
  onHandedToTerminal?: () => void;
}

export interface CoderTerminalChat {
  /** Terminals with a switch in flight. */
  pending: ReadonlySet<string>;
  /** The latest switch's refusal, per terminal. */
  errors: ReadonlyMap<string, string>;
  setError: (terminalId: string, message: string | null) => void;
  /** Flip a terminal pane to chat: watch its conversation, or start one here. */
  openChat: (terminalId: string, offer: Exclude<ChatOffer, null>) => void;
  /**
   * Open the chat for a pane that has landed on it with nothing attached:
   * mirror a running coder, resume the job's own conversation when it exists
   * and nobody holds it, otherwise do nothing. Settles when the attempt is
   * over, however it ended.
   */
  autoOpenChat: (terminalId: string, offer: Exclude<ChatOffer, null>) => Promise<void>;
  /** Process → terminal: stop the pane's process and resume the same conversation in the shell. */
  handToTerminal: (terminalId: string) => void;
  /** Mirror → process: stop the terminal's coder (if still running) and continue the same conversation here. */
  takeOver: (terminalId: string) => void;
  /** Replace the pane's conversation: a named one, or a fresh one when null; `settings` for a re-attach. */
  switchConversation: (terminalId: string, claudeSessionId: string | null, settings?: CoderReattachSettings) => void;
}

export function useCoderTerminalChat(host: CoderTerminalChatHost): CoderTerminalChat {
  const { agentId, coderTerminal, attachments } = host;
  // The list mutators are the host's; read through a ref so a new identity
  // never re-creates the actions.
  const hostRef = useRef(host);
  hostRef.current = host;

  const [pending, setPending] = useState<Set<string>>(() => new Set());
  const [errors, setErrors] = useState<Map<string, string>>(() => new Map());

  const setError = useCallback((terminalId: string, message: string | null) => {
    setErrors((prev) => {
      const next = new Map(prev);
      if (message) next.set(terminalId, message);
      else next.delete(terminalId);
      return next;
    });
  }, []);

  const ledgerRef = useRef(new SwitchLedger());
  const runSwitch = useCallback(async (terminalId: string, work: () => Promise<string | null>) => {
    const token = ledgerRef.current.begin(terminalId);
    setPending((prev) => new Set(prev).add(terminalId));
    setError(terminalId, null);
    let failure: string | null = null;
    try {
      failure = await work();
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    } finally {
      const end = ledgerRef.current.end(token);
      if (end.latest) setError(terminalId, failure);
      if (end.settled) {
        setPending((prev) => {
          const next = new Set(prev);
          next.delete(terminalId);
          return next;
        });
      }
    }
  }, [setError]);

  const describe = useCallback(
    (result: { error?: string; code?: string } | undefined | null, fallback: string) => describeCoderSwitchFailure(result, coderTerminal?.kind, fallback),
    [coderTerminal],
  );

  const openChat = useCallback((terminalId: string, offer: Exclude<ChatOffer, null>) => {
    void runSwitch(terminalId, async () => {
      const server = serverBridge();
      const { adoptInstance } = hostRef.current;
      if (offer.kind === 'unidentified') return `Couldn't identify which conversation this terminal's ${offer.coder} is having.`;
      if (coderTerminal?.kind === 'codex' && offer.kind === 'watch') {
        // The thread the terminal's codex TUI is on, mirrored read-only.
        const result = await server?.instance?.create?.(agentId, 'claude-code', { coder: 'codex', mirrorTerminalId: terminalId });
        if (!result?.instanceId) return describe(result, 'Could not open the conversation');
        adoptInstance(result.instanceId, terminalId, result.claudeSessionId || null, 'mirror', 'codex');
        return null;
      }
      if (coderTerminal?.kind === 'codex') {
        // Codex: the job's own thread when it has one (the server resolves
        // it, the same thread the PTY kickoff would resume), else a fresh one.
        const result = await server?.instance?.create?.(agentId, 'claude-code', { coder: 'codex', terminalId, resumeJob: true });
        if (!result?.instanceId) return describe(result, 'Could not start Codex');
        adoptInstance(result.instanceId, terminalId, result.claudeSessionId || null, 'process', 'codex');
        return null;
      }
      if (offer.kind === 'watch') {
        const result = await server?.instance?.create?.(agentId, 'claude-code', { mirrorTerminalId: terminalId });
        if (!result?.instanceId) return describe(result, 'Could not open the conversation');
        adoptInstance(result.instanceId, terminalId, result.claudeSessionId ?? null, 'mirror');
        return null;
      }
      // An idle shell: the job's own conversation, resumed when it exists
      // and nobody holds it. Otherwise the server opens the job's chat for
      // this pane (`resumeJob`) — the job's conversation in the job's mode,
      // the one its launch sends the ticket into. A conversation minted here
      // would start in the CLI's default mode, where every edit asks for an
      // approval this chat cannot give. Either way the process is bound to
      // this pane, so "Terminal" hands it back into this very shell.
      const listing = await server?.claudeCode?.listSessions(agentId);
      const resumeSessionId = defaultConversationFor(listing?.sessions ?? []);
      const result = await server?.instance?.create?.(
        agentId,
        'claude-code',
        resumeSessionId ? { terminalId, resumeSessionId } : { terminalId, resumeJob: true },
      );
      if (!result?.instanceId) return describe(result, 'Could not start Claude Code');
      adoptInstance(result.instanceId, terminalId, result.claudeSessionId ?? resumeSessionId, 'process');
      return null;
    });
  }, [agentId, coderTerminal, runSwitch, describe]);

  const handToTerminal = useCallback((terminalId: string) => {
    const attachment = attachments.get(terminalId);
    // A Codex thread moves to the terminal by the Run button (the PTY kickoff
    // resumes the job's pinned thread); the pane offers no hand-off for it.
    if (!attachment || attachment.kind !== 'process' || attachment.coder === 'codex') return;
    void runSwitch(terminalId, async () => {
      const result = await serverBridge()?.claudeCode?.release(agentId, attachment.instanceId);
      if (!result?.success) return describe(result, 'Could not hand the conversation to the terminal');
      hostRef.current.onHandedToTerminal?.();
      hostRef.current.dropInstance(attachment.instanceId);
      return null;
    });
  }, [agentId, attachments, runSwitch, describe]);

  const takeOver = useCallback((terminalId: string) => {
    const attachment = attachments.get(terminalId);
    const coder = attachment?.coder ?? coderTerminal?.kind ?? 'claude';
    void runSwitch(terminalId, async () => {
      const result = await serverBridge()?.claudeCode?.takeOver(agentId, {
        terminalId,
        ...(coder === 'codex' ? { coder } : {}),
        ...(attachment?.claudeSessionId ? { claudeSessionId: attachment.claudeSessionId } : {}),
      });
      if (!result?.success || !result.instanceId) return describe(result, 'Could not take the conversation over');
      // The server retired the mirror; reflect that before its closed event lands.
      if (attachment) hostRef.current.dropInstance(attachment.instanceId);
      hostRef.current.adoptInstance(result.instanceId, terminalId, result.claudeSessionId ?? attachment?.claudeSessionId ?? null, 'process', coder);
      return null;
    });
  }, [agentId, coderTerminal, attachments, runSwitch, describe]);

  const switchConversation = useCallback((terminalId: string, claudeSessionId: string | null, settings?: CoderReattachSettings) => {
    const attachment = attachments.get(terminalId);
    void runSwitch(terminalId, async () => {
      const server = serverBridge();
      // One process per conversation: let go of what this pane holds before
      // taking another, so two never write one transcript.
      if (attachment) {
        await server?.instance?.close?.(agentId, attachment.instanceId);
        hostRef.current.dropInstance(attachment.instanceId);
      }
      const coder = attachment?.coder ?? coderTerminal?.kind ?? 'claude';
      const result = await server?.instance?.create?.(agentId, 'claude-code', {
        ...(coder === 'codex' ? { coder: 'codex' } : {}),
        terminalId,
        ...(claudeSessionId ? { resumeSessionId: claudeSessionId } : {}),
        ...(settings?.effort ? { effort: settings.effort } : {}),
        ...(settings?.model ? { model: settings.model } : {}),
        ...(settings?.permissionMode ? { permissionMode: settings.permissionMode } : {}),
      });
      if (!result?.instanceId) return describe(result, 'Could not open the conversation');
      hostRef.current.adoptInstance(result.instanceId, terminalId, result.claudeSessionId || claudeSessionId, 'process', coder);
      return null;
    });
  }, [agentId, coderTerminal, attachments, runSwitch, describe]);

  const autoOpenChat = useCallback((terminalId: string, offer: Exclude<ChatOffer, null>): Promise<void> => {
    if (!coderTerminal) return Promise.resolve();
    return runSwitch(terminalId, async () => {
      const server = serverBridge();
      const { adoptInstance } = hostRef.current;
      let jobConversationFree: boolean | null = null;
      let jobSessionId: string | null = null;
      if (offer.kind === 'start' && coderTerminal.kind === 'claude') {
        const listing = await server?.claudeCode?.listSessions(agentId);
        jobSessionId = defaultConversationFor(listing?.sessions ?? []);
        jobConversationFree = jobSessionId !== null;
      }
      const decision = autoOpenDecision({
        coder: coderTerminal.kind,
        attachment: attachments.get(terminalId) ?? null,
        pending: false,
        offer,
        jobConversationFree,
      });
      if (decision === null) return null;
      if (coderTerminal.kind === 'codex') {
        const result = await server?.instance?.create?.(
          agentId,
          'claude-code',
          decision === 'watch' ? { coder: 'codex', mirrorTerminalId: terminalId } : { coder: 'codex', terminalId, resumeJob: true },
        );
        if (!result?.instanceId) return null;
        adoptInstance(result.instanceId, terminalId, result.claudeSessionId || null, decision === 'watch' ? 'mirror' : 'process', 'codex');
        return null;
      }
      const result = await server?.instance?.create?.(agentId, 'claude-code', decision === 'watch' ? { mirrorTerminalId: terminalId } : { terminalId, resumeSessionId: jobSessionId });
      if (!result?.instanceId) return null; // a default that cannot open stays quiet; the switch still offers it
      adoptInstance(result.instanceId, terminalId, result.claudeSessionId ?? jobSessionId, decision === 'watch' ? 'mirror' : 'process');
      return null;
    });
  }, [agentId, coderTerminal, attachments, runSwitch]);

  return { pending, errors, setError, openChat, autoOpenChat, handToTerminal, takeOver, switchConversation };
}
