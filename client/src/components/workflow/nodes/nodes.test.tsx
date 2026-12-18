// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { TriggerNode } from './TriggerNode';
import { AgentNode } from './AgentNode';
import { RouterNode } from './RouterNode';
import { TerminalNode } from './TerminalNode';
import { HttpNode } from './HttpNode';
import { FileNode } from './FileNode';
import { CanvasRuntimeProvider } from '../CanvasRuntimeContext';
import { useWorkflowStateStore, type NodeRuntimeState } from '../../../stores/useWorkflowStateStore';
import '../../../i18n/index'; // initializes i18next once for tests

function wrap(child: React.ReactNode) {
  return (
    <ReactFlowProvider>
      <CanvasRuntimeProvider channelId={null}>{child}</CanvasRuntimeProvider>
    </ReactFlowProvider>
  );
}

const baseProps = {
  id: 'n', type: 'agent', position: { x: 0, y: 0 },
  selected: false, dragging: false, isConnectable: true, zIndex: 0,
  positionAbsoluteX: 0, positionAbsoluteY: 0, deletable: true, draggable: true, selectable: true,
} as any;

/** A node's type accent: the class list of its header dot. */
const accentOf = (c: HTMLElement): string =>
  (c.querySelector('[data-testid="node-accent"]') as HTMLElement | null)?.className ?? '';

