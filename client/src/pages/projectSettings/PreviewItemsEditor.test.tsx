// @vitest-environment jsdom
/**
 * Project settings › Preview as one list-and-detail card: the rail lists the
 * preview's tabs (web pages + commands, in opening order), its services and
 * the two preview-wide settings; the right side edits the selected one.
 *
 * Rendered through a stateful harness so every edit flows back in as props,
 * the way ProjectSettingsPage drives it.
 */
import React, { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, within, act } from '@testing-library/react';
import type { PreviewMode, PreviewServiceEntry } from '@runhq/server-protocol';
import type { StartupEntry } from '../../components/channel-settings/usePreviewAutoDetect';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, string>) => (opts?.name ? `${key}:${opts.name}` : key) }),
}));

const { analyzePreviewSetup } = vi.hoisted(() => ({ analyzePreviewSetup: vi.fn() }));
vi.mock('../../api/projectSetupApi', () => ({ analyzePreviewSetup }));

import { PreviewItemsEditor } from './PreviewItemsEditor';
import { useProjectStore } from '@runhq/ui';

afterEach(() => { cleanup(); analyzePreviewSetup.mockReset(); });

const TABS: StartupEntry[] = [
  { id: 'web', type: 'browser', name: 'Frontend', url: 'http://localhost:5180' },
  { id: 'dev', type: 'terminal', name: 'runhq client', command: 'npm run dev -- --port 5180' },
];
const SERVICES: PreviewServiceEntry[] = [{ id: 'svc_pg', name: 'Postgres', command: 'pg_ctlcluster 15 main start' }];

interface Seen { tabs: StartupEntry[]; services: PreviewServiceEntry[]; mode: PreviewMode }

function setup(initial: Partial<Seen> = {}) {
  const seen: Seen = { tabs: TABS, services: SERVICES, mode: 'split', ...initial };
  const Harness: React.FC = () => {
    const [tabs, setTabs] = useState(seen.tabs);
    const [services, setServices] = useState(seen.services);
    const [mode, setMode] = useState(seen.mode);
    const [copyPaths, setCopyPaths] = useState<string[]>([]);
    seen.tabs = tabs;
    seen.services = services;
    return (
      <PreviewItemsEditor
        projectId="p1"
        tabs={tabs}
        onTabsChange={setTabs}
        services={services}
        onServicesChange={setServices}
        mode={mode}
        onModeChange={setMode}
        basePort={null}
        onBasePortChange={() => {}}
        copyPaths={copyPaths}
        onCopyPathsChange={setCopyPaths}
      />
    );
  };
  render(<Harness />);
  return seen;
}

const rail = () => screen.getByRole('navigation', { name: 'previewItemsLabel' });
const railRow = (testId: string, i = 0) => within(screen.getAllByTestId(testId)[i]).getAllByRole('button').at(-1)!;
const detail = () => screen.getByTestId('preview-items-detail');

