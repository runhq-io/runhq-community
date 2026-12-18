/**
 * The Community edition's upgrade button: one link to RunHQ cloud's sign-up,
 * saying which entry point it is and the app's version (@runhq/ui
 * edition/upgradeLinks.ts — the one place the URL is built).
 */
import type React from 'react';
import { useTranslation } from 'react-i18next';
import { selectServerVersionLabel, useServerStatusStore } from '@runhq/ui';
import { upgradeUrl, type UpgradeEntry } from '@runhq/ui/edition/upgradeLinks';
import { SECONDARY_BUTTON } from '../users/crmControls';

/** The sign-up link for `entry`, with the connected server's release. */
export function useUpgradeUrl(entry: UpgradeEntry): string {
  const version = useServerStatusStore(selectServerVersionLabel);
  return upgradeUrl(entry, version);
}

type AnchorProps = Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'target' | 'rel'>;

/** A link (any look) to RunHQ cloud for `entry`; opens a new tab. */
export function UpgradeAnchor({ entry, children, ...rest }: AnchorProps & { entry: UpgradeEntry }) {
  const href = useUpgradeUrl(entry);
  return (
    <a {...rest} href={href} target="_blank" rel="noopener noreferrer" data-upgrade-entry={entry}>
      {children}
    </a>
  );
}

/** The standard button: "Use RunHQ cloud". */
export function UpgradeButton({ entry, label }: { entry: UpgradeEntry; label?: string }) {
  const { t } = useTranslation('community');
  return (
    <UpgradeAnchor entry={entry} className={SECONDARY_BUTTON}>
      {label ?? t('useRunhqCloud')}
    </UpgradeAnchor>
  );
}
