/**
 * What a job's coder is told about its project's deploy environments, so it
 * finds `runhq deploy` without being told: every coder launch carries the
 * job's note (services/coder/jobNote.ts JOB_NOTE_ENV — the same
 * system note that tells it about a browser), and server.ts jobShellEnv adds
 * this sentence to it for every trusted job of a project. A project with none
 * hears so too, and that `runhq deploy env add` sets one up: without it a coder
 * asked to set up deploys told the person jobs could not.
 *
 * The note's rules hold: one line, no `'`, no newline (codex takes it inside a
 * TOML literal string, and it rides in shell source). Environment names are
 * the team's text, so they are flattened to fit.
 */
const MAX_NAMES = 8;

function flat(text: string): string {
  return text.replace(/['\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const RULES =
  'only when the person who started this job may manage the project, and only when the task or the person asks for it (`runhq deploy help`). Jobs never deploy.';

/** The sentence for a project with these environments (none: how to add the first). */
export function deployEnvironmentsInstructionsText(names: readonly string[]): string {
  const shown = names.map(flat).filter(Boolean);
  if (!shown.length) {
    return (
      'This project has no deploy environments in Settings › Deploy yet (each is the branch it ships, a test command that must pass and a deploy command). ' +
      `\`runhq deploy env add\` adds one, ${RULES}`
    );
  }
  const list = shown.slice(0, MAX_NAMES).join(', ') + (shown.length > MAX_NAMES ? `, and ${shown.length - MAX_NAMES} more` : '');
  const count = shown.length === 1 ? 'one deploy environment' : `${shown.length} deploy environments`;
  return (
    `This project has ${count} in Settings › Deploy (${list}), each with the branch it ships, a test command that must pass and a deploy command: ` +
    '`runhq deploy envs` prints them. Read them before you change a deploy or test script they run, and to see the exact test command a deploy runs. ' +
    `\`runhq deploy env update\` changes one and \`runhq deploy env add\` adds one, ${RULES}`
  );
}

/** The notes there are, in order, as one line (null when none). */
export function joinJobNotes(...notes: Array<string | null | undefined>): string | null {
  const parts = notes.filter((n): n is string => !!n && !!n.trim());
  return parts.length ? parts.join(' ') : null;
}
