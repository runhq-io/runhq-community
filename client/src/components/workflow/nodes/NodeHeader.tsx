import type { ReactNode } from 'react';
import { shortIdFromNodeId } from '@runhq/server-protocol';
import { nodeDotClass } from './nodeStyles';

interface HeaderProps {
  /** Full node id; the suffix is rendered as `#XXXXXX`. */
  nodeId: string;
  /** Node type (`trigger`, `live-coder` …) — picks the accent dot. */
  type: string;
  /** The type's name, e.g. `Trigger`. */
  label: string;
}

/**
 * Header row shared by every workflow node tile: the type's accent dot and
 * name on the left, the node's short id (`#4BE2KL`) on the right — it tells
 * apart several nodes of one type (a path list would otherwise show several
 * rows labelled just "Terminal").
 */
export function NodeHeader({ nodeId, type, label }: HeaderProps) {
  return (
    <div className="flex items-center gap-1.5 px-3 pt-2 text-xs text-slate-400">
      <span aria-hidden data-testid="node-accent" className={`h-2 w-2 shrink-0 rounded-full ${nodeDotClass(type)}`} />
      <span>{label}</span>
      <span className="ml-auto pl-3 font-mono text-[11px] text-slate-500">#{shortIdFromNodeId(nodeId)}</span>
    </div>
  );
}

interface FrameProps extends HeaderProps {
  selected?: boolean;
  /** `wf-active` while the node executes (nodeRuntimeClass). */
  runtimeClass?: string;
  /** Wider minimum for nodes whose body is a sentence. */
  wide?: boolean;
  children: ReactNode;
}

/**
 * Every node's tile: a neutral card (one look in every theme), the header,
 * then the node's own body and handles. Selection is the accent ring; the
 * executing node's pulse comes from `runtimeClass`.
 */
export function NodeFrame({ nodeId, type, label, selected, runtimeClass, wide, children }: FrameProps) {
  return (
    <div
      data-node-type={type}
      className={`relative rounded-lg border bg-slate-800 text-slate-100 shadow-sm transition-colors ${wide ? 'min-w-[170px]' : 'min-w-[150px]'} ${
        selected ? 'border-blue-300 ring-1 ring-blue-300' : 'border-slate-600 hover:border-slate-500'
      } ${runtimeClass ?? ''}`}
    >
      <NodeHeader nodeId={nodeId} type={type} label={label} />
      {children}
    </div>
  );
}

/** A node's body line. */
export const NODE_BODY = 'block max-w-[240px] truncate px-3 pb-2.5 pt-1 text-sm';