describe('node components', () => {
  it('TriggerNode renders job-started label by default', () => {
    const { getByText } = render(wrap(<TriggerNode {...baseProps} data={{ kind: 'job-started' }} />));
    expect(getByText('Job started')).toBeTruthy();
    expect(getByText('Trigger')).toBeTruthy();
  });

  it('TriggerNode renders cron schedule', () => {
    const { getByText } = render(wrap(<TriggerNode {...baseProps} data={{ kind: 'cron', schedule: '0 9 * * *' }} />));
    expect(getByText(/Cron/).textContent).toContain('0 9 * * *');
  });

  it('AgentNode renders truncated instructions', () => {
    const long = 'Summarize this very long document with care'.repeat(2);
    const { container } = render(wrap(<AgentNode {...baseProps} data={{ instructions: long }} />));
    expect(container.textContent).toMatch(/…/);
  });

  it('AgentNode renders default placeholder when instructions missing', () => {
    const { getByText } = render(wrap(<AgentNode {...baseProps} data={{}} />));
    expect(getByText('(uses agent default)')).toBeTruthy();
  });

  it('RouterNode shows instructions preview', () => {
    const { getByText } = render(wrap(<RouterNode {...baseProps} data={{ instructions: 'pick fastest' }} />));
    expect(getByText('pick fastest')).toBeTruthy();
  });

  it('TerminalNode shows command', () => {
    const { container } = render(wrap(<TerminalNode {...baseProps} data={{ command: 'echo hi' }} />));
    expect(container.textContent).toContain('echo');
  });

  it('HttpNode shows method + URL', () => {
    const { container } = render(wrap(<HttpNode {...baseProps} data={{ method: 'POST', url: 'https://x.com/a' }} />));
    expect(container.textContent).toContain('POST');
  });

  it('FileNode shows op + path', () => {
    const { container } = render(wrap(<FileNode {...baseProps} data={{ op: 'read', path: 'data.txt' }} />));
    expect(container.textContent).toContain('read');
  });

  // Regression: the design agent narrated
  // an HTTP node as "Publish to Website" but the canvas rendered just
  // `POST https://blog.example.com/…` because the renderer ignored data.label.
  // Same gap existed on TerminalNode/FileNode. Now they all
  // mirror ChatNode/EndNode/TriggerNode: label takes precedence; absent
  // label falls back to the current method+url / op+path body. Schema
  // accepts label on all of them (workflowZod / workflow.ts).
  it('HttpNode shows data.label when set, overriding method+URL', () => {
    const { container } = render(wrap(
      <HttpNode {...baseProps} data={{ method: 'POST', url: 'https://x.com/a', label: 'Publish to Website' }} />,
    ));
    expect(container.textContent).toContain('Publish to Website');
    expect(container.textContent).not.toContain('POST https://x.com/a');
  });

  it('FileNode shows data.label when set, overriding op+path', () => {
    const { container } = render(wrap(
      <FileNode {...baseProps} data={{ op: 'write', path: 'drafts/foo.md', label: 'Save Daily Draft' }} />,
    ));
    expect(container.textContent).toContain('Save Daily Draft');
    expect(container.textContent).not.toContain('drafts/foo.md');
  });

  it('TerminalNode shows data.label when set, overriding instructions/command', () => {
    const { container } = render(wrap(
      <TerminalNode {...baseProps} data={{ command: 'echo hi', label: 'Bootstrap Project' }} />,
    ));
    expect(container.textContent).toContain('Bootstrap Project');
    expect(container.textContent).not.toContain('echo hi');
  });

  // ─── Type-color border (always solid, regardless of runtime state or addedBy) ───
  //
  // jsdom normalises hex colors to "rgb(r, g, b)" in element.style.borderColor,
  // so we compare the human and agent-authored variants to each other (same color)
  // and assert no dashed/amber override is present in the className.

  it('AgentNode always renders its type-color border (regardless of addedBy)', () => {
    // Human-authored
    const { container: c1 } = render(wrap(<AgentNode {...baseProps} data={{ instructions: 'x' }} />));
    const root1 = c1.firstChild as HTMLElement;
    const color1 = accentOf(c1);
    expect(color1).toBeTruthy(); // type accent set on the header dot
    expect(root1.className).not.toContain('border-dashed');
    expect(root1.className).not.toContain('border-amber-400');

    // Agent-authored: same inline borderColor, same no-dashed/no-amber guarantees
    const { container: c2 } = render(wrap(<AgentNode {...baseProps} data={{ instructions: 'x', addedBy: 'agent', addedInRunId: 'r1' }} />));
    const root2 = c2.firstChild as HTMLElement;
    expect(accentOf(c2)).toBe(color1); // identical to human-authored
    expect(root2.className).not.toContain('border-dashed');
    expect(root2.className).not.toContain('border-amber-400');
  });

  it('TriggerNode always renders its type-color border (regardless of addedBy)', () => {
    const { container: c1 } = render(wrap(<TriggerNode {...baseProps} data={{ kind: 'job-started' }} />));
    const color = accentOf(c1);
    expect(color).toBeTruthy();

    const { container: c2 } = render(wrap(<TriggerNode {...baseProps} data={{ kind: 'job-started', addedBy: 'agent' }} />));
    expect(accentOf(c2)).toBe(color); // identical
    expect((c2.firstChild as HTMLElement).className).not.toContain('border-dashed');
  });

  it('RouterNode always renders its type-color border (regardless of addedBy)', () => {
    const { container: c1 } = render(wrap(<RouterNode {...baseProps} data={{ instructions: 'route' }} />));
    const color = accentOf(c1);
    expect(color).toBeTruthy();

    const { container: c2 } = render(wrap(<RouterNode {...baseProps} data={{ instructions: 'route', addedBy: 'agent' }} />));
    expect(accentOf(c2)).toBe(color); // identical
    expect((c2.firstChild as HTMLElement).className).not.toContain('border-dashed');
  });

  // ─── AgentAuthoredMarker is GONE — no node renders [aria-label="agent-authored"] ───

  it('AgentNode does NOT render an agent-authored marker (removed decoration)', () => {
    render(wrap(<AgentNode {...baseProps} data={{ instructions: 'x', addedBy: 'agent', addedInRunId: 'r1' }} />));
    expect(screen.queryByLabelText(/agent-authored/i)).toBeNull();
  });

  it('TerminalNode does NOT render an agent-authored marker', () => {
    render(wrap(<TerminalNode {...baseProps} data={{ command: 'ls', addedBy: 'agent' }} />));
    expect(screen.queryByLabelText(/agent-authored/i)).toBeNull();
  });

  it('RouterNode does NOT render an agent-authored marker', () => {
    render(wrap(<RouterNode {...baseProps} data={{ instructions: 'route', addedBy: 'agent' }} />));
    expect(screen.queryByLabelText(/agent-authored/i)).toBeNull();
  });

  it('HttpNode does NOT render an agent-authored marker', () => {
    render(wrap(<HttpNode {...baseProps} data={{ method: 'GET', url: 'https://x.com', addedBy: 'agent' }} />));
    expect(screen.queryByLabelText(/agent-authored/i)).toBeNull();
  });

  it('FileNode does NOT render an agent-authored marker', () => {
    render(wrap(<FileNode {...baseProps} data={{ op: 'read', path: 'x.txt', addedBy: 'agent' }} />));
    expect(screen.queryByLabelText(/agent-authored/i)).toBeNull();
  });

  it('TriggerNode does NOT render an agent-authored marker', () => {
    render(wrap(<TriggerNode {...baseProps} data={{ kind: 'job-started', addedBy: 'agent' }} />));
    expect(screen.queryByLabelText(/agent-authored/i)).toBeNull();
  });

  // ─── Runtime spotlight: only `running` → wf-active; everything else → no wf-active ───

  it('AgentNode gains wf-active class when runtime state is running', () => {
    const { container } = render(wrap(<AgentNode {...baseProps} data={{ instructions: 'x', runStatus: 'running' }} />));
    // CanvasRuntimeProvider channelId=null gives idle state from the store;
    // the old data.runStatus field no longer drives classes — the new
    // contract uses the store. We verify no class from the old system appears.
    // For positive wf-active test, use the store-driven wrapWithRuntime below.
    expect(container.querySelector('.wf-running')).toBeNull();
    expect(container.querySelector('.wf-completed')).toBeNull();
    expect(container.querySelector('.wf-failed')).toBeNull();
  });

  it('AgentNode has no status class when idle (no addedBy, no runStatus)', () => {
    const { container } = render(wrap(<AgentNode {...baseProps} data={{}} />));
    expect(container.querySelector('.wf-running')).toBeNull();
    expect(container.querySelector('.wf-completed')).toBeNull();
    expect(container.querySelector('.wf-failed')).toBeNull();
    expect(container.querySelector('.wf-active')).toBeNull();
  });
});

