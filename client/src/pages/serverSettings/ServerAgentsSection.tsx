/**
 * ServerAgentsSection — the server's agents, inside Server settings.
 *
 * Agents were a project tab, but they never belonged to a project: `AgentsPage`
 * takes no projectId and lists the agents of the SERVER. The channel pane now
 * lists only project-scoped rows, so the flow moved here, next to Agent
 * defaults — the settings that apply to every one of these agents.
 *
 * The flow itself is unchanged and reused whole: the list, and in place of it
 * the selected agent's editor with a Back that clears the selection. The
 * selection lives in `useAgentEntityStore` exactly as the tab used it, so the
 * create-agent event (`runhq:create-agent`, handled by Layout) keeps landing on
 * the new agent's editor here too.
 */
import React from 'react';
import { useAgentEntityStore } from '@runhq/ui';
import { AgentsPage } from '@/components/AgentsPage';
import { AgentEntityView } from '@/components/agent/AgentEntityView';

export interface ServerAgentsSectionProps {
  isAdmin: boolean;
}

export const ServerAgentsSection: React.FC<ServerAgentsSectionProps> = ({ isAdmin }) => {
  const selectedAgentEntityId = useAgentEntityStore((s) => s.selectedAgentEntityId);
  const selectedAgentEntity = useAgentEntityStore((s) =>
    selectedAgentEntityId ? s.entities.get(selectedAgentEntityId) : undefined,
  );

  // Server settings renders this section full-bleed (outside its centered,
  // auto-height form column): the agents flow paints its own header and
  // edge-to-edge list, and the editor's Graph canvas needs a DEFINITE height
  // to size against — `h-full` here resolves against the page's main pane.
  return (
    <div className="h-full" data-testid="server-agents-section">
      {selectedAgentEntity ? (
        <AgentEntityView
          agent={selectedAgentEntity}
          isAdmin={isAdmin}
          onBack={() => useAgentEntityStore.getState().selectAgentEntity(null)}
        />
      ) : (
        // No onBack: the section's own nav entry is the way out — a back
        // button on the list would have nothing to go back to.
        <AgentsPage
          onCreateAgent={() => window.dispatchEvent(new CustomEvent('runhq:create-agent'))}
          onSelectAgent={(id) => useAgentEntityStore.getState().selectAgentEntity(id)}
        />
      )}
    </div>
  );
};