describe('PreviewItemsEditor — the rail', () => {
  it('lists the tabs in order, then services, then the preview settings', () => {
    setup();
    const text = rail().textContent!;
    const order = ['Frontend', 'runhq client', 'Postgres', 'previewModeItem', 'previewFilesItem'].map((s) => text.indexOf(s));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('opens on the first tab — the one Preview opens first — and shows only its form', () => {
    setup();
    expect(screen.getByTestId('preview-detail-page')).toBeTruthy();
    expect((within(detail()).getByTestId('startup-url') as HTMLInputElement).value).toBe('http://localhost:5180');
    expect(within(detail()).queryByTestId('startup-command')).toBeNull();
  });

  it('shows the selected item when its row is clicked', () => {
    setup();
    fireEvent.click(railRow('preview-item-terminal'));
    expect((within(detail()).getByTestId('startup-command') as HTMLTextAreaElement).value).toBe('npm run dev -- --port 5180');

    fireEvent.click(railRow('preview-item-service'));
    expect(screen.getByTestId('preview-detail-service')).toBeTruthy();
    expect((within(detail()).getByTestId('preview-service-command') as HTMLTextAreaElement).value).toBe('pg_ctlcluster 15 main start');
  });

  it('reorders tabs with ↑/↓ on a grip', () => {
    const seen = setup();
    const grip = within(screen.getByTestId('preview-item-terminal')).getByTestId('list-detail-grip');
    fireEvent.keyDown(grip, { key: 'ArrowUp' });
    expect(seen.tabs.map((x) => x.id)).toEqual(['dev', 'web']);
  });

  it('opens the mode and the files-to-copy settings from the rail', () => {
    setup();
    fireEvent.click(railRow('preview-item-mode'));
    expect(within(detail()).getByTestId('preview-slot-mode-toggle')).toBeTruthy();
    fireEvent.click(railRow('preview-item-files'));
    expect(within(detail()).getByTestId('copy-path-input')).toBeTruthy();
  });
});

describe('PreviewItemsEditor — adding', () => {
  it('offers the three kinds, each saying what it is', () => {
    setup();
    fireEvent.click(screen.getByTestId('add-preview-item'));
    const menu = screen.getByRole('menu');
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(3);
    expect(menu.textContent).toContain('previewAddCommandAbout');
    expect(menu.textContent).toContain('previewAddPageAbout');
    expect(menu.textContent).toContain('previewAddServiceAbout');
  });

  it('adds a command at the end of the tabs and opens it', () => {
    const seen = setup();
    fireEvent.click(screen.getByTestId('add-preview-item'));
    fireEvent.click(screen.getByTestId('add-preview-command'));
    expect(seen.tabs).toHaveLength(3);
    expect(seen.tabs[2]).toMatchObject({ type: 'terminal', command: '' });
    expect(screen.getByTestId('preview-detail-command')).toBeTruthy();
    expect((within(detail()).getByTestId('startup-command') as HTMLTextAreaElement).value).toBe('');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('adds a service to Services — not to the tabs — and opens it', () => {
    const seen = setup();
    fireEvent.click(screen.getByTestId('add-preview-item'));
    fireEvent.click(screen.getByTestId('add-preview-service'));
    expect(seen.tabs).toHaveLength(2);
    expect(seen.services).toHaveLength(2);
    expect(seen.services[1].id).toMatch(/^svc_/);
    expect(screen.getByTestId('preview-detail-service')).toBeTruthy();
  });

  it('puts auto-detected tabs first and opens the first of them', async () => {
    analyzePreviewSetup.mockResolvedValue({
      terminalCommands: [{ name: 'Vite', command: 'pnpm dev' }],
      browserUrl: 'http://localhost:5173',
      rationale: 'Vite app',
    });
    const seen = setup();
    await act(async () => { fireEvent.click(screen.getByTestId('magic-setup-preview')); });
    expect(seen.tabs.map((x) => x.type)).toEqual(['terminal', 'browser', 'browser', 'terminal']);
    expect((within(detail()).getByTestId('startup-command') as HTMLTextAreaElement).value).toBe('pnpm dev');
    expect(rail().textContent).toContain('Vite app');
  });
});

describe('PreviewItemsEditor — editing', () => {
  it('removes the selected tab and moves to the one that took its place', () => {
    const seen = setup();
    fireEvent.click(within(detail()).getByTestId('preview-item-remove'));
    expect(seen.tabs.map((x) => x.id)).toEqual(['dev']);
    expect(screen.getByTestId('preview-detail-command')).toBeTruthy();
  });

  it('makes a web page public, then offers its link', () => {
    const seen = setup();
    expect(within(detail()).queryByTestId('copy-public-link-web')).toBeNull();
    fireEvent.click(within(detail()).getByRole('switch', { name: 'publicPreviewToggle' }));
    expect(seen.tabs[0]).toMatchObject({ id: 'web', public: true });
    expect(within(detail()).getByTestId('copy-public-link-web')).toBeTruthy();
  });

  it('warns on a command that single-slot mode restarts', () => {
    setup({ mode: 'slot' });
    fireEvent.click(railRow('preview-item-terminal'));
    expect(detail().textContent).toContain('previewCommandSlotNote');
  });

  it('says nothing about restarts in always-on mode', () => {
    setup();
    fireEvent.click(railRow('preview-item-terminal'));
    expect(detail().textContent).not.toContain('previewCommandSlotNote');
  });
});

describe('PreviewItemsEditor — the Public switch says what the workspace will do', () => {
  afterEach(() => { useProjectStore.setState({ projects: new Map() }); });
  const openPage = () => fireEvent.click(railRow('preview-item-browser'));

  it('offers no switch for an address that is not on this machine', () => {
    setup({ tabs: [{ id: 'web', type: 'browser', name: 'Site', url: 'https://example.com' }] });
    openPage();
    expect(within(detail()).queryByRole('switch', { name: 'publicPreviewToggle' })).toBeNull();
    expect(within(detail()).getByText('publicPreviewLocalOnly')).toBeTruthy();
  });

  it('says another project on the same port keeps it from being public, and offers no link', () => {
    useProjectStore.setState({ projects: new Map([['p2', { id: 'p2', name: 'Other', tabs: [{ id: 'x', type: 'browser', url: 'http://localhost:5180' }] } as never]]) });
    setup({ tabs: [{ id: 'web', type: 'browser', name: 'Frontend', url: 'http://localhost:5180', public: true }] });
    openPage();
    expect(within(detail()).getByText('publicPreviewBlocked')).toBeTruthy();
    expect(within(detail()).queryByTestId('copy-public-link-web')).toBeNull();
  });

  it('a public local page with the port to itself gets its link and the plain warning', () => {
    setup({ tabs: [{ id: 'web', type: 'browser', name: 'Frontend', url: 'http://localhost:5180', public: true }] });
    openPage();
    expect(within(detail()).getByText('publicPreviewHint')).toBeTruthy();
    expect(within(detail()).getByTestId('copy-public-link-web')).toBeTruthy();
  });
});
