import { shortIdFromNodeId } from '@runhq/server-protocol';
import { nodeDotClass } from '../nodes/nodeStyles';

interface Props {
  /** Human title shown in semibold (e.g. `Agent step`, `HTTP request`). */
  title: string;
  /** Full node id; the suffix is rendered as `#XXXXXX` to disambiguate. */
  nodeId: string;
  /** The node's type, for its accent dot (matches the canvas). */
  type?: string;
}

/**
 * Header for each inspector pane: the type's accent dot (as on the canvas),
 * the title, and the node's 6-char short id so an author tweaking one of
 * several same-type nodes can confirm which one is selected.
 */
export function InspectorTitle({ title, nodeId, type }: Props) {
  return (
    <h3 className="flex min-h-8 items-center gap-2 pr-8 text-[15px] font-semibold text-slate-100">
      {type && <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${nodeDotClass(type)}`} />}
      <span>{title}</span>
      <span className="font-mono text-[11px] font-normal text-slate-500">#{shortIdFromNodeId(nodeId)}</span>
    </h3>
  );
}
