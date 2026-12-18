// @vitest-environment jsdom
/**
 * "Set up with AI" affordance on the PR-Preview settings tab: a CLI-**kind**
 * picker (`window.server.preview.coderKinds` — Claude Code / Codex, never
 * agent entities) + a button that runs `window.server.preview.aiSetup`,
 * streams its progress, and hands the result back via `onPrefill` for BOTH a
 * successful and a failed-but-attempted run. `onPrefill` is asserted directly
 * rather than through a prefill harness — the mapping from the AI result to
 * the tab's controlled fields is TabsSection's job (covered there), not this
 * component's.
 */
import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { PreviewCoderKindOption, PreviewSetupProgress, PreviewSetupResult } from '@runhq/server-protocol';

// Real English copy (mirrors packages/ui/src/i18n/locales/en/projects.json) so
// assertions can match on the rendered text rather than raw i18n keys.
const EN_STRINGS: Record<string, string> = {
  aiPreviewSetupButton: 'Set up with AI',
  aiPreviewSetupButtonBusy: 'Setting up…',
  aiPreviewSetupAgentLabel: 'Coder agent',
  aiPreviewSetupLoggedIn: 'logged in',
  aiPreviewSetupNotLoggedIn: 'not logged in',
  aiPreviewSetupNoCoders: 'No coder agent available',
  aiPreviewSetupLoginHint: 'Log in to {{agent}} to use AI setup.',
  aiPreviewSetupFailed: 'AI setup failed.',
  aiPreviewSetupSuccess: 'Setup verified — fields prefilled below ({{rounds}} round(s)).',
  aiPreviewSetupBootLogs: 'Boot logs',
};
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      let str = EN_STRINGS[key] ?? key;
      if (opts) for (const [k, v] of Object.entries(opts)) str = str.replace(`{{${k}}}`, String(v));
      return str;
    },
  }),
}));

import { AiPreviewSetup } from './AiPreviewSetup';

afterEach(() => {
  cleanup();
  delete (window as any).server;
  vi.clearAllMocks();
});

const CLAUDE_LOGGED_IN: PreviewCoderKindOption = { kind: 'claude', label: 'Claude Code', loggedIn: true };
const CODEX_LOGGED_OUT: PreviewCoderKindOption = { kind: 'codex', label: 'Codex', loggedIn: false };
const CODEX_LOGGED_IN: PreviewCoderKindOption = { kind: 'codex', label: 'Codex', loggedIn: true };

/** Installs `window.server.preview.coderKinds` + `window.server.preview.aiSetup` stubs. */
function stubBridge(opts: { kinds?: PreviewCoderKindOption[]; aiSetup?: (...args: any[]) => Promise<PreviewSetupResult> } = {}) {
  const coderKinds = vi.fn().mockResolvedValue(opts.kinds ?? [CLAUDE_LOGGED_IN, CODEX_LOGGED_OUT]);
  const aiSetup = vi.fn(opts.aiSetup ?? (async () => ({ ok: true, setupCommand: 'pnpm i', startCommands: [], rounds: 1 })));
  (window as any).server = { preview: { coderKinds, aiSetup } };
  return { coderKinds, aiSetup };
}