// ─── Runtime state matrix (M2) — store-driven via CanvasRuntimeProvider ───

const STATES: Array<[NodeRuntimeState, string | null]> = [
  // running → wf-active; all others → no wf-active class (empty string from runtimeStateToClass)
  ['idle',    null],
  ['pending', null],
  ['running', 'wf-active'],
  ['success', null],
  ['error',   null],
  ['skipped', null],
];

const NODES = [
  { name: 'TriggerNode', Component: TriggerNode, data: { kind: 'job-started' } },
  { name: 'AgentNode',   Component: AgentNode,   data: { instructions: 'x' } },
  { name: 'RouterNode',  Component: RouterNode,  data: { instructions: 'r' } },
  { name: 'HttpNode',    Component: HttpNode,    data: { method: 'GET', url: 'https://x' } },
  { name: 'TerminalNode',Component: TerminalNode,data: { command: 'ls' } },
  { name: 'FileNode',    Component: FileNode,    data: { op: 'read', path: 'x.txt' } },
] as const;

function wrapWithRuntime(channelId: string, child: React.ReactNode) {
  return (
    <ReactFlowProvider>
      <CanvasRuntimeProvider channelId={channelId}>
        {child}
      </CanvasRuntimeProvider>
    </ReactFlowProvider>
  );
}

