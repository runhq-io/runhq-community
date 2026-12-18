// @vitest-environment jsdom
/**
 * Agent Defaults → PR audit: every "inherit" option must name what it inherits.
 *
 * The five audit selects each store `null` for "use the server's default", and
 * the option that carries that value used to read "Server default" / "CLI
 * default" — which told an owner nothing about which engine would run or what
 * it would cost. The server now reports the resolved fallbacks with
 * `GET /api/server-settings`; these tests drive the real page and assert the
 * options say so.
 *
 * `t` is stubbed to echo its key and interpolation vars, so an assertion pins
 * the key AND the value passed into it without depending on the en copy.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { useServerStore, useConnectionStore } from '@runhq/ui';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}(${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(',')})` : key,
  }),
  Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../components/BanModal', () => ({ BanModal: () => null }));
vi.mock('../components/DeleteServerModal', () => ({ DeleteServerModal: () => null }));
vi.mock('../components/RoleManagement', () => ({ RoleManagement: () => null }));
vi.mock('../components/MembersTable', () => ({ MembersTable: () => null }));
vi.mock('../components/Avatar', () => ({ Avatar: () => null }));
vi.mock('../components/ServerSecuritySection', () => ({ ServerSecuritySection: () => null }));
vi.mock('../components/settings/AdminMigrationsPanel', () => ({ AdminMigrationsPanel: () => null }));
vi.mock('./serverSettings/ServerSecretsSection', () => ({ ServerSecretsSection: () => null }));
vi.mock('./serverSettings/ServerProjectsSection', () => ({ ServerProjectsSection: () => null }));
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => false }));

import { ServerSettings } from './ServerSettings';

const SERVER_ID = 'ws_audit_defaults';

/** The settings row itself — every audit field inheriting. */
const INHERITING_SETTINGS = {
  auditEngine: null,
  auditClaudeModel: null,
  auditClaudeThinkingEffort: null,
  auditCodexModel: null,
  auditCodexThinkingEffort: null,
};

function mountSettingsResponse(response: Record<string, unknown>) {
  (window as unknown as { server: unknown }).server = {
    serverSettings: { get: vi.fn().mockResolvedValue(response) },
  };
}

async function renderAgentDefaults() {
  render(
    <MemoryRouter initialEntries={[`/server/${SERVER_ID}/settings?section=agent-defaults`]}>
      <Routes>
        <Route path="/server/:serverId/settings" element={<ServerSettings />} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>,
  );
  // The section body renders only once the settings request has resolved.
  await waitFor(() => expect(screen.getByText('auditEngineTitle')).toBeTruthy());
}

/** The `<option>` whose stored value is "" — the inherit option of each audit select (the job-agent select's "" is not an audit inherit). */
function inheritOptionLabels(): string[] {
  return Array.from(document.querySelectorAll<HTMLOptionElement>('select:not(#default-job-agent) option[value=""]')).map(
    (option) => option.textContent ?? '',
  );
}

beforeEach(() => {
  useServerStore.setState({
    cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
    currentServerId: SERVER_ID,
  } as any);
  // A live connection: the settings request is only made once the socket is up.
  useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', connected: true, isLocalDev: false } as any);
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { server?: unknown }).server;
});

describe('Agent Defaults → PR audit inherit options', () => {
  it('names the engine and per-CLI models the server falls back to', async () => {
    mountSettingsResponse({
      success: true,
      settings: INHERITING_SETTINGS,
      auditDefaults: {
        engine: 'auto',
        claudeModel: 'claude-sonnet-5-5',
        codexModel: 'gpt-5.5',
        claudeThinkingEffort: null,
        codexThinkingEffort: null,
      },
    });
    await renderAgentDefaults();

    expect(inheritOptionLabels()).toEqual([
      // Engine: Claude Code when signed in, else the API.
      'auditEngineDefaultWith(value=auditEngineAuto)',
      // Claude Code CLI: model named, effort left to the CLI.
      'auditModelDefaultWith(value=auditModelClaudeSonnet55)',
      'auditEffortDefault',
      // Codex CLI: same.
      'auditModelDefaultWith(value=auditModelCodexGpt55)',
      'auditEffortDefault',
    ]);
  });

  it('follows a fleet-wide engine and model override', async () => {
    mountSettingsResponse({
      success: true,
      settings: INHERITING_SETTINGS,
      auditDefaults: {
        engine: 'codex',
        claudeModel: 'claude-opus-4-8',
        codexModel: 'gpt-5.6-sol',
        claudeThinkingEffort: null,
        codexThinkingEffort: null,
      },
    });
    await renderAgentDefaults();

    expect(inheritOptionLabels()).toEqual([
      'auditEngineDefaultWith(value=auditEngineCodex)',
      'auditModelDefaultWith(value=auditModelClaudeOpus48)',
      'auditEffortDefault',
      'auditModelDefaultWith(value=auditModelCodexGpt56)',
      'auditEffortDefault',
    ]);
  });

  it('keeps the plain labels on a server too old to report its defaults', async () => {
    // No `auditDefaults` in the payload: the page must not invent one.
    mountSettingsResponse({ success: true, settings: INHERITING_SETTINGS });
    await renderAgentDefaults();

    expect(inheritOptionLabels()).toEqual([
      'auditEngineDefault',
      'auditModelDefault',
      'auditEffortDefault',
      'auditModelDefault',
      'auditEffortDefault',
    ]);
  });
});
