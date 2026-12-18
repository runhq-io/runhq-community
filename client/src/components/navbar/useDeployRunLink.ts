import { useCallback } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { TOOLS } from '@runhq/ui';
import { DEPLOY_RUN_PARAM } from '@/pages/serverPath';

export interface DeployRunLink {
  /** The deploy the URL names (`?run=`), or null when it names none. */
  linkedRunId: string | null;
  /**
   * Put the open deploy in the URL (null = none), replacing the entry so
   * clicking through deploys doesn't fill Back with them. Undefined while the
   * address is another pane's — the Deploy tab stays mounted, hidden, behind
   * the other tools and must leave their URLs alone.
   */
  setLinkedRunId: ((deployId: string | null) => void) | undefined;
}

/**
 * The Deploy tab's open deploy, as the address bar carries it — so a deploy
 * can be shared by its URL and a reload reopens it.
 */
export function useDeployRunLink(projectId: string): DeployRunLink {
  const [searchParams, setSearchParams] = useSearchParams();
  const { pathname } = useLocation();
  const addressed = pathname.endsWith(`/project/${projectId}/${TOOLS.deploy.segment}`);
  const setLinkedRunId = useCallback((deployId: string | null) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (deployId) next.set(DEPLOY_RUN_PARAM, deployId);
        else next.delete(DEPLOY_RUN_PARAM);
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);
  return {
    linkedRunId: addressed ? searchParams.get(DEPLOY_RUN_PARAM) : null,
    setLinkedRunId: addressed ? setLinkedRunId : undefined,
  };
}
