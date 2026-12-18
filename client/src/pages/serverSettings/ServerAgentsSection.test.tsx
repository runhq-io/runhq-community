// @vitest-environment jsdom
/**
 * The agents flow (list ⇄ selected agent's editor) used to be asserted on the
 * Agents project tab; it lives in Server settings now, so it is asserted here.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useAgentEntityStore } from '@runhq/ui';

vi.mock('@/components/AgentsPage', () => ({
  AgentsPage: (props: { onBack?: () => void }) => <div>AGENTS_PAGE{props.onBack ? ' (with back)' : ''}</div>,
}));
vi.mock('@/components/agent/AgentEntityView', () => ({
  AgentEntityView: (props: { onBack: () => void }) => (
    <button onClick={props.onBack}>AGENT_ENTITY_VIEW</button>
  ),
}));

import { ServerAgentsSection } from './ServerAgentsSection';

beforeEach(() => {
  useAgentEntityStore.setState({ entities: new Map(), selectedAgentEntityId: null } as never);
});

describe('ServerAgentsSection', () => {
  it('renders the agents list when no agent is selected — with no back button (the nav is the way out)', () => {
    render(<ServerAgentsSection isAdmin />);
    expect(screen.getByText('AGENTS_PAGE')).toBeTruthy();
    expect(screen.queryByText(/with back/)).toBeNull();
    expect(screen.queryByText('AGENT_ENTITY_VIEW')).toBeNull();
  });

  it('renders the selected agent’s editor in place, and Back clears the selection', () => {
    useAgentEntityStore.setState({
      entities: new Map([['ae_1', { id: 'ae_1', name: 'Agent' } as never]]),
      selectedAgentEntityId: 'ae_1',
    } as never);
    render(<ServerAgentsSection isAdmin />);
    expect(screen.getByText('AGENT_ENTITY_VIEW')).toBeTruthy();
    expect(screen.queryByText('AGENTS_PAGE')).toBeNull();
    screen.getByText('AGENT_ENTITY_VIEW').click();
    expect(useAgentEntityStore.getState().selectedAgentEntityId).toBeNull();
  });
});
