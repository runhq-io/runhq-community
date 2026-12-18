import React from 'react';
import { ConfirmDialog } from './dialog/Dialog';

interface DiscardCreateTodoConfirmProps {
  onCancel: () => void;
  onConfirm: () => void;
}

/** Asked when a New Task with something typed in it is closed. Opens over that dialog. */
export const DiscardCreateTodoConfirm: React.FC<DiscardCreateTodoConfirmProps> = ({ onCancel, onConfirm }) => (
  <ConfirmDialog
    title="Discard this task?"
    tone="danger"
    confirmLabel="Discard"
    cancelLabel="Keep editing"
    onConfirm={onConfirm}
    onCancel={onCancel}
    layer="raised"
  >
    <p>What you typed and attached will be lost.</p>
  </ConfirmDialog>
);
