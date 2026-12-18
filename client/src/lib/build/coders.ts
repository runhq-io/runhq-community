/**
 * The coding agents a "what would you like to build?" prompt can be handed to.
 *
 * This roster is RunHQ's differentiator made concrete: the same prompt runs on
 * whichever coding CLI the user picks, and the choice is a first-class part of
 * the composer rather than buried in agent settings. Each entry maps to one of
 * the workspace's starter graph templates (`lib/agentTemplates`), which is what
 * actually decides which CLI gets launched in the job's terminal.
 *
 * Only the INTERACTIVE coder templates are offered here. The "(auto-PR)"
 * variants work on an isolated branch and open a pull request for review, which
 * needs a GitHub-connected repo — a project that is being scaffolded from an
 * empty folder by definition has none, so offering them would promise a PR that
 * can never appear.
 */
import { deriveAgentName, type AgentWorkflowTemplateId } from '../agentTemplates';

export type BuildCoderId = Extract<AgentWorkflowTemplateId, 'claude-code' | 'codex'>;

export interface BuildCoder {
  id: BuildCoderId;
  /** Product name, as its vendor writes it. */
  label: string;
  vendor: string;
}

export const BUILD_CODERS: readonly BuildCoder[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    vendor: 'Anthropic',
  },
  {
    id: 'codex',
    label: 'Codex',
    vendor: 'OpenAI',
  },
] as const;

export const DEFAULT_BUILD_CODER: BuildCoderId = 'claude-code';

export function isBuildCoderId(value: unknown): value is BuildCoderId {
  return BUILD_CODERS.some((c) => c.id === value);
}

export function buildCoder(id: BuildCoderId): BuildCoder {
  return BUILD_CODERS.find((c) => c.id === id) ?? BUILD_CODERS[0];
}

/** The persona name the job's inline agent is created under. */
export function buildCoderAgentName(id: BuildCoderId): string {
  return deriveAgentName(id);
}

/**
 * A fresh inline coder for a job a tool starts (an Evolve assessment, a data
 * source's setup), the way the assistant and the build launcher mint one: no
 * persistent agent row left behind.
 */
export function inlineCoderAgentConfig(id: BuildCoderId) {
  return { name: buildCoderAgentName(id), character: 'bot', template: id };
}

// The user's last pick, so the second build doesn't re-ask a question they've
// already answered. Per-browser, not per-workspace: "which coding agent do I
// like" is a preference about the person, not about the machine.
const CODER_PREF_KEY = 'runhq:buildCoder';

export function readPreferredCoder(): BuildCoderId {
  try {
    const raw = localStorage.getItem(CODER_PREF_KEY);
    return isBuildCoderId(raw) ? raw : DEFAULT_BUILD_CODER;
  } catch {
    return DEFAULT_BUILD_CODER;
  }
}
