/**
 * A new chat's composer (`NewChatPane`): a textarea that is three lines
 * tall from the start and grows with the message, Enter to send,
 * Shift+Enter for a new line; a paperclip, a paste or a drop attaches
 * images and documents (`useChatAttachments`, the same pipeline as the room
 * composer it hands over to once the chat exists), shown in the tray above
 * the box; and, INSIDE the box under the text, whatever the host puts in
 * `coderSignIn` — the chat dock's sign-in for a logged-out coder, placed
 * where the message is written rather than in a heading above it.
 */
import React, { type ReactNode, type RefObject, useId } from 'react';
import { ArrowUpCircle, Loader2, Paperclip } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAutoGrowTextarea } from '../../../hooks/useAutoGrowTextarea';
import { ACCEPT_ATTRIBUTE } from '../pendingAttachments';
import { AttachmentTray } from '../AttachmentTray';
import type { ChatAttachmentsApi } from '../useChatAttachments';
import { useFieldDictation } from '../../../hooks/useDictation';
import { DictateButton, DictationError } from '../../DictateButton';
import type { CoderEngineKind } from '../../../lib/dictation/engines';

export const ASSISTANT_MAX_LENGTH = 4000;

export interface AssistantComposerProps {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  /** Sends `text` — the field's words once any dictation in flight has landed. */
  onSend: (text: string) => void;
  /** Whether what is in the field can be sent. A live dictation can always try: its words are on their way. */
  canSend: boolean;
  connected: boolean;
  placeholder?: string;
  /** The composer's attachments (paperclip, paste, tray). */
  files: ChatAttachmentsApi;
  /** Right-hand side of the hint line under the box. */
  trailing?: ReactNode;
  /** A control shown inside the box, under the text (the dock's agent picker). */
  coderSignIn?: ReactNode;
  /** The coder whose speech engine dictation tries first (the agent's, when it runs on one). */
  dictationEngine?: CoderEngineKind;
}

export function AssistantComposer({ inputRef, value, onChange, onSend, canSend, connected, placeholder, files, trailing, coderSignIn, dictationEngine }: AssistantComposerProps) {
  const { t } = useTranslation('channels');
  useAutoGrowTextarea(inputRef, value);
  const dictation = useFieldDictation({ value, onChange, fieldRef: inputRef, engine: dictationEngine });
  const fileInputId = useId();
  const sendable = canSend || (connected && dictation.listening);
  // Mid-dictation, Send is Stop then Send: the words still in flight land
  // first, and the whole of what was said goes.
  const send = async () => {
    if (!sendable) return;
    const text = await dictation.finish();
    // A Send pressed while the last words land: the first press sends.
    if (text !== null) onSend(text);
  };
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };
  const attachButton = (
    <button
      type="button"
      onClick={() => document.getElementById(fileInputId)?.click()}
      disabled={!connected}
      aria-label={t('attachFile')}
      title={t('attachFile')}
      className="shrink-0 p-1.5 mb-0.5 ml-0.5 rounded text-slate-400 hover:text-slate-200 hover:bg-slate-700 disabled:opacity-30 transition-colors"
    >
      <Paperclip className="w-4 h-4" />
    </button>
  );
  const sendButton = (
    <button
      type="button"
      onClick={() => void send()}
      disabled={!sendable}
      aria-label="Send"
      title="Send"
      className="shrink-0 p-1.5 mb-0.5 mr-0.5 text-blue-300 hover:text-blue-200 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
    >
      {/* Spins from the press while the dictation's last words land. */}
      {dictation.finishing ? <Loader2 className="w-5 h-5 animate-spin" /> : <ArrowUpCircle className="w-5 h-5" />}
    </button>
  );
  const dictateButton = <DictateButton dictation={dictation} fieldRef={inputRef} disabled={!connected} className="mb-0.5" />;
  return (
    <div className="shrink-0 px-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] pt-1.5 border-t border-slate-800">
      <AttachmentTray
        attachments={files.attachments}
        rejections={files.rejections}
        uploadError={files.uploadError}
        onRemove={files.removeAttachment}
        onDismissNotices={files.dismissNotices}
      />
      <div
        data-testid="composer-box"
        className="rounded-xl border border-slate-600 bg-slate-800 focus-within:border-blue-300 transition-colors"
        onClick={(e) => { const target = e.target as HTMLElement; if (!target.closest('button') && !target.closest('input')) inputRef.current?.focus(); }}
      >
        <input type="file" id={fileInputId} multiple accept={ACCEPT_ATTRIBUTE} onChange={files.onFileSelect} className="hidden" />
        {/* With a picker the box is text over ONE tool row (attach + agent,
            send at its right); without one the older single row stands. */}
        <div className={coderSignIn ? '' : 'flex items-end gap-1'}>
          {!coderSignIn && attachButton}
          <textarea
            ref={inputRef}
            value={value}
            onChange={(e) => dictation.edit(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={files.onPaste}
            rows={3}
            maxLength={ASSISTANT_MAX_LENGTH}
            placeholder={connected ? placeholder ?? 'Ask or tell the assistant…' : 'Connecting…'}
            disabled={!connected}
            aria-label="Message the assistant"
            className={`${coderSignIn ? 'w-full px-2.5 pt-2' : 'flex-1 px-1.5 py-2'} min-w-0 resize-none bg-transparent text-[13px] text-slate-100 placeholder-slate-500 min-h-[4.5rem] max-h-60`}
            style={{ outline: 'none', border: 'none', boxShadow: 'none' }}
          />
          {!coderSignIn && dictateButton}
          {!coderSignIn && sendButton}
        </div>
        {coderSignIn && (
          <div className="flex items-center gap-1 pl-0.5 pr-0.5 pb-0.5">
            {attachButton}
            <div className="min-w-0 flex-1">{coderSignIn}</div>
            {dictateButton}
            {sendButton}
          </div>
        )}
      </div>
      <DictationError dictation={dictation} />
      <div className="flex items-center justify-between mt-1 px-1">
        <span className="text-xs text-slate-500">Enter to send · Shift+Enter for a new line</span>
        {trailing}
      </div>
    </div>
  );
}
