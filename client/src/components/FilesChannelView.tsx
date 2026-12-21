import { useCallback, useEffect, useState } from 'react';
import { useChannelStore, useProjectBaseDir } from '@runhq/ui';
import { WorkerFilesPanel } from '@/components/WorkerFilesPanel';
import { useFilesOpenRequestStore, type FilesOpenRequest } from '@/components/files/filesOpenRequests';

/**
 * Wrapper that reads filesBrowsePath from the channel store and passes it to
 * WorkerFilesPanel. Without a rootPath it browses the server's project folder.
 */
export const FilesChannelView = ({ channelId, projectId, rootPath, hideHeader }: { channelId: string; projectId: string; rootPath?: string; hideHeader?: boolean }) => {
  const projectBaseDir = useProjectBaseDir();
  // A file asked for from elsewhere in the app (a file link in chat).
  const openRequest = useFilesOpenRequestStore((s) => s.requests.get(projectId));
  const onOpenRequestHandled = useCallback(
    (request: FilesOpenRequest) => useFilesOpenRequestStore.getState().consume(projectId, request),
    [projectId],
  );

  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const [highlightFile, setHighlightFile] = useState<string | undefined>(undefined);

  useEffect(() => {
    // Check for a pending browse path when channel becomes active
    const pending = useChannelStore.getState().consumeFilesBrowsePath(channelId);
    if (pending) setBrowsePath(pending);
    const pendingHighlight = useChannelStore.getState().consumeFilesHighlightFile(channelId);
    if (pendingHighlight) setHighlightFile(pendingHighlight);
  });

  // Also subscribe to changes
  useEffect(() => {
    return useChannelStore.subscribe((state) => {
      const pending = state.filesBrowsePaths.get(channelId);
      if (pending) {
        setBrowsePath(pending);
        const pendingHighlight = state.filesHighlightFile.get(channelId);
        if (pendingHighlight) setHighlightFile(pendingHighlight);
        // Consume on next tick to avoid re-render loop
        setTimeout(() => {
          useChannelStore.getState().consumeFilesBrowsePath(channelId);
          useChannelStore.getState().consumeFilesHighlightFile(channelId);
        }, 0);
      }
    });
  }, [channelId]);

  return (
    <WorkerFilesPanel
      rootPath={rootPath || projectBaseDir}
      browsePath={browsePath}
      highlightFile={highlightFile}
      onBrowsePathConsumed={() => { setBrowsePath(undefined); setHighlightFile(undefined); }}
      openRequest={openRequest}
      onOpenRequestHandled={onOpenRequestHandled}
      hideHeader={hideHeader}
    />
  );
};
