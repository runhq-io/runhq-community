// @vitest-environment jsdom
/**
 * The New Task form keeps what was typed across a reload (localStorage, synced
 * to the workspace server — see stores/formDraftSync.ts), drops it once the
 * task is created, and keeps it when the create could not reach the server.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { useAuthStore, useConnectionStore } from '@runhq/ui';
import type { FormDraftRecord } from '@runhq/server-protocol';

const rows = new Map<string, FormDraftRecord>();
vi.mock('../api/formDrafts', () => ({
  getFormDraft: vi.fn(async (kind: string) => rows.get(kind) ?? null),
  putFormDraft: vi.fn(async (kind: string, record: FormDraftRecord) => {
    const prev = rows.get(kind);
    if (!prev || record.updatedAt >= prev.updatedAt) rows.set(kind, record);
    return rows.get(kind);
  }),
}));

import { CreateTodoPanel } from './CreateTodoPanel';
import { readFormDraft, resetFormDraftSyncForTest } from '../stores/formDraftSync';

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  localStorage.clear();
  rows.clear();
  resetFormDraftSyncForTest();
  useConnectionStore.setState({ serverId: 'ws_1', connected: true });
  useAuthStore.setState({ user: { id: 'user_1' } as any });
});

afterEach(() => {
  cleanup();
  useConnectionStore.setState({ serverId: null, connected: false });
});

function renderPanel(props: Partial<React.ComponentProps<typeof CreateTodoPanel>> = {}) {
  const onCreate = vi.fn(async () => true);
  render(<CreateTodoPanel onClose={vi.fn()} onCreate={onCreate} {...props} />);
  return {
    onCreate,
    title: screen.getByPlaceholderText('Title (optional)') as HTMLInputElement,
    description: screen.getByPlaceholderText('Add a description…') as HTMLTextAreaElement,
  };
}

/** A page reload: the panel goes away and a fresh one mounts. */
function reload(props: Partial<React.ComponentProps<typeof CreateTodoPanel>> = {}) {
  cleanup();
  resetFormDraftSyncForTest();
  return renderPanel(props);
}

describe('CreateTodoPanel — the unsent task survives a reload', () => {
  it('brings back the title, description and visibility', async () => {
    const first = renderPanel();
    await settle();
    fireEvent.change(first.title, { target: { value: 'Banner shows wrong error' } });
    fireEvent.change(first.description, { target: { value: 'detect offline and say so' } });
    fireEvent.click(screen.getByTitle('Visible on the public project page'));

    const after = reload();
    expect(after.title.value).toBe('Banner shows wrong error');
    expect(after.description.value).toBe('detect offline and say so');
    expect(screen.getByTitle('Visible on the public project page').className).toContain('emerald');
  });

  it('opens pre-filled text instead of the draft, and leaves the draft alone until edited', async () => {
    const first = renderPanel();
    await settle();
    fireEvent.change(first.description, { target: { value: 'my unsent task' } });

    const prefilled = reload({ initialDescription: 'selected text' });
    await settle();
    expect(prefilled.description.value).toBe('selected text');
    expect(JSON.parse(readFormDraft('todo')!).description).toBe('my unsent task');

    fireEvent.change(prefilled.description, { target: { value: 'selected text, edited' } });
    expect(JSON.parse(readFormDraft('todo')!).description).toBe('selected text, edited');
  });

  it('creating a pre-filled task the person never edited leaves their saved draft alone', async () => {
    const first = renderPanel();
    await settle();
    fireEvent.change(first.description, { target: { value: 'my unsent task' } });

    reload({ initialDescription: 'selected text' });
    await settle();
    await act(async () => { fireEvent.click(screen.getByText('Create task')); });
    await settle();
    expect(JSON.parse(readFormDraft('todo')!).description).toBe('my unsent task');
  });

  it('a draft belongs to its project: another project opens empty and leaves it alone', async () => {
    const first = renderPanel({ projectId: 'proj-a' });
    await settle();
    fireEvent.change(first.description, { target: { value: 'for project A' } });

    const inB = reload({ projectId: 'proj-b' });
    await settle();
    expect(inB.description.value).toBe('');
    // Untouched, then a task created in B from its own (pre-filled) text.
    expect(JSON.parse(readFormDraft('todo')!).description).toBe('for project A');

    const backInA = reload({ projectId: 'proj-a' });
    expect(backInA.description.value).toBe('for project A');
  });

  it('starts empty once the task was created', async () => {
    const first = renderPanel();
    await settle();
    fireEvent.change(first.description, { target: { value: 'ship it' } });
    await act(async () => { fireEvent.click(screen.getByText('Create task')); });
    await settle();
    expect(first.onCreate).toHaveBeenCalledTimes(1);
    expect(readFormDraft('todo')).toBeNull();
    expect(rows.get('todo')?.draft).toBeNull();

    const after = reload();
    expect(after.description.value).toBe('');
  });

  it('keeps the form and the draft when the task could not be created', async () => {
    const onCreate = vi.fn(async () => false);
    const first = renderPanel({ onCreate });
    await settle();
    fireEvent.change(first.description, { target: { value: 'created while offline' } });
    await act(async () => { fireEvent.click(screen.getByText('Create task')); });
    // "job" is the app's one noun for this since 839c1ede7.
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn’t create the job/);
    expect(first.description.value).toBe('created while offline');

    const after = reload();
    expect(after.description.value).toBe('created while offline');
  });

  it('adopts a later draft the server holds while the form is untouched', async () => {
    rows.set('todo', {
      draft: JSON.stringify({ title: 'from the phone', description: '', attachments: [] }),
      updatedAt: Date.now() + 1000,
    });
    const panel = renderPanel();
    await settle();
    expect(panel.title.value).toBe('from the phone');
  });
});
