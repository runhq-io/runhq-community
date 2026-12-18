/**
 * Agent starter-graph templates, as the CLIENT names them.
 *
 * Extracted from `components/sidebar/SidebarModals.tsx` (which still re-exports
 * both symbols, so existing imports keep working) because the build launcher
 * needs the persona naming without dragging the whole modal module — and its
 * React/lucide/GithubRepoPicker imports — into a pure `lib/` unit.
 *
 * Mirrors `AgentTemplateId` in @runhq/server-protocol. It is declared rather
 * than imported so the client's picker copy can't silently pick up a template
 * the UI has no card for; the server rejects anything outside the union anyway.
 */
export type AgentWorkflowTemplateId = 'general' | 'support' | 'claude-code' | 'codex' | 'claude-code-widget' | 'codex-widget';

/**
 * Sensible default agent name derived from the chosen template (editable). This
 * is the agent's PERSONA, not the tool: "Claude Coder" reads like a teammate,
 * whereas the card keeps the real product name ("Claude Code"). The auto-PR
 * coders are tagged so an interactive and an auto-PR agent for the same engine
 * don't collide in the sidebar.
 */
export function deriveAgentName(template: AgentWorkflowTemplateId): string {
  switch (template) {
    case 'claude-code':        return 'Claude Coder';
    case 'claude-code-widget': return 'Claude Coder (auto-PR)';
    case 'codex':              return 'Codex Coder';
    case 'codex-widget':       return 'Codex Coder (auto-PR)';
    case 'support':            return 'Support';
    default:                   return 'Assistant';
  }
}
