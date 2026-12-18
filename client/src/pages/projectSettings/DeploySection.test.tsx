// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import type { DeployAudit, DeployEnvironment } from '@runhq/server-protocol';
import { deployAuditPreset } from '@runhq/server-protocol';

// DeploySection loads branch suggestions on mount and offers an auto-detect
// button; stub both so the component renders in isolation without a repo/network.
vi.mock('../../hooks/useProjectRepo', () => ({
  useProjectRepo: () => ({ fetchBranches: () => Promise.resolve({ branches: [], current: '' }) }),
}));
vi.mock('../../api/projectSetupApi', () => ({
  analyzeDeploySetup: () => Promise.resolve({ environments: [], confidence: 'low', rationale: '' }),
}));

// The section resolves the project's todo channel (for the "find & structure
// tests" task) and files the task via the todo store. Stub both; a mutable
// channels ref lets a test simulate a project with no todo channel.
const { mockCreateTodo, mockRequestViewTask, channelsRef } = vi.hoisted(() => ({
  mockCreateTodo: vi.fn().mockResolvedValue('todo_1'),
  mockRequestViewTask: vi.fn(),
  channelsRef: { current: [{ id: 'chan_todo', type: 'todo' }] as Array<{ id: string; type: string }> },
}));
vi.mock('@runhq/ui', async (orig) => ({ ...(await orig<typeof import('@runhq/ui')>()), useChannelsByProject: () => channelsRef.current }));
// The workspace files the ticket in the project's list and the row comes back with it.
vi.mock('@/stores/todoStore', () => ({ useTodoStore: (sel: any) => sel({ createTodo: mockCreateTodo, requestViewTask: mockRequestViewTask, todos: new Map([['todo_1', { id: 'todo_1', channelId: 'chan_todo' }]]) }) }));

import { DeploySection } from './DeploySection';

/**
 * jsdom has no DataTransfer. Build a minimal stub and dispatch the native drag
 * sequence the rail listens for (useDragReorder): dragstart on the dragged
 * row, dragenter + drop on the target row, dragend on the dragged row. React 18
 * (createRoot) delegates listeners at the root, so bubbling native events reach
 * the synthetic handlers.
 */
function makeDataTransfer() {
  const store: Record<string, string> = {};
  return {
    effectAllowed: 'none',
    dropEffect: 'move',
    setData: (k: string, v: string) => { store[k] = v; },
    getData: (k: string) => store[k] ?? '',
  };
}

function fireDrag(row: HTMLElement, target: HTMLElement) {
  const dt = makeDataTransfer();
  for (const [type, el] of [
    ['dragstart', row],
    ['dragenter', target],
    ['dragover', target],
    ['drop', target],
    ['dragend', row],
  ] as const) {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: dt, configurable: true });
    act(() => { el.dispatchEvent(ev); });
  }
}

const ENVS: DeployEnvironment[] = [
  { id: 'denv_stg', name: 'staging', branch: 'master', command: 'deploy stg', onDeploySuccess: 'promote_and_close' },
  { id: 'denv_prod', name: 'production', branch: 'main', command: 'deploy prod', onDeploySuccess: 'promote_and_close' },
];

describe('DeploySection — sortable environments', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const rows = () => Array.from(container.querySelectorAll('[data-testid="deploy-env-row"]')) as HTMLElement[];
  const handles = () => Array.from(container.querySelectorAll('[data-testid="list-detail-grip"]')) as HTMLElement[];
  const detail = () => container.querySelector('[data-testid="deploy-env-detail"]') as HTMLElement;
  const ranks = () => Array.from(container.querySelectorAll('[data-testid="deploy-env-rank"]')).map((n) => n.textContent);

  it('numbers environments by position (rank badge)', () => {
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ENVS} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    expect(ranks()).toEqual(['1', '2']);
    expect(handles()).toHaveLength(2);
  });

  it('dragging production onto staging reorders via onChange', () => {
    const onChange = vi.fn();
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ENVS} onChange={onChange} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    // Drag the second env's row (index 1) onto the first (index 0).
    fireDrag(rows()[1], rows()[0]);
    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as DeployEnvironment[];
    expect(next.map((e) => e.id)).toEqual(['denv_prod', 'denv_stg']);
  });

  it('dropping an environment onto itself is a no-op', () => {
    const onChange = vi.fn();
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ENVS} onChange={onChange} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    fireDrag(rows()[0], rows()[0]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('moves an environment with ↑/↓ on its grip (keyboard and touch)', () => {
    const onChange = vi.fn();
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ENVS} onChange={onChange} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    act(() => { handles()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); });
    expect((onChange.mock.calls[0][0] as DeployEnvironment[]).map((e) => e.id)).toEqual(['denv_prod', 'denv_stg']);
  });

  it('lists every environment in the rail but shows one form: the selected one', () => {
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ENVS} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('staging'), expect.stringContaining('production')]);
    expect(container.querySelectorAll('[data-testid="deploy-env-detail"]')).toHaveLength(1);
    expect((detail().querySelector('input[id$="-name"]') as HTMLInputElement).value).toBe('staging');

    act(() => { (rows()[1].querySelector('button:not([data-testid])') as HTMLElement).click(); });
    expect((detail().querySelector('input[id$="-name"]') as HTMLInputElement).value).toBe('production');
  });

  it('opens a newly added environment for editing', () => {
    let envs = ENVS;
    const onChange = vi.fn((next: DeployEnvironment[]) => { envs = next; });
    const renderIt = () => act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={envs} onChange={onChange} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    renderIt();
    const addBtn = container.querySelector('button[title="Add environment"]') as HTMLButtonElement;
    act(() => { addBtn.click(); });
    renderIt();
    expect(envs).toHaveLength(3);
    expect(detail().textContent).toContain('New environment');
    expect((detail().querySelector('input[id$="-name"]') as HTMLInputElement).value).toBe('');
  });

  it('shows no drag handles or rank badges for a single environment', () => {
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={[ENVS[0]]} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    expect(handles()).toHaveLength(0);
    expect(ranks()).toHaveLength(0);
  });
});

