// @vitest-environment jsdom
/**
 * The Restart / Rebuild busy hint.
 *
 * THE BUG IT EXISTS FOR
 * ---------------------
 * The hint was DEAD CODE. It rendered inside `{structuralOpInProgress && (…)}`
 * — i.e. only when `serverStatus === 'provisioning'` — while the reason it
 * printed (`busyReason`) was set ONLY by the `server_busy` branches of the
 * Restart / Rebuild handlers. Mutually exclusive:
 *
 *   - the lock kinds those two buttons can lose to (`restart`, `wake`,
 *     `auto_heal`, `auto_suspend`, `extend_volume`, `tunnel_config`) never write
 *     `status = 'provisioning'`, so the gate was false exactly when there was
 *     something to say; and
 *   - when the status IS `provisioning`, both buttons are `disabled`, so the
 *     handlers never ran and the reason was never set.
 *
 * And the reason itself was recovered by regex-matching English prose, with a
 * fallback that returned the WHOLE error message — so a QUARANTINE (whose
 * message matched nothing) would have spliced the operator-forensic paragraph,
 * machine ids and all, into "Unavailable while … is in progress."
 *
 * So the hint is now keyed off the blocking operation itself, delivered as the
 * backend's STRUCTURED `busyOp`.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MachineOpBusyHint } from './MachineOpBusyHint';
import { busyOpLabelKey } from '../sessionRefusal';

// Resolve translations to the key + interpolated values, so assertions read the
// structure rather than a particular English sentence.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts.operation === 'string' ? `${key}:${opts.operation}` : key,
  }),
}));

describe('MachineOpBusyHint', () => {
  it('RENDERS, naming the blocking operation, when the server is NOT provisioning', () => {
    // THE REGRESSION. This is the reachable state the old code could not render:
    // a `restart` lost the lock to a `wake` — which never sets
    // `status = 'provisioning'`, so `structuralOpInProgress` is FALSE.
    render(<MachineOpBusyHint busyOpKey="serverBusy_wake" structuralOpInProgress={false} />);

    expect(screen.getByText('machineActionsBusy:serverBusy_wake')).toBeTruthy();
  });

  it('names the holder that the 409 body actually reports, end to end', () => {
    // The whole path, from the wire shape the routes now emit to the rendered
    // string: `409 { code: 'server_busy', busyOp: 'host_migration' }` → allow-list
    // → i18n key → copy. No regex, no English parsing.
    const body = { code: 'server_busy', busyOp: 'host_migration' };

    render(<MachineOpBusyHint busyOpKey={busyOpLabelKey(body)} structuralOpInProgress={false} />);

    expect(screen.getByText('machineActionsBusy:serverBusy_host_migration')).toBeTruthy();
  });

  it('renders NOTHING for a quarantined server — no holder, and no forensics', () => {
    // A quarantine names no holder (`busyOp: null` — there is no operation to
    // report, and never will be), so there is nothing for this hint to say. The
    // scrubbed "contact support" sentence goes in the error banner instead.
    //
    // Under the old regex fallback this is precisely where the forensic paragraph
    // got spliced in: the quarantine message matched no pattern, so the whole
    // string — machine ids, volume ids, app names — became the "operation".
    const body = { code: 'server_busy', busyOp: null };

    const { container } = render(
      <MachineOpBusyHint busyOpKey={busyOpLabelKey(body)} structuralOpInProgress={false} />,
    );

    expect(container.textContent).toBe('');
  });

  it('falls back to the generic structural copy while the machine is being replaced', () => {
    // No lock holder reported, but the server sits at 'provisioning' — the
    // buttons are disabled and this says why.
    render(<MachineOpBusyHint busyOpKey={null} structuralOpInProgress={true} />);

    expect(screen.getByText('machineActionsStructural')).toBeTruthy();
  });

  it('prefers the named holder over the generic copy', () => {
    render(<MachineOpBusyHint busyOpKey="serverBusy_rebuild" structuralOpInProgress={true} />);

    expect(screen.getByText('machineActionsBusy:serverBusy_rebuild')).toBeTruthy();
    expect(screen.queryByText('machineActionsStructural')).toBeNull();
  });

  it('renders nothing when the server is idle', () => {
    const { container } = render(
      <MachineOpBusyHint busyOpKey={null} structuralOpInProgress={false} />,
    );

    expect(container.textContent).toBe('');
  });
});
