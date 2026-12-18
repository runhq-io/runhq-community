// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { WorkflowNode, WorkflowDefinition } from '@runhq/server-protocol';
import { TerminalInspector } from './TerminalInspector.js';

afterEach(() => {
  cleanup();
  delete (window as any).server;
});

beforeEach(() => {
  vi.clearAllMocks();
  (window as any).server = {
    files: {
      listDir: vi.fn(async () => ({ success: true, files: [] })),
    },
  };
});

type TerminalNode = Extract<WorkflowNode, { type: 'terminal' }>;

function makeNode(overrides: Partial<TerminalNode['data']> = {}): TerminalNode {
  return {
    id: 'n1',
    type: 'terminal',
    position: { x: 0, y: 0 },
    data: { command: 'echo hello', ...overrides },
  };
}

function makeTerminalNode(id: string, terminalId: string): Extract<WorkflowNode, { type: 'terminal' }> {
  return { id, type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'noop', terminalId } };
}

const emptyDef = (node: TerminalNode): WorkflowDefinition => ({ nodes: [node], edges: [] });

function renderInspector(
  node: TerminalNode,
  def: WorkflowDefinition,
  allNodes: WorkflowNode[] = [],
) {
  const onChange = vi.fn();
  render(
    <TerminalInspector
      node={node}
      def={def}
      onChange={onChange}
      allNodes={allNodes}
    />,
  );
  return { onChange };
}

describe('TerminalInspector', () => {
  it('renders the dual-mode Command + Instructions fields (no legacy Run-in/Timeout)', () => {
    const node = makeNode({ terminalId: 'terminal_1', cwd: '/home/runner' });
    renderInspector(node, emptyDef(node));

    // removed legacy fields
    expect(screen.queryByText(/chat terminal/i)).toBeNull();
    expect(screen.queryByText(/spawn/i)).toBeNull();
    expect(screen.queryByLabelText(/timeout/i)).toBeNull();

    // present fields — Command (deterministic) and Instructions (agent loop) coexist
    expect(screen.getByLabelText(/^command$/i)).toBeTruthy();
    expect(screen.getByLabelText(/instructions/i)).toBeTruthy();
    expect(screen.getByLabelText(/terminal id/i)).toBeTruthy();
    expect(screen.getByLabelText(/working directory/i)).toBeTruthy();
  });

  it('defaults terminalId to terminal_1 for a fresh workflow', async () => {
    const node = makeNode(); // no terminalId
    const { onChange } = renderInspector(node, emptyDef(node));
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ terminalId: 'terminal_1' }) }),
      );
    });
  });

  it('defaults to terminal_2 when terminal_1 is in use by another node', async () => {
    const node = makeNode(); // no terminalId
    const other = makeTerminalNode('other', 'terminal_1');
    const def: WorkflowDefinition = { nodes: [node, other], edges: [] };
    const { onChange } = renderInspector(node, def, [other]);
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ terminalId: 'terminal_2' }) }),
      );
    });
  });

  it('fills the smallest gap (terminal_1, terminal_3 → terminal_2)', async () => {
    const node = makeNode(); // no terminalId
    const a = makeTerminalNode('a', 'terminal_1');
    const b = makeTerminalNode('b', 'terminal_3');
    const def: WorkflowDefinition = { nodes: [node, a, b], edges: [] };
    const { onChange } = renderInspector(node, def, [a, b]);
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ terminalId: 'terminal_2' }) }),
      );
    });
  });

  it('typing in Terminal ID updates node data', () => {
    const node = makeNode({ terminalId: 'terminal_1', cwd: '/home/runner' });
    const { onChange } = renderInspector(node, emptyDef(node));
    const idInput = screen.getByLabelText(/terminal id/i) as HTMLInputElement;
    fireEvent.change(idInput, { target: { value: 'tests' } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ terminalId: 'tests' }) }),
    );
  });

  it('does not auto-fill cwd on mount — the user picks or types it', async () => {
    const node = makeNode({ terminalId: 'terminal_1' }); // no cwd, terminalId already set
    const { onChange } = renderInspector(node, emptyDef(node));
    // Give any pending effects a tick to run, then assert no cwd was ever set.
    await new Promise((r) => setTimeout(r, 20));
    const cwdSet = onChange.mock.calls.some(([n]) => (n as TerminalNode).data.cwd !== undefined);
    expect(cwdSet).toBe(false);
  });

  it('renders the folder-picker button next to the cwd input', () => {
    const node = makeNode({ terminalId: 'terminal_1', cwd: '/some/path' });
    renderInspector(node, emptyDef(node));
    expect(screen.getByRole('button', { name: /folder/i })).toBeTruthy();
  });

  it('clicking the folder-picker button opens the modal dialog', () => {
    const node = makeNode({ terminalId: 'terminal_1', cwd: '/some/path' });
    renderInspector(node, emptyDef(node));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /folder/i }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('renders the Instructions field and updates node data on input', () => {
    const node = makeNode({ terminalId: 'terminal_1', cwd: '/home/runner' });
    const { onChange } = renderInspector(node, emptyDef(node));
    const instructionsInput = screen.getByLabelText(/instructions/i) as HTMLTextAreaElement;
    expect(instructionsInput).toBeTruthy();
    fireEvent.change(instructionsInput, { target: { value: 'check the build' } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ instructions: 'check the build' }) }),
    );
  });

  it('shows the Agent loop badge when instructions is set and Command is blank', () => {
    const node = makeNode({ terminalId: 'terminal_1', cwd: '/home/runner', command: '', instructions: 'check the build' });
    renderInspector(node, emptyDef(node));
    expect(screen.getByText(/agent loop/i)).toBeTruthy();
  });

  it('does not show the Agent loop badge when instructions is empty', () => {
    const node = makeNode({ terminalId: 'terminal_1', cwd: '/home/runner', command: '' });
    renderInspector(node, emptyDef(node));
    expect(screen.queryByText(/agent loop/i)).toBeNull();
  });

  it('shows the Agent loop badge AND a "runs first" tag on Command when both are set', () => {
    // With both set, terminal executor writes Command to the PTY first and
    // then enters the agent loop with the supplied instructions — see
    // server/src/workflow/executors/terminal.ts. The UI reflects that with
    // both badges visible.
    const node = makeNode({
      terminalId: 'terminal_1',
      cwd: '/home/runner',
      command: 'claude',
      instructions: 'wait until claude is ready, then keep iterating',
    });
    renderInspector(node, emptyDef(node));
    expect(screen.getByText(/^Agent loop$/i)).toBeTruthy();
    expect(screen.getByText(/^runs first$/i)).toBeTruthy();
  });
});

