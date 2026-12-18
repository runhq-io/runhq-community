/**
 * The task a build prompt becomes.
 *
 * "a todo app" is a complete request from the person's side and almost no
 * brief from the coder's: it does not say that the folder is empty, that this
 * is a first version for someone who may not be technical, or what "done"
 * looks like. The build is filed as a real task (so it lives on the project's
 * task list like any other work), and the task's description carries that
 * missing context around the person's own words, which stay verbatim.
 *
 * Kept in the TASK, not injected behind it: the task is exactly what the coder
 * is given, so anyone opening it sees the same brief the coder saw.
 */

/** Task titles are a line on a list, not the brief itself. */
const MAX_TITLE_LENGTH = 80;

/** The person's request as a task title: its first line, trimmed to fit a list row. */
export function buildTaskTitle(prompt: string): string {
  const firstLine = prompt.trim().split('\n')[0]?.trim() ?? '';
  if (firstLine.length <= MAX_TITLE_LENGTH) return firstLine;
  return `${firstLine.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}

/** Quote every line, so a multi-paragraph request stays one visible block. */
function quote(text: string): string {
  return text.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n');
}

/**
 * The task description: the request, verbatim, inside the context a coder
 * starting a brand-new project needs to turn one sentence into a first version.
 */
export function buildTaskBrief(prompt: string, projectName: string): string {
  return [
    `Build the first version of a brand-new project, "${projectName}", from what the person asked for:`,
    '',
    quote(prompt.trim()),
    '',
    'You are starting from an empty project folder; there is no existing code to follow.',
    '',
    '- Treat the request as a product brief from someone who may not be technical. Where it leaves details open (features, layout, stack), make sensible choices yourself and keep going rather than asking; ask only when a choice would materially change what gets built.',
    '- Pick a simple, widely used stack that suits the request, and keep the setup easy to run.',
    '- Build a complete, working, polished first version, not a stub or a plan: the core features the request implies should actually work.',
    '- Run it yourself and confirm it works before you finish (for a web app, start it and check the page loads without errors).',
    '- The project\'s Preview starts empty and shows only what you add to it. For an app with a page, stop your own copy of its server, then add it: `runhq preview add --command "<the command that starts it>" --url http://localhost:<the port it listens on>` (a port nothing else on this machine uses; the Preview runs the command in the project folder). `runhq preview help` explains.',
    '- Add a deploy environment with `runhq deploy env add` only if you built a real way to ship this: a command that publishes it somewhere and then exits. A command that keeps a server running never finishes as a deploy. If there is none, say in your summary what deploying would need.',
    '- Add a short README that says what it is and how to run it.',
  ].join('\n');
}
