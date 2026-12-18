import React, { useEffect, useState } from 'react';

export interface NumberFieldProps {
  value: number;
  min: number;
  max: number;
  onCommit: (n: number) => void;
  className?: string;
  placeholder?: string;
  /** For a `<label htmlFor>`. */
  id?: string;
  /** The accessible name when no label points at the field. */
  ariaLabel?: string;
}

/**
 * Controlled numeric input that stays out of the user's way while they type.
 *
 * The naive pattern used elsewhere — `parseInt` the raw value, bail on `NaN`,
 * and `Math.max(min, Math.min(max, v))` on every keystroke — has two hostile
 * behaviours: you can't clear the field to type a fresh number (the empty
 * string parses to `NaN`, the guard bails, and the old value snaps back), and
 * you can't type a leading `0` into a `min >= 1` field (it's clamped up to the
 * minimum before you finish typing).
 *
 * This component keeps a local editing draft so the field can be empty or hold
 * an intermediate value, commits the parsed number live so dependent previews
 * stay in sync, and only clamps to `[min, max]` on blur — when the user has
 * actually finished. An empty/invalid field on blur reverts to the last
 * committed value rather than jumping to some arbitrary number.
 */
export const NumberField: React.FC<NumberFieldProps> = ({
  value,
  min,
  max,
  onCommit,
  className,
  placeholder,
  id,
  ariaLabel,
}) => {
  const [draft, setDraft] = useState<string>(String(value));
  const [editing, setEditing] = useState(false);

  // Reflect external value changes (loaded settings, programmatic updates) when
  // the user isn't mid-edit, so we never yank the draft out from under them.
  useEffect(() => {
    if (!editing) setDraft(String(value));
  }, [value, editing]);

  const clamp = (n: number) => Math.max(min, Math.min(max, n));

  return (
    <input
      id={id}
      aria-label={ariaLabel}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      value={draft}
      placeholder={placeholder}
      onFocus={() => setEditing(true)}
      onChange={e => {
        const next = e.target.value;
        setDraft(next);
        // Commit the parsed value live (unclamped) so previews follow along, but
        // don't clamp here — clamping mid-type is what blocks "0" and clearing.
        // Empty / partial input leaves the last committed value untouched.
        const n = parseInt(next, 10);
        if (!Number.isNaN(n)) onCommit(n);
      }}
      onBlur={() => {
        setEditing(false);
        const n = parseInt(draft, 10);
        const final = Number.isNaN(n) ? value : clamp(n);
        setDraft(String(final));
        if (final !== value) onCommit(final);
      }}
      className={className}
    />
  );
};

export default NumberField;