const ONE_ENV: DeployEnvironment[] = [
  { id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none' },
];

/** Set a controlled input/textarea value the way React's onChange observes it. */
function setValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function click(el: Element) {
  act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
}

describe('DeploySection — test command + structure task', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    mockCreateTodo.mockClear();
    channelsRef.current = [{ id: 'chan_todo', type: 'todo' }];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement;

  it('edits the test command via onChange', () => {
    const onChange = vi.fn();
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ONE_ENV} onChange={onChange} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    setValue(byId('deploy-test-command') as HTMLTextAreaElement, 'npm test');
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ id: 'e1', testCommand: 'npm test' })]);
  });

  it('edits the optional URL and flags one the workspace would drop', () => {
    const onChange = vi.fn();
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ONE_ENV} onChange={onChange} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    setValue(byId('deploy-env-url') as HTMLInputElement, 'https://acme.example');
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ id: 'e1', url: 'https://acme.example' })]);
    expect(byId('deploy-env-url').getAttribute('aria-invalid')).toBe('false');

    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={[{ ...ONE_ENV[0], url: 'ftp://acme.example' }]} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    expect(byId('deploy-env-url').getAttribute('aria-invalid')).toBe('true');
    expect(container.textContent).toContain('Not a web address');
  });

  it('renders the existing testCommand value', () => {
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={[{ ...ONE_ENV[0], testCommand: 'pnpm test' }]} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    expect((byId('deploy-test-command') as HTMLTextAreaElement).value).toBe('pnpm test');
  });

  it('files the ticket by project with the blank-default prompt', () => {
    act(() => root.render(<MemoryRouter><DeploySection tab="tests" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ONE_ENV} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    click(byId('structure-tests-button'));
    // createTodo is invoked synchronously inside the click handler (before its
    // first await), so its args are captured without awaiting the promise.
    click(byId('structure-tests-create'));
    expect(mockCreateTodo).toHaveBeenCalled();
    const arg = mockCreateTodo.mock.calls[0][0];
    expect(arg).toMatchObject({ projectId: 'p1', title: 'Find and structure existing tests' });
    // The workspace picks the project's ticket list; this client never has to know it.
    expect(arg).not.toHaveProperty('channelId');
    expect(arg.description).toMatch(/best-practice/i);
    expect(arg.description).toMatch(/machine-readable/i);
  });

  it('includes the free-text structure when provided', () => {
    act(() => root.render(<MemoryRouter><DeploySection tab="tests" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ONE_ENV} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    click(byId('structure-tests-button'));
    setValue(byId('structure-tests-desc') as HTMLTextAreaElement, 'one *.test.ts per file');
    click(byId('structure-tests-create'));
    expect(mockCreateTodo.mock.calls[0][0].description).toContain('one *.test.ts per file');
  });

  it('deep-links to the created task instead of telling the user to go hunt for it', async () => {
    act(() => root.render(<MemoryRouter><DeploySection tab="tests" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ONE_ENV} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    click(byId('structure-tests-button'));
    click(byId('structure-tests-create'));
    // createTodo resolves to 'todo_1' a microtask later; drain the microtask queue
    // (async act deadlocks in this createRoot harness) so the setStructureTaskId
    // re-render flushes, then assert on the deep link.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const link = byId('structure-tests-link') as HTMLAnchorElement;
    expect(link).toBeTruthy();
    expect(link.getAttribute('href')).toBe('/server/s1/channel/chan_todo?todo=todo_1');
  });

  it('opens the created task at once, ready to assign', async () => {
    mockRequestViewTask.mockClear();
    act(() => root.render(<MemoryRouter><DeploySection tab="tests" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ONE_ENV} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    click(byId('structure-tests-button'));
    click(byId('structure-tests-create'));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(mockRequestViewTask).toHaveBeenCalledTimes(1);
    expect(mockRequestViewTask).toHaveBeenCalledWith('todo_1');
  });

  it('files the ticket even when this client holds no ticket list for the project', () => {
    // The reported bug: the button was disabled with "This project has no todo
    // channel to file the task in" whenever this client's channel store lacked
    // the list, though the workspace had it.
    channelsRef.current = [{ id: 'chan_chat', type: 'chat' }];
    act(() => root.render(<MemoryRouter><DeploySection tab="tests" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={ONE_ENV} onChange={vi.fn()} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    const btn = byId('structure-tests-button') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(container.textContent).not.toMatch(/todo channel/i);
    click(btn);
    click(byId('structure-tests-create'));
    expect(mockCreateTodo).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1' }));
  });
});

/**
 * The `onDeploySuccess` control. It replaced a checkbox that bundled promoting
 * tasks with closing their jobs, and it is also what decides whether the public
 * feedback board may name this environment — so the copy must say so.
 */
describe('DeploySection — on-successful-deploy action', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = (environments: DeployEnvironment[], onChange = vi.fn()) => {
    act(() => root.render(<MemoryRouter><DeploySection tab="environments" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={environments} onChange={onChange} audits={[]} onAuditsChange={vi.fn()} /></MemoryRouter>));
    return onChange;
  };
  const select = () => container.querySelector<HTMLSelectElement>('[data-testid="deploy-on-success"]')!;
  const text = () => container.textContent ?? '';

  const ENV = (over: Partial<DeployEnvironment> = {}): DeployEnvironment =>
    ({ id: 'e1', name: 'prod', branch: 'main', command: 'deploy', onDeploySuccess: 'none', ...over }) as DeployEnvironment;

  it('offers exactly the three actions', () => {
    render([ENV()]);
    expect([...select().options].map((o) => o.value)).toEqual(['none', 'promote', 'promote_and_close']);
  });

  it('reflects the stored action', () => {
    render([ENV({ onDeploySuccess: 'promote' })]);
    expect(select().value).toBe('promote');
  });

  it('renders a legacy `autoUpdateStatus: true` env as promote_and_close', () => {
    // An un-migrated config must not silently display as "Do nothing".
    render([{ id: 'e1', name: 'prod', branch: 'main', command: 'deploy', autoUpdateStatus: true } as unknown as DeployEnvironment]);
    expect(select().value).toBe('promote_and_close');
  });

  it('patches the environment when a new action is chosen', () => {
    const onChange = render([ENV()]);
    const el = select();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(el, 'promote');
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ id: 'e1', onDeploySuccess: 'promote' })]);
  });

  it('promises the public board will NOT show the env when the action is none', () => {
    render([ENV({ onDeploySuccess: 'none' })]);
    expect(text()).toContain('never shows');
    expect(text()).toContain('Deployed → prod');
  });

  it('promises the public board WILL show the env once it promotes', () => {
    render([ENV({ onDeploySuccess: 'promote' })]);
    expect(text()).toContain('The widget shows');
    expect(text()).toContain('Deployed → prod');
  });

  it('says jobs stay open for `promote`, and are closed for `promote_and_close`', () => {
    render([ENV({ onDeploySuccess: 'promote' })]);
    expect(text()).toContain('Their jobs stay open.');
    expect(text()).not.toContain('closed automatically');

    act(() => root.unmount());
    root = createRoot(container);
    render([ENV({ onDeploySuccess: 'promote_and_close' })]);
    expect(text()).toContain('closed automatically');
    expect(text()).not.toContain('Their jobs stay open.');
  });

  it('explains no promotion at all when the action is none', () => {
    render([ENV({ onDeploySuccess: 'none' })]);
    expect(text()).not.toContain('are promoted to');
  });
});

