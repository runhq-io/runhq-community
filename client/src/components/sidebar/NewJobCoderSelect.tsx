/**
 * New job's coder picker: which coder runs the job (Claude Code or Codex) and
 * on which of its models — one select, a group per coder, the CLI's own model
 * names. The workspace remembers the pick a job is started on, per person, and
 * the next New job opens on it (server: services/coder/newJobCoders.ts).
 */
import React from 'react';
import type { NewJobCoderChoice, NewJobCoderOptions } from '@runhq/server-protocol';
import { coderModelChoices, decodeCoderPick, encodeCoderPick } from '@runhq/ui';

export const NewJobCoderSelect: React.FC<{
  options: NewJobCoderOptions;
  value: NewJobCoderChoice;
  onChange: (choice: NewJobCoderChoice) => void;
}> = ({ options, value, onChange }) => (
  <label className="flex items-center gap-2.5 select-none">
    <span className="text-[13px] text-slate-200">Coder</span>
    <select
      aria-label="Coder"
      data-testid="quick-task-coder"
      value={encodeCoderPick(value)}
      onChange={(e) => {
        const choice = decodeCoderPick(e.target.value);
        if (choice) onChange(choice);
      }}
      className="h-8 min-w-0 max-w-[18rem] rounded-lg border border-slate-600 bg-slate-900 px-2.5 text-xs text-slate-200 focus:border-blue-300 focus:outline-none"
      style={{ colorScheme: 'dark' }}
    >
      {options.coders.map((coder) => (
        <optgroup key={coder.kind} label={coder.loggedIn ? coder.label : `${coder.label} · not signed in`}>
          {coderModelChoices(coder).map((m) => (
            <option key={m.value} value={encodeCoderPick({ kind: coder.kind, model: m.value })}>
              {`${coder.label} · ${m.label}`}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  </label>
);
