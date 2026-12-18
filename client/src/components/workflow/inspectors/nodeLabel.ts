import { type WorkflowNode, shortIdFromNodeId } from '@runhq/server-protocol';

/**
 * Display label for a node — the type name plus the node's 6-char short id
 * (e.g. `Terminal #4BE2KL`). The short id disambiguates outgoing-path lists in
 * a router where several edges target nodes of the same type.
 *
 * Lives in its own module (rather than `NodeInspector.tsx`) so the inspector
 * scaffolding can consume it without creating a `NodeInspector → typed
 * inspectors → scaffolding → NodeInspector` import cycle.
 *
 * `(n as any).type` allows the function to handle legacy persisted node types
 * ('agent', 'router') that have been removed from the WorkflowNode union but
 * may still appear in saved workflow JSON until data is migrated.
 */
export function labelForNode(n: WorkflowNode): string {
  return `${typeLabel((n as any).type as string)} #${shortIdFromNodeId(n.id)}`;
}

function typeLabel(t: string): string {
  switch (t) {
    case 'trigger':  return 'Trigger';
    case 'terminal': return 'Terminal';
    case 'http':     return 'HTTP';
    case 'file':     return 'File';
    case 'end':      return 'End';
    case 'chat':     return 'Chat';
    case 'worktree': return 'Worktree';
    case 'live-coder': return 'Live coder';
    // Legacy types removed from the protocol union — persisted workflows may
    // still contain these; display them with their original names.
    case 'agent':    return 'Agent';
    case 'router':   return 'Router';
    default:         return t ?? 'Node';
  }
}
