/**
 * Capabilities policy — render the explicit available + NOT-available tool
 * lists so the agent can detect capability gaps before starting work.
 *
 * The `notAvailable` list intentionally surfaces commonly-expected tools
 * (WebSearch, WebFetch, terminal_*, etc.) that the agent might assume exist;
 * making their absence explicit prompts the agent to either ask for them
 * or work around their absence.
 */
export function defaultCapabilities(args: {
  available: readonly string[];
  notAvailable?: readonly string[];
}): string {
  const available = args.available.length > 0 ? args.available.join(', ') : '(none)';
  const notAvailable = (args.notAvailable ?? []).length > 0
    ? args.notAvailable!.join(', ')
    : '';
  const lines = [
    'You have access to the following tools in this run:',
    '',
    `  Available: ${available}`,
  ];
  if (notAvailable) {
    lines.push('', `  NOT available: ${notAvailable}`);
    lines.push('', 'If your task would require a tool that is NOT available, call `report_capability_gap` (or `ask_user`) BEFORE attempting workarounds. Do not fabricate output to fill the gap.');
  }
  return lines.join('\n');
}