/**
 * The Audits card: the agent reviews a deploy runs between its tests and its
 * command. Controlled like the environments — every edit goes up through
 * `onAuditsChange`, and the page's Save bar commits them with the environments.
 */
// Audits are their own tab since b2c8cff01 (Settings › Deploy › Audits).
describe('DeploySection — audits', () => {
  let container: HTMLDivElement;
  let root: Root;
  let audits: DeployAudit[];
  const onAuditsChange = vi.fn((next: DeployAudit[]) => { audits = next; });
  const renderIt = (environments: DeployEnvironment[] = ENVS) =>
    act(() => root.render(
      <MemoryRouter>
        <DeploySection tab="audits" onTabChange={vi.fn()} projectId="p1" serverId="s1" environments={environments} onChange={vi.fn()} audits={audits} onAuditsChange={onAuditsChange} />
      </MemoryRouter>,
    ));
  const byId = (id: string) => (container.querySelector(`[data-testid="${id}"]`) ?? document.body.querySelector(`[data-testid="${id}"]`)) as HTMLElement;
  const detail = () => byId('deploy-audit-detail');

  beforeEach(() => {
    audits = [];
    onAuditsChange.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const addKind = (kind: string) => {
    click(byId('add-deploy-audit'));
    // The menu is a portal on document.body, never inside the rail.
    const item = document.body.querySelector(`[data-testid="add-deploy-audit-${kind}"]`) as HTMLElement;
    expect(container.contains(item)).toBe(false);
    click(item);
    renderIt();
  };

  it('offers every kind, and a Security audit starts from its preset', () => {
    renderIt();
    click(byId('add-deploy-audit'));
    expect([...document.body.querySelectorAll('[data-testid^="add-deploy-audit-"]')].map((n) => n.getAttribute('data-testid')))
      .toEqual(['add-deploy-audit-security', 'add-deploy-audit-compliance', 'add-deploy-audit-performance', 'add-deploy-audit-refactoring', 'add-deploy-audit-custom']);
    click(byId('add-deploy-audit'));

    addKind('security');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      kind: 'security',
      name: 'Security',
      instructions: deployAuditPreset('security').instructions,
      skillUrl: 'https://github.com/cloudflare/security-audit-skill',
      blockAt: 'high',
      scope: 'changes',
      enabled: true,
    });
    expect((byId('deploy-audit-name') as HTMLInputElement).value).toBe('Security');
    expect((byId('deploy-audit-instructions') as HTMLTextAreaElement).value).toBe(deployAuditPreset('security').instructions);
    expect((byId('deploy-audit-skill-url') as HTMLInputElement).value).toBe('https://github.com/cloudflare/security-audit-skill');
    expect((byId('deploy-audit-block-at') as HTMLSelectElement).value).toBe('high');
  });

  it('edits every field of the selected audit', () => {
    renderIt();
    addKind('performance');
    const id = audits[0].id;
    setValue(byId('deploy-audit-name') as HTMLInputElement, 'Perf');
    renderIt();
    setValue(byId('deploy-audit-instructions') as HTMLTextAreaElement, 'Find N+1 queries.');
    renderIt();
    setValue(byId('deploy-audit-skill-url') as HTMLInputElement, 'https://github.com/acme/perf-skill');
    renderIt();
    setValue(byId('deploy-audit-skill-name') as HTMLInputElement, 'n-plus-one');
    renderIt();
    const pick = (testId: string, value: string) => {
      const el = byId(testId) as HTMLSelectElement;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      renderIt();
    };
    pick('deploy-audit-scope', 'project');
    pick('deploy-audit-block-at', 'medium');
    click([...byId('deploy-audit-envs').querySelectorAll('button')].find((b) => b.textContent === 'production')!);
    renderIt();
    // "Run by default" by name: a blocking audit also has "Fix what it blocks" (ff2cf8e2f).
    click(detail().querySelector('[role="switch"][aria-label="Run by default"]')!);
    renderIt();

    expect(audits).toEqual([{
      id,
      name: 'Perf',
      kind: 'performance',
      instructions: 'Find N+1 queries.',
      skillUrl: 'https://github.com/acme/perf-skill',
      skillName: 'n-plus-one',
      scope: 'project',
      blockAt: 'medium',
      environmentIds: ['denv_prod'],
      enabled: false,
    }]);

    // Report only, and back to every environment.
    pick('deploy-audit-block-at', '');
    click([...byId('deploy-audit-envs').querySelectorAll('button')].find((b) => b.textContent === 'All')!);
    renderIt();
    expect(audits[0].blockAt).toBeNull();
    expect(audits[0].environmentIds).toBeUndefined();
  });

  it('shows what the workspace would drop, and removes an audit', () => {
    audits = [{ id: 'daud_1', name: '', kind: 'custom', instructions: '', skillUrl: 'git@github.com:a/b', scope: 'changes', blockAt: null, enabled: true }];
    renderIt();
    expect(detail().textContent).toContain('Needs a name.');
    expect(detail().textContent).toContain('Not an https git URL');
    expect(byId('deploy-audit-skill-url').getAttribute('aria-invalid')).toBe('true');

    audits = [{ ...audits[0], name: 'A11y', skillUrl: undefined }];
    renderIt();
    expect(detail().textContent).toContain('empty audits aren’t saved');

    click(byId('deploy-audit-remove'));
    expect(audits).toEqual([]);
  });

  it('cannot add an audit without an environment to run it for', () => {
    renderIt([]);
    expect((byId('add-deploy-audit') as HTMLButtonElement).disabled).toBe(true);
    expect(byId('deploy-audits-need-env').textContent).toContain('Add an environment first.');
  });
});