describe('AiPreviewSetup', () => {
  it('renders exactly the two CLI kinds', async () => {
    stubBridge();
    render(<AiPreviewSetup projectId="p1" onPrefill={vi.fn()} />);
    await screen.findByRole('button', { name: /set up with ai/i });
    expect(screen.getByText(/claude code/i)).toBeTruthy();
    expect(screen.getByText(/codex/i)).toBeTruthy();
  });

  it('runs AI setup with the selected kind and prefills on success', async () => {
    const aiSetup = vi.fn(async (_projectId: string, _kind: string, onProgress?: (p: PreviewSetupProgress) => void) => {
      onProgress?.({ stage: 'testing', round: 1, maxRounds: 3, message: 'Testing…' });
      return { ok: true, setupCommand: 'pnpm i', startCommands: [{ name: 'dev', command: 'pnpm dev --port $PORT' }], rounds: 1 };
    });
    stubBridge({ aiSetup });
    const onPrefill = vi.fn();

    render(<AiPreviewSetup projectId="p1" onPrefill={onPrefill} />);

    fireEvent.click(await screen.findByRole('button', { name: /set up with ai/i }));

    await waitFor(() => expect(aiSetup).toHaveBeenCalledWith('p1', 'claude', expect.any(Function)));
    await waitFor(() => expect(onPrefill).toHaveBeenCalledWith('pnpm i', [{ name: 'dev', command: 'pnpm dev --port $PORT' }]));
  });

  it('renders the streamed progress message while a run is in flight', async () => {
    let resolveRun: (v: PreviewSetupResult) => void = () => {};
    const aiSetup = vi.fn((_p: string, _k: string, onProgress?: (p: PreviewSetupProgress) => void) => {
      onProgress?.({ stage: 'testing', round: 2, maxRounds: 3, message: 'Testing the commands… (attempt 2/3)' });
      return new Promise<PreviewSetupResult>((resolve) => { resolveRun = resolve; });
    });
    stubBridge({ aiSetup });

    render(<AiPreviewSetup projectId="p1" onPrefill={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /set up with ai/i }));

    expect(await screen.findByText(/testing the commands.*attempt 2\/3/i)).toBeTruthy();

    resolveRun({ ok: true, setupCommand: 'pnpm i', startCommands: [], rounds: 2 });
    await waitFor(() => expect(screen.queryByTestId('ai-preview-setup-progress')).toBeNull());
  });

  it('prefills the best attempt and shows boot logs when the run reports ok:false', async () => {
    const aiSetup = vi.fn(async () => ({
      ok: false as const,
      setupCommand: 'pnpm i',
      startCommands: [{ name: 'dev', command: 'pnpm dev --port $PORT' }],
      rounds: 3,
      logs: 'listen EADDRINUSE: address already in use',
      error: "Couldn't get a working preview automatically — here's the best attempt to edit.",
    }));
    stubBridge({ aiSetup });
    const onPrefill = vi.fn();

    render(<AiPreviewSetup projectId="p1" onPrefill={onPrefill} />);
    fireEvent.click(await screen.findByRole('button', { name: /set up with ai/i }));

    await waitFor(() => expect(onPrefill).toHaveBeenCalledWith('pnpm i', [{ name: 'dev', command: 'pnpm dev --port $PORT' }]));
    expect(await screen.findByText(/best attempt to edit/i)).toBeTruthy();

    fireEvent.click(screen.getByText(/boot logs/i));
    expect(await screen.findByText(/EADDRINUSE/)).toBeTruthy();
  });

  it('shows an inline error and clears busy when aiSetup rejects, without prefilling', async () => {
    const aiSetup = vi.fn().mockRejectedValue(new Error('AI preview setup failed: 409'));
    stubBridge({ aiSetup });
    const onPrefill = vi.fn();

    render(<AiPreviewSetup projectId="p1" onPrefill={onPrefill} />);
    const button = await screen.findByRole('button', { name: /set up with ai/i });
    fireEvent.click(button);

    expect(await screen.findByText(/AI preview setup failed: 409/)).toBeTruthy();
    expect(onPrefill).not.toHaveBeenCalled();
    // Busy flag must never stick on a thrown error — button re-enables.
    // NOTE: this repo doesn't have @testing-library/jest-dom wired up (no
    // other client test uses `.toBeDisabled()`), so assert on the raw DOM
    // property instead — see WorktreeRulesSection.test.tsx for precedent.
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  });

  it('disables the button and shows a login hint when the selected kind is not logged in', async () => {
    const { aiSetup } = stubBridge({ kinds: [CODEX_LOGGED_OUT] });

    render(<AiPreviewSetup projectId="p1" onPrefill={vi.fn()} />);

    const button = await screen.findByRole('button', { name: /set up with ai/i }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(true));
    expect(await screen.findByText(/log in to codex/i)).toBeTruthy();

    fireEvent.click(button);
    expect(aiSetup).not.toHaveBeenCalled();
  });

  it('defaults the picker to Claude Code when both kinds are logged in', async () => {
    const aiSetup = vi.fn(async () => ({ ok: true, setupCommand: null, startCommands: [], rounds: 1 }));
    stubBridge({ kinds: [CODEX_LOGGED_IN, CLAUDE_LOGGED_IN], aiSetup });

    render(<AiPreviewSetup projectId="p1" onPrefill={vi.fn()} />);

    const button = await screen.findByRole('button', { name: /set up with ai/i }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(aiSetup).toHaveBeenCalledWith('p1', 'claude', expect.any(Function)));
  });

  it('defaults to Codex when only Codex is logged in', async () => {
    const aiSetup = vi.fn(async () => ({ ok: true, setupCommand: null, startCommands: [], rounds: 1 }));
    stubBridge({ kinds: [CLAUDE_LOGGED_IN_FALSE(), CODEX_LOGGED_IN], aiSetup });

    render(<AiPreviewSetup projectId="p1" onPrefill={vi.fn()} />);
    const button = await screen.findByRole('button', { name: /set up with ai/i }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(aiSetup).toHaveBeenCalledWith('p1', 'codex', expect.any(Function)));
  });
});

function CLAUDE_LOGGED_IN_FALSE(): PreviewCoderKindOption {
  return { kind: 'claude', label: 'Claude Code', loggedIn: false };
}
