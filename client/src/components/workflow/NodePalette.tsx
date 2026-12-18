import { type WorkflowNode, makeNodeId } from '@runhq/server-protocol';
import { nodeDotClass } from './nodes/nodeStyles';
import { generateWebhookSecret } from './secrets';

export interface PaletteItem {
  type: WorkflowNode['type'];
  label: string;
  group: 'Triggers' | 'Tools' | 'Logic';
  defaultData: any;
}

// One palette entry per node *type* — the trigger node's three kinds
// (job-started / cron / webhook) are surfaced inside the inspector pane
// instead of as separate palette entries. Listing three "Trigger" cards
// implied they were distinct node types and didn't match the protocol's
// single `type: 'trigger'` discriminant. Authors drop a Trigger and pick
// the kind in its inspector.
export const PALETTE_ITEMS: PaletteItem[] = [
  { type: 'trigger',  label: 'Trigger',     group: 'Triggers', defaultData: { kind: 'job-started' } },
  { type: 'terminal', label: 'Terminal',    group: 'Tools',    defaultData: { command: 'echo' } },
  { type: 'http',     label: 'HTTP',        group: 'Tools',    defaultData: { method: 'GET', url: '' } },
  { type: 'file',     label: 'File',        group: 'Tools',    defaultData: { op: 'read', path: '' } },
  { type: 'chat',     label: 'Chat',        group: 'Logic',    defaultData: { instructions: '' } },
  { type: 'worktree', label: 'Worktree',    group: 'Tools',    defaultData: {} },
  { type: 'live-coder', label: 'Live coder', group: 'Tools',   defaultData: { kind: 'claude', terminalId: 'terminal_1' } },
  { type: 'end',      label: 'End',         group: 'Logic',    defaultData: {} },
];

export const PALETTE_GROUPS: PaletteItem['group'][] = ['Triggers', 'Tools', 'Logic'];

/**
 * Build a fresh WorkflowNode from a palette item. Each call mints a unique id
 * and (for webhook triggers) a fresh cryptographically-random secret token so
 * the resulting node passes server-side Zod validation immediately.
 */
export function makePaletteNode(item: PaletteItem): WorkflowNode {
  const id = makeNodeId(item.type);
  // Triggers default to `job-started` (no secret needed); the inspector
  // mints a fresh secret when the user switches kind to `webhook`. We keep
  // the legacy fallback here in case a caller hands us a webhook palette
  // item directly via tests / external code.
  const data =
    item.type === 'trigger' && item.defaultData?.kind === 'webhook' && !item.defaultData.secretToken
      ? { ...item.defaultData, secretToken: generateWebhookSecret() }
      : item.defaultData;
  return {
    id, type: item.type as any,
    position: { x: 200, y: 200 },
    data,
  } as WorkflowNode;
}

export interface NodePaletteProps {
  onAddNode: (n: WorkflowNode) => void;
  readOnly?: boolean;
}

export function NodePalette({ onAddNode, readOnly }: NodePaletteProps) {
  if (readOnly) return null;
  return (
    <div className="w-48 shrink-0 select-none overflow-y-auto border-r border-slate-700/70 bg-slate-900 px-3 py-4">
      {PALETTE_GROUPS.map(group => (
        <div key={group} className="mb-4">
          <div className="mb-1 px-2 text-xs font-medium text-slate-400">{group}</div>
          {PALETTE_ITEMS.filter(i => i.group === group).map(item => (
            <button
              key={`${item.type}-${item.label}`}
              type="button"
              onClick={() => onAddNode(makePaletteNode(item))}
              className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm text-slate-200 transition-colors hover:bg-slate-800"
            >
              <span className={`h-2 w-2 shrink-0 rounded-full ${nodeDotClass(item.type)}`} />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
