/**
 * What a screen shows where the plan lacks what it offers (platform/purchases.ts
 * `upgradeOffer`): one plain sentence, and — only for someone who can change
 * the plan, in a build that sells — its own "Choose a plan" button, which opens
 * Settings › Billing. The workspace owner's plan is said, with nothing to press.
 * In the Community edition the button is RunHQ cloud's sign-up instead.
 */
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { UpgradeOffer } from '@runhq/ui/platform/purchases';
import { SECONDARY_BUTTON } from '../users/crmControls';
import { BILLING_PATH } from '../../lib/billingPath';
import type { UpgradeEntry } from '@runhq/ui/edition/upgradeLinks';
import { UpgradeButton } from '../edition/UpgradeLink';

interface PlanUpgradeRowProps {
  sentence: string;
  offer: UpgradeOffer;
  /** Where "Choose a plan" goes; Settings › Billing when absent (a dialog closes itself first). */
  onChoosePlan?: () => void;
  testId?: string;
  className?: string;
  /** Community: which entry point the RunHQ cloud link names (edition/upgradeLinks.ts). */
  upgradeEntry?: UpgradeEntry;
}

export function PlanUpgradeRow({ sentence, offer, onChoosePlan, testId = 'plan-upgrade', className = '', upgradeEntry = 'use_hosted' }: PlanUpgradeRowProps) {
  const { t } = useTranslation('plan');
  const navigate = useNavigate();
  return (
    <div
      role="status"
      data-testid={testId}
      className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-800/60 bg-amber-950/30 px-3.5 py-2.5 text-sm text-amber-100 ${className}`}
    >
      <span className="min-w-0 flex-1">{sentence}</span>
      {offer === 'choose-plan' && (
        <button
          type="button"
          onClick={() => (onChoosePlan ? onChoosePlan() : navigate(BILLING_PATH))}
          className={SECONDARY_BUTTON}
        >
          {t('choosePlan')}
        </button>
      )}
      {offer === 'runhq-cloud' && <UpgradeButton entry={upgradeEntry} />}
    </div>
  );
}
