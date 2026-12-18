import React, { useRef, useState, useCallback } from 'react';
import {
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ChevronsUp,
  ChevronsDown,
  CornerDownLeft,
  Image as ImageIcon,
  ArrowDownToLine,
} from 'lucide-react';
import { KEY_BYTES, ctrlByte } from './terminalKeys';
import { uploadImageToTerminal } from './terminalImage';

export interface TerminalAccessoryBarProps {
  terminalId: string;
  /** Install a one-shot transform applied to the next soft-keyboard char. */
  armNextChar: (transform: (char: string) => string, onConsumed?: () => void) => void;
  /** Cancel a pending one-shot transform. */
  disarmNextChar: () => void;
  /**
   * Close the soft-keyboard text run. Keys sent from this bar reach the PTY
   * without passing the text bridge, so whatever it still believes is pending
   * on the line stops being true the moment one is pressed.
   */
  endTextRun: () => void;
  /** Scroll the xterm viewport by whole pages (negative = up). */
  scrollPages: (delta: number) => void;
  /** Scroll the xterm viewport to the bottom. */
  scrollToBottom: () => void;
}

const BTN =
  'flex items-center justify-center min-w-[2.5rem] h-9 px-2 rounded-md text-xs font-medium ' +
  'text-slate-200 select-none whitespace-nowrap';
const BTN_DEFAULT = `${BTN} bg-slate-700 active:bg-slate-600`;

export const TerminalAccessoryBar: React.FC<TerminalAccessoryBarProps> = ({
  terminalId,
  armNextChar,
  disarmNextChar,
  endTextRun,
  scrollPages,
  scrollToBottom,
}) => {
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const send = useCallback(
    (bytes: string) => {
      // A key was sent via the bar — any armed sticky-Ctrl modifier is now spent.
      setCtrlArmed((armed) => {
        if (armed) disarmNextChar();
        return false;
      });
      // Flush and close the text run first: pending text belongs on the line
      // before this key, and after it the line is no longer ours to model.
      endTextRun();
      window.server?.terminal?.sendInput(terminalId, bytes).catch((e: unknown) => console.error(e));
      window.server?.terminal?.signalUserInput?.(terminalId);
    },
    [terminalId, disarmNextChar, endTextRun]
  );

  const toggleCtrl = useCallback(() => {
    setCtrlArmed((armed) => {
      if (armed) {
        disarmNextChar();
        return false;
      }
      armNextChar(ctrlByte, () => setCtrlArmed(false));
      return true;
    });
  }, [armNextChar, disarmNextChar]);

  const onPickImage = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = ''; // allow re-selecting the same file
      if (!file) return;
      // The upload types a path straight onto the line, same as a bar key.
      endTextRun();
      try {
        await uploadImageToTerminal(terminalId, file, file.type || 'image/png');
      } catch (err) {
        console.error('[TerminalAccessoryBar] image upload failed:', err);
      }
    },
    [terminalId, endTextRun]
  );

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 bg-slate-800 border-t border-slate-700 px-2 py-1.5"
      role="toolbar"
      aria-label="Terminal keys"
    >
      <button
        type="button"
        className={`${BTN} bg-slate-600 active:bg-slate-500`}
        aria-label="Enter"
        onClick={() => send(KEY_BYTES.enter)}
      >
        <CornerDownLeft className="w-4 h-4" />
      </button>
      <button
        type="button"
        className={BTN_DEFAULT}
        aria-label="Attach image"
        onClick={() => fileInputRef.current?.click()}
      >
        <ImageIcon className="w-4 h-4" />
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Up arrow" onClick={() => send(KEY_BYTES.up)}>
        <ArrowUp className="w-4 h-4" />
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Down arrow" onClick={() => send(KEY_BYTES.down)}>
        <ArrowDown className="w-4 h-4" />
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Left arrow" onClick={() => send(KEY_BYTES.left)}>
        <ArrowLeft className="w-4 h-4" />
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Right arrow" onClick={() => send(KEY_BYTES.right)}>
        <ArrowRight className="w-4 h-4" />
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Esc" onClick={() => send(KEY_BYTES.esc)}>
        Esc
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Tab" onClick={() => send(KEY_BYTES.tab)}>
        Tab
      </button>
      <button
        type="button"
        className={`${BTN} ${ctrlArmed ? 'bg-blue-600 active:bg-blue-500' : 'bg-slate-700 active:bg-slate-600'}`}
        aria-label="Ctrl"
        aria-pressed={ctrlArmed}
        onClick={toggleCtrl}
      >
        Ctrl
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Ctrl-C" onClick={() => send(KEY_BYTES.ctrlC)}>
        ^C
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Ctrl-D" onClick={() => send(KEY_BYTES.ctrlD)}>
        ^D
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Page up" onClick={() => scrollPages(-1)}>
        <ChevronsUp className="w-4 h-4" />
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Page down" onClick={() => scrollPages(1)}>
        <ChevronsDown className="w-4 h-4" />
      </button>
      <button type="button" className={BTN_DEFAULT} aria-label="Scroll to bottom" onClick={scrollToBottom}>
        <ArrowDownToLine className="w-4 h-4" />
      </button>
      <input
        ref={fileInputRef}
        data-testid="terminal-image-input"
        type="file"
        accept="image/*"
        className="hidden"
        onChange={onPickImage}
      />
    </div>
  );
};

export default TerminalAccessoryBar;
