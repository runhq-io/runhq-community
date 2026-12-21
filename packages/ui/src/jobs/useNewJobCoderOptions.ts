/**
 * What New job offers for the job's coder — Claude Code or Codex and their
 * models — and the person's last pick, asked of the workspace each time the
 * form opens (`GET /api/coders/new-job`; server: services/coder/newJobCoders.ts).
 * Shared by the web's QuickTaskModal and the app's New job dialog.
 */
import { useEffect, useState } from 'react';
import type { NewJobCoderChoice, NewJobCoderOptions } from '@runhq/server-protocol';
import { resolveCoderPick } from '../utils/newJob';

/** null until the workspace answers, while `enabled` is false, or when it cannot answer (no picker: the default coder). */
export function useNewJobCoderOptions(enabled = true): NewJobCoderOptions | null {
  const [options, setOptions] = useState<NewJobCoderOptions | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const ask = window.server?.jobs?.coderOptions;
    if (!ask) return;
    ask()
      .then((answer: NewJobCoderOptions | null) => { if (live) setOptions(answer ?? null); })
      .catch(() => { if (live) setOptions(null); });
    return () => { live = false; };
  }, [enabled]);
  return options;
}

/**
 * The pick a one-click start uses — the one New job would open on: the
 * person's last pick while the workspace still offers it, else Claude Code on
 * its default. null when the workspace cannot answer (the job then starts on
 * the default coder, as it would with no picker at all).
 */
export async function rememberedCoderPick(): Promise<NewJobCoderChoice | null> {
  const ask = window.server?.jobs?.coderOptions;
  if (!ask) return null;
  try {
    const options: NewJobCoderOptions | null = await ask();
    return options ? resolveCoderPick(options, null) : null;
  } catch {
    return null;
  }
}
