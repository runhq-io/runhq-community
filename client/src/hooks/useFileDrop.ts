import { useCallback, useRef, useState } from 'react';
import { dragCarriesFiles, filesFrom } from '../components/chat/pendingAttachments';

export interface FileDrop {
  /** True while files are being dragged over the target — show the drop affordance. */
  isDraggingFiles: boolean;
  /** Spread onto the drop target. */
  dropHandlers: {
    onDragEnter: (e: React.DragEvent) => void;
    onDragOver: (e: React.DragEvent) => void;
    onDragLeave: () => void;
    onDrop: (e: React.DragEvent) => void;
  };
}

/**
 * Makes an element a drop target for files dragged in from the desktop (or
 * the browser's downloads list). Dragged text, links and in-app drags pass
 * through untouched; dropped files go to `onFiles`.
 */
export function useFileDrop(onFiles: (files: File[]) => void): FileDrop {
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  // dragleave fires every time the cursor crosses into a CHILD element, so a
  // boolean flickers the overlay off mid-drag. Depth is the fix.
  const dragDepth = useRef(0);
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;

  const onDragEnter = useCallback((e: React.DragEvent) => {
    if (!dragCarriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setIsDraggingFiles(true);
  }, []);

  const onDragOver = useCallback((e: React.DragEvent) => {
    if (!dragCarriesFiles(e.dataTransfer)) return;
    // Without preventDefault the browser navigates away to the dropped file.
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setIsDraggingFiles(true);
  }, []);

  const onDragLeave = useCallback(() => {
    // Deliberately NOT gated on dragCarriesFiles: if a browser ever reported
    // the types differently on leave than on enter, the overlay would stick
    // forever. An unmatched leave just floors the depth at 0.
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setIsDraggingFiles(false);
  }, []);

  const onDrop = useCallback((e: React.DragEvent) => {
    dragDepth.current = 0;
    setIsDraggingFiles(false);
    const files = filesFrom(e.dataTransfer);
    // Text dropped into a field keeps the browser's own insert.
    if (files.length === 0) return;
    e.preventDefault();
    onFilesRef.current(files);
  }, []);

  return { isDraggingFiles, dropHandlers: { onDragEnter, onDragOver, onDragLeave, onDrop } };
}
