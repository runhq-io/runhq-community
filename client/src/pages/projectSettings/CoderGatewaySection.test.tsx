// @vitest-environment jsdom
/**
 * Project settings › Coder gateway over a fake workspace bridge: each side's
 * saved state (tokens only as Set / Not set), saving one side with the body
 * the server takes, and removing one after confirming.
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { CoderGatewayView } from '@runhq/server-protocol';
import { CoderGatewaySection } from './CoderGatewaySection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const view = (over: Partial<CoderGatewayView> = {}): CoderGatewayView => ({
  projectId: 'proj1',
  claude: null,
  codex: { baseUrl: 'http://localhost:11434/v1', hasApiKey: false, model: 'qwen2.5-coder' },
  updatedAt: '2026-12-16T00:00:00Z',
  ...over,
});

let api: Record<string, Mock<any[], any>>;

beforeEach(() => {
  api = {
    getCoderGateway: vi.fn().mockResolvedValue(view()),
    setCoderGateway: vi.fn(async (_projectId, input) => view({
      ...(input.claude ? { claude: { baseUrl: input.claude.baseUrl, hasAuthToken: true, model: input.claude.model ?? null } } : {}),
      ...(input.codex === null ? { codex: null } : {}),
    })),
  };
  (window as unknown as { server: unknown }).server = { serverAi: api, connection: { onConnected: () => () => undefined } };
});

describe('CoderGatewaySection', () => {
  it('reads the project’s gateway and says each side’s state', async () => {
    render(<CoderGatewaySection projectId="proj1" />);
    const claude = await screen.findByTestId('coder-gateway-claude');
    expect(api.getCoderGateway).toHaveBeenCalledWith('proj1');
    expect(within(claude).getByTestId('coder-gateway-claude-state').textContent).toBe('coderGatewayOwnSignIn');
    expect(within(claude).getByTestId('coder-gateway-claude-secret-state').textContent).toBe('coderGatewayNotSet');
    const codex = screen.getByTestId('coder-gateway-codex');
    expect(within(codex).getByTestId('coder-gateway-codex-state').textContent).toBe('coderGatewayOn');
    expect((within(codex).getByLabelText('coderGatewayBaseUrl') as HTMLInputElement).value).toBe('http://localhost:11434/v1');
    expect((within(codex).getByLabelText('coderGatewayModel') as HTMLInputElement).value).toBe('qwen2.5-coder');
  });

  it('saves Claude Code’s gateway once it has a URL and a token', async () => {
    render(<CoderGatewaySection projectId="proj1" />);
    const claude = await screen.findByTestId('coder-gateway-claude');
    const save = within(claude).getByText('coderGatewaySave').closest('button')!;
    fireEvent.change(within(claude).getByLabelText('coderGatewayBaseUrl'), { target: { value: 'https://litellm.internal' } });
    expect(save.disabled).toBe(true);
    const token = within(claude).getByLabelText('coderGatewayAuthToken') as HTMLInputElement;
    expect(token.type).toBe('password');
    fireEvent.change(token, { target: { value: 'sk-gw' } });
    fireEvent.click(save);
    await waitFor(() => expect(api.setCoderGateway).toHaveBeenCalledWith('proj1', { claude: { baseUrl: 'https://litellm.internal', authToken: 'sk-gw', model: null } }));
    await waitFor(() => expect(within(screen.getByTestId('coder-gateway-claude')).getByTestId('coder-gateway-claude-secret-state').textContent).toBe('coderGatewaySet'));
    expect((within(screen.getByTestId('coder-gateway-claude')).getByLabelText('coderGatewayAuthToken') as HTMLInputElement).value).toBe('');
  });

  it('removes Codex’s gateway after confirming', async () => {
    render(<CoderGatewaySection projectId="proj1" />);
    const codex = await screen.findByTestId('coder-gateway-codex');
    fireEvent.click(within(codex).getByText('coderGatewayRemove'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'coderGatewayRemove' }));
    await waitFor(() => expect(api.setCoderGateway).toHaveBeenCalledWith('proj1', { codex: null }));
    await waitFor(() => expect(screen.getByTestId('coder-gateway-codex-state').textContent).toBe('coderGatewayOwnSignIn'));
  });
});
