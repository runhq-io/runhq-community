// @vitest-environment jsdom
/**
 * Server settings › AI models over a fake workspace bridge: the providers as
 * the server lists them (never a key), adding one, testing, deleting, and
 * mapping roles.
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ModelProviderView, ModelProvidersResponse } from '@runhq/server-protocol';
import { AiModelsSection } from './AiModelsSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}(${Object.entries(opts).map(([k, v]) => `${k}=${String(v)}`).join(',')})` : key,
  }),
}));

const provider = (over: Partial<ModelProviderView> = {}): ModelProviderView => ({
  id: 'p1',
  kind: 'openai-compatible',
  name: 'Ollama',
  baseUrl: 'http://localhost:11434/v1',
  hasApiKey: true,
  models: [{ id: 'llama3', declared: {}, probed: null, effective: { toolCalling: null, structuredOutput: null, contextTokens: null } }],
  lastTest: { ok: true, model: 'llama3', testedAt: '2026-12-16T00:00:00Z', latencyMs: 412 },
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
  ...over,
});

const listing = (over: Partial<ModelProvidersResponse> = {}): ModelProvidersResponse => ({
  providers: [
    provider(),
    provider({ id: 'p2', kind: 'anthropic-key', name: 'Anthropic', baseUrl: null, hasApiKey: false, lastTest: { ok: false, model: 'claude-x', testedAt: '2026-12-16T00:00:00Z', latencyMs: 90, failure: 'sign_in', message: 'The key was refused' }, models: [{ id: 'claude-x', declared: {}, probed: null, effective: { toolCalling: null, structuredOutput: null, contextTokens: null } }] }),
  ],
  mapping: { default: null, roles: {} },
  status: {
    provider: null,
    hostedAi: null,
    coderSignInOwnerOnly: false,
    capabilityIssues: [{ role: 'summary', providerId: 'p2', model: 'claude-x', issue: 'missing_key', message: 'Anthropic has no API key' }],
  },
  ...over,
});

let api: Record<string, Mock<any[], any>>;

beforeEach(() => {
  api = {
    list: vi.fn().mockResolvedValue(listing()),
    add: vi.fn(async (input) => ({ provider: provider({ id: 'p3', name: input.name, hasApiKey: !!input.apiKey }), test: null, status: listing().status })),
    update: vi.fn(async (id) => ({ provider: provider({ id }), test: null, status: listing().status })),
    remove: vi.fn().mockResolvedValue(listing({ providers: [provider()] })),
    test: vi.fn(async (id) => ({ provider: provider({ id }), test: null, status: listing().status })),
    setRoles: vi.fn(async (mapping) => listing({ mapping })),
  };
  (window as unknown as { server: unknown }).server = { serverAi: api, connection: { onConnected: () => () => undefined } };
});

describe('AiModelsSection', () => {
  it('lists each provider with its real values, the key only as Set / Not set', async () => {
    render(<AiModelsSection />);
    const ollama = await screen.findByTestId('provider-p1');
    expect(within(ollama).getByText('Ollama')).toBeTruthy();
    expect(within(ollama).getByText('OpenAI-compatible')).toBeTruthy();
    expect(within(ollama).getByText('http://localhost:11434/v1')).toBeTruthy();
    expect(within(ollama).getByText('llama3')).toBeTruthy();
    expect(within(ollama).getByTestId('provider-key').textContent).toBe('secretSet');
    expect(within(ollama).getByTestId('provider-test').textContent).toBe('aiModelsTestOk(ms=412)');

    const anthropic = screen.getByTestId('provider-p2');
    expect(within(anthropic).getByText('aiModelsPublicApi')).toBeTruthy();
    expect(within(anthropic).getByTestId('provider-key').textContent).toBe('secretNotSet');
    expect(within(anthropic).getByText('The key was refused')).toBeTruthy();
    expect(within(anthropic).getByTestId('provider-issue').textContent).toBe('Anthropic has no API key');
  });

  it('adds a provider with the body the server takes', async () => {
    render(<AiModelsSection />);
    fireEvent.click(await screen.findByText('aiModelsAddProvider'));
    const form = screen.getByTestId('provider-form');
    fireEvent.change(within(form).getByLabelText('aiModelsName'), { target: { value: 'LM Studio' } });
    fireEvent.change(within(form).getByLabelText('aiModelsBaseUrl'), { target: { value: 'http://127.0.0.1:1234/v1' } });
    fireEvent.change(within(form).getByLabelText('aiModelsApiKey'), { target: { value: 'sk-local' } });
    fireEvent.change(within(form).getByLabelText('aiModelsModels'), { target: { value: 'qwen\nllama3' } });
    fireEvent.click(within(form).getByText('aiModelsAddAndTest'));
    await waitFor(() => expect(api.add).toHaveBeenCalledWith({
      kind: 'openai-compatible',
      name: 'LM Studio',
      baseUrl: 'http://127.0.0.1:1234/v1',
      apiKey: 'sk-local',
      models: [{ id: 'qwen' }, { id: 'llama3' }],
    }));
    expect(await screen.findByTestId('provider-p3')).toBeTruthy();
    expect(screen.queryByTestId('provider-form')).toBeNull();
  });

  it('edits without ever showing the saved key; a blank key keeps it', async () => {
    render(<AiModelsSection />);
    fireEvent.click(within(await screen.findByTestId('provider-p1')).getByText('edit'));
    const form = screen.getByTestId('provider-form');
    const key = within(form).getByLabelText('aiModelsApiKey') as HTMLInputElement;
    expect(key.type).toBe('password');
    expect(key.value).toBe('');
    fireEvent.change(within(form).getByLabelText('aiModelsName'), { target: { value: 'Local' } });
    fireEvent.click(within(form).getByText('save'));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith('p1', { name: 'Local' }));
  });

  it('tests a provider, and deletes one after confirming', async () => {
    render(<AiModelsSection />);
    const row = await screen.findByTestId('provider-p2');
    fireEvent.click(within(row).getByText('aiModelsTest'));
    await waitFor(() => expect(api.test).toHaveBeenCalledWith('p2'));
    fireEvent.click(within(screen.getByTestId('provider-p2')).getByText('delete'));
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'delete' }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('p2'));
    await waitFor(() => expect(screen.queryByTestId('provider-p2')).toBeNull());
  });

  it('maps a role to a model and saves the whole mapping', async () => {
    render(<AiModelsSection />);
    const roles = await screen.findByTestId('ai-roles');
    const save = within(roles).getByText('save').closest('button')!;
    expect(save.disabled).toBe(true);
    const summary = within(roles).getByLabelText('aiRole_summary') as HTMLSelectElement;
    const option = [...summary.options].find((o) => o.textContent === 'Ollama · llama3')!;
    fireEvent.change(summary, { target: { value: option.value } });
    fireEvent.click(save);
    await waitFor(() => expect(api.setRoles).toHaveBeenCalledWith({ default: null, roles: { summary: { providerId: 'p1', model: 'llama3' } } }));
  });

  it('says so when the reader is not the owner or an administrator', async () => {
    api.list.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    render(<AiModelsSection />);
    expect(await screen.findByText('accessRestricted')).toBeTruthy();
  });
});
