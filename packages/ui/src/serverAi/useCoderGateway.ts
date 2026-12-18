import type { CoderGatewayInput, CoderGatewayView } from '@runhq/server-protocol';
import { serverBridge } from '../api/bridge';
import { useWorkspaceResource, type WorkspaceResourceStatus } from './useWorkspaceResource';

export type CoderGatewaySide = 'claude' | 'codex';
export type CoderGatewayBusy = `save:${CoderGatewaySide}` | `remove:${CoderGatewaySide}`;

export interface CoderGatewayHook {
  status: WorkspaceResourceStatus;
  view: CoderGatewayView | null;
  busy: CoderGatewayBusy | null;
  actionError: string | null;
  /** The action `actionError` is about. */
  failedAction: CoderGatewayBusy | null;
  reload(): Promise<void>;
  /** Set one side; a token left out keeps the saved one. */
  save(input: Required<Pick<CoderGatewayInput, 'claude'>> | Required<Pick<CoderGatewayInput, 'codex'>>): Promise<boolean>;
  /** Back to the CLI's own sign-in for that side. */
  remove(side: CoderGatewaySide): Promise<boolean>;
}

/** Project settings › Coder gateway: where the project's Claude Code and Codex send their model calls. */
export function useCoderGateway(projectId: string): CoderGatewayHook {
  const api = serverBridge()?.serverAi;
  const r = useWorkspaceResource<CoderGatewayView, CoderGatewayBusy>(api ? () => api.getCoderGateway(projectId) : null, [projectId]);
  const need = () => {
    const a = serverBridge()?.serverAi;
    if (!a) throw new Error('This server has no coder gateway settings');
    return a;
  };
  const replace = (next: CoderGatewayView) => next;
  return {
    status: r.status,
    view: r.data,
    busy: r.busy,
    actionError: r.actionError,
    failedAction: r.failedAction,
    reload: r.reload,
    save: (input) => {
      const side: CoderGatewaySide = 'claude' in input ? 'claude' : 'codex';
      return r.run(`save:${side}`, () => need().setCoderGateway(projectId, input), replace);
    },
    remove: (side) => r.run(`remove:${side}`, () => need().setCoderGateway(projectId, { [side]: null }), replace),
  };
}