/**
 * `liveCoder.kind` tells the engine which CLI a Terminal command launches. It decides
 * (a) whether the launch is skipped because that coder is already running in the PTY,
 * and (b) whether `{{$coder.sessionId}}` — the session a restarted codex resumes — is
 * resolved at all. It was previously settable only by a template or a migration, so a
 * user who rewrote a command to launch a different CLI silently got neither.
 */
/** Presets live behind a collapsed "Presets & variables" disclosure — open them all. */
function openPresets() {
  for (const b of screen.getAllByRole('button', { name: /Presets & variables/ })) fireEvent.click(b);
}

describe('TerminalInspector — Coder', () => {
  it('shows None when the command is a plain shell command', () => {
    const node = makeNode({ command: 'npm test' });
    renderInspector(node, emptyDef(node));
    expect((screen.getByLabelText('Coder') as HTMLSelectElement).value).toBe('');
  });

  it('reflects the tag a coder template shipped with', () => {
    const node = makeNode({ command: 'codex ...', liveCoder: { kind: 'codex' } });
    renderInspector(node, emptyDef(node));
    expect((screen.getByLabelText('Coder') as HTMLSelectElement).value).toBe('codex');
  });

  it('lets the user retag a node whose command they changed to a different CLI', () => {
    const node = makeNode({ command: 'codex --sandbox danger-full-access', liveCoder: { kind: 'claude' } });
    const { onChange } = renderInspector(node, emptyDef(node));
    fireEvent.change(screen.getByLabelText('Coder'), { target: { value: 'codex' } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ liveCoder: { kind: 'codex' } }) }),
    );
  });

  it('clears the tag back to a plain command', () => {
    const node = makeNode({ command: 'npm test', liveCoder: { kind: 'codex' } });
    const { onChange } = renderInspector(node, emptyDef(node));
    fireEvent.change(screen.getByLabelText('Coder'), { target: { value: '' } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ liveCoder: undefined }) }),
    );
  });

  it('picking the codex preset sets BOTH the command and the coder tag', () => {
    // The codex preset references {{$coder.sessionId}}, which the engine only resolves
    // for a node tagged codex — untagged, the command would die at launch.
    const node = makeNode({ command: '' });
    const { onChange } = renderInspector(node, emptyDef(node));
    openPresets();
    fireEvent.click(screen.getByRole('button', { name: '+ codex' }));

    const data = onChange.mock.calls.at(-1)![0].data;
    expect(data.command).toContain('{{$coder.sessionId}}');
    expect(data.command).toContain('codex resume "$S"');
    expect(data.liveCoder).toEqual({ kind: 'codex' });
  });

  it('picking the claude preset tags it claude', () => {
    const node = makeNode({ command: '' });
    const { onChange } = renderInspector(node, emptyDef(node));
    openPresets();
    fireEvent.click(screen.getByRole('button', { name: '+ claude' }));

    const data = onChange.mock.calls.at(-1)![0].data;
    expect(data.command).toContain('--name task:{{$job.taskId}}');
    expect(data.liveCoder).toEqual({ kind: 'claude' });
  });
});