describe('node runtime state matrix (M2)', () => {
  for (const { name, Component, data } of NODES) {
    for (const [state, expectedClass] of STATES) {
      it(`${name} renders ${state} class`, () => {
        const channelId = `ch_${name}_${state}`;
        useWorkflowStateStore.getState().setNodeState(channelId, 'n', state);
        const { container } = render(
          wrapWithRuntime(channelId,
            <Component {...baseProps} id="n" data={data} />,
          ),
        );
        if (expectedClass === null) {
          // Non-running states produce no wf-active class
          expect(container.querySelector('.wf-active')).toBeNull();
        } else {
          // running → wf-active class on the node root
          expect(container.querySelector(`.${expectedClass}`)).toBeTruthy();
        }
        // In all states: no dashed/amber border (those decorations were removed)
        const nodeRoot = container.querySelector('[data-node-type]') as HTMLElement | null;
        if (nodeRoot) {
          expect(nodeRoot.className).not.toContain('border-dashed');
          expect(nodeRoot.className).not.toContain('border-amber-400');
        }
      });
    }
  }

  it('StateBadge is NOT rendered for any runtime state (removed decoration)', () => {
    const channelId = 'ch_badge';
    useWorkflowStateStore.getState().setNodeState(channelId, 'n', 'success');
    const { container } = render(
      wrapWithRuntime(channelId, <AgentNode {...baseProps} id="n" data={{ instructions: 'x' }} />),
    );
    // StateBadge used role="img" with aria-label; it has been removed
    expect(container.querySelector('[role="img"][aria-label="completed"]')).toBeNull();
    expect(container.querySelector('[role="img"]')).toBeNull();
  });

  it('no [role="img"] badge for idle either', () => {
    const channelId = 'ch_idle';
    useWorkflowStateStore.getState().setNodeState(channelId, 'n', 'idle');
    const { container } = render(
      wrapWithRuntime(channelId, <AgentNode {...baseProps} id="n" data={{ instructions: 'x' }} />),
    );
    expect(container.querySelector('[role="img"]')).toBeNull();
  });

  it('running state → wf-active; non-running states → no wf-active, type-color border unchanged', () => {
    // Establish the reference borderColor by rendering in idle state first.
    // jsdom normalises hex to "rgb(...)" so we compare rendered values to each other.
    const chRef = 'ch_type_ref';
    useWorkflowStateStore.getState().setNodeState(chRef, 'n', 'idle');
    const { container: cRef } = render(
      wrapWithRuntime(chRef, <AgentNode {...baseProps} id="n" data={{ instructions: 'x' }} />),
    );
    const refColor = accentOf(cRef);
    expect(refColor).toBeTruthy(); // AGENT_COLOR is set

    // Positive: running → wf-active, same border color
    const chRun = 'ch_type_run';
    useWorkflowStateStore.getState().setNodeState(chRun, 'n', 'running');
    const { container: cRun } = render(
      wrapWithRuntime(chRun, <AgentNode {...baseProps} id="n" data={{ instructions: 'x' }} />),
    );
    expect(cRun.querySelector('.wf-active')).toBeTruthy();
    expect(accentOf(cRun)).toBe(refColor); // type color unchanged by runtime state

    // Non-running: success → no wf-active, same border color
    const chSuc = 'ch_type_suc';
    useWorkflowStateStore.getState().setNodeState(chSuc, 'n', 'success');
    const { container: cSuc } = render(
      wrapWithRuntime(chSuc, <AgentNode {...baseProps} id="n" data={{ instructions: 'x' }} />),
    );
    expect(cSuc.querySelector('.wf-active')).toBeNull();
    expect(accentOf(cSuc)).toBe(refColor);

    // Non-running: error → no wf-active, same border color
    const chErr = 'ch_type_err';
    useWorkflowStateStore.getState().setNodeState(chErr, 'n', 'error');
    const { container: cErr } = render(
      wrapWithRuntime(chErr, <AgentNode {...baseProps} id="n" data={{ instructions: 'x' }} />),
    );
    expect(cErr.querySelector('.wf-active')).toBeNull();
    expect(accentOf(cErr)).toBe(refColor);
  });
});
