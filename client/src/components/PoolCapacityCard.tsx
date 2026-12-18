/**
 * PoolCapacityCard — the chat's card while the RunHQ pool has no room for a
 * turn (`state.usageLimit.message`: a Codex chat whose pool ChatGPT accounts
 * are all at their limit). Nothing to switch or add from here: the server
 * holds the message and sends it again once the pool has room; "Retry now"
 * sends it at once.
 */
import React, { useState } from 'react';
import { Gauge, Loader2, RotateCw } from 'lucide-react';
import { serverBridge } from '@runhq/ui';

export interface PoolCapacityCardProps {
  instanceId: string;
  /** The server's sentence ("RunHQ pool’s ChatGPT accounts are at capacity."). */
  message: string;
  /** Messages the server holds to send again (0: none it knows of — a replay, say). */
  held: number;
}

export const PoolCapacityCard: React.FC<PoolCapacityCardProps> = ({ instanceId, message, held }) => {
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  const retry = async () => {
    setRetrying(true);
    setRetryError(null);
    const res = await serverBridge()?.claudeCode?.retryHeld(instanceId);
    setRetrying(false);
    if (!res?.success) setRetryError(res?.error ?? 'Nothing to send again — type a message to carry on.');
  };

  return (
    <div className="rounded-lg border border-amber-700/50 bg-amber-950/30 px-3 py-2.5 text-[13px]" role="status" data-testid="pool-capacity">
      <div className="flex items-start gap-2">
        <Gauge className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="font-semibold text-amber-100">{message}</div>
          {held > 0 && <div className="text-xs text-amber-200/80">Your message goes out again by itself once there is room.</div>}
          {held > 0 && (
            <div className="pt-1">
              <button
                type="button"
                onClick={() => void retry()}
                disabled={retrying}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-amber-700/60 px-2.5 text-xs text-amber-100 hover:bg-amber-900/40 disabled:opacity-60"
              >
                {retrying ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <RotateCw className="h-3.5 w-3.5" aria-hidden />}
                Retry now
              </button>
            </div>
          )}
          {retryError && <p className="text-xs text-rose-300" role="alert">{retryError}</p>}
        </div>
      </div>
    </div>
  );
};

export default PoolCapacityCard;
