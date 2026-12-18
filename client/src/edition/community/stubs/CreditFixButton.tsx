/**
 * Community edition stand-in for `@/components/billing/CreditFixButton` (client/build-config/edition.ts).
 * RunHQ AI credit is billed by RunHQ cloud.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { OutOfCreditFix } from '@/lib/outOfCredit';

interface CreditFixButtonProps {
  fix: OutOfCreditFix;
  className: string;
  onOpenBilling?: () => void;
}

export const CreditFixButton: React.FC<CreditFixButtonProps> = () => <></>;
