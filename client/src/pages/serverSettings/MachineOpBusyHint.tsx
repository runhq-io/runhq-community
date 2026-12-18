import React from 'react';
import { useTranslation } from 'react-i18next';

interface MachineOpBusyHintProps {
  /**
   * The i18n key naming the operation that holds the server's op lock
   * (`serverBusy_restart`, `serverBusy_host_migration`, …), or null when no
   * operation is blocking. Produced by {@link busyOpLabelKey} from the route's
   * STRUCTURED `busyOp` field — never parsed out of the error prose.
   */
  busyOpKey: string | null;
  /**
   * The server's status is `provisioning`: a structural operation (host
   * migration / region change / rebuild) is replacing the machine, so Restart
   * and Rebuild are disabled.
   */
  structuralOpInProgress: boolean;
}

/**
 * The one-line explanation under the Restart / Rebuild buttons.
 *
 * WHY THIS IS ITS OWN COMPONENT, AND WHY IT READS A KEY RATHER THAN PROSE
 * ----------------------------------------------------------------------
 * The hint used to live inline in ServerSettings, gated on
 * `structuralOpInProgress` — and its `busyReason` was set ONLY by the
 * `server_busy` branches of the Restart/Rebuild handlers. Those two conditions
 * are MUTUALLY EXCLUSIVE, so the reason never rendered:
 *
 *   - The lock kinds that produce a `server_busy` from those two buttons
 *     (`restart`, `wake`, `auto_heal`, `auto_suspend`, `extend_volume`,
 *     `tunnel_config`) do NOT write `status = 'provisioning'` — so the gate was
 *     false exactly when there was something to say.
 *   - And when the status IS `provisioning`, both buttons are `disabled`, so the
 *     handlers never run and `busyReason` was never set.
 *
 * Worse, the reason was recovered by regex-matching English out of the error
 * string (`/Another operation \((.+?)\) is in progress/`), with a fallback that
 * returned the WHOLE message. A quarantine's message matched nothing, so the
 * hint would have spliced the operator-forensic paragraph — machine ids, volume
 * ids, Fly app names — into "Unavailable while <that> is in progress."
 *
 * So: the backend sends the holder as a STRUCTURED `busyOp` (the session
 * endpoint already did; the nine lifecycle routes now do too), the client maps
 * it through an allow-list to an i18n key, and this component renders localized
 * copy. A quarantine names no holder (`busyOp: null`) and therefore produces no
 * hint at all — the scrubbed "contact support" sentence is shown in the error
 * banner above, which is the whole of what a user can act on.
 *
 * The two states are ordered, not combined: a live lock holder is the more
 * specific fact, so it wins over the generic "something structural is running".
 */
export const MachineOpBusyHint: React.FC<MachineOpBusyHintProps> = ({
  busyOpKey,
  structuralOpInProgress,
}) => {
  const { t } = useTranslation('serverConfig');

  if (busyOpKey) {
    return (
      <p className="text-xs text-slate-400 mt-2">
        {t('machineActionsBusy', {
          operation: t(busyOpKey, { defaultValue: t('serverStarting') }),
          defaultValue: 'Unavailable — {{operation}}',
        })}
      </p>
    );
  }

  if (structuralOpInProgress) {
    return (
      <p className="text-xs text-slate-400 mt-2">
        {t('machineActionsStructural', {
          defaultValue:
            'An operation is in progress (migration / region change / rebuild). Restart and Rebuild are unavailable until it completes.',
        })}
      </p>
    );
  }

  return null;
};
