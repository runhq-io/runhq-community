/**
 * Community's invitation, in place of the cloud's (client/build-config/
 * edition.ts maps `src/components/InviteMemberModal.tsx` here): a local
 * account for someone, and the link they set their password from. The server
 * sends no email; the link is copied and given to them.
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy } from 'lucide-react';
import { inviteLocalAccount, type LocalRole } from '@runhq/ui/edition/localAuth';
import { Dialog } from '@/components/dialog/Dialog';
import { FormActions, FormRow, INPUT, Said, Select } from '@/components/settings/settingsForm';
import { SECONDARY_BUTTON } from '@/components/users/crmControls';

/** The cloud dialog's props (stubs.contract.test.ts holds the two together); hosts pass the server they invite to. */
export interface InviteMemberModalProps {
  isOpen: boolean;
  onClose: () => void;
  serverId: string;
  serverName: string;
}

/** Email and role, then the link. */
export const LocalInviteForm: React.FC<{ onInvited?: () => void }> = ({ onInvited }) => {
  const { t } = useTranslation('community');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Exclude<LocalRole, 'owner'>>('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    inviteLocalAccount({ email: email.trim(), role })
      .then((invite) => {
        setLink(invite.url);
        setCopied(false);
        setEmail('');
        onInvited?.();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };
  const copy = () => {
    if (!link) return;
    void navigator.clipboard?.writeText(link).then(() => setCopied(true));
  };

  return (
    <form onSubmit={submit} className="space-y-4" data-testid="local-invite">
      <FormRow label={t('email')} htmlFor="invite-email">
        <input id="invite-email" type="email" className={`${INPUT} w-full max-w-sm`} value={email} onChange={(e) => setEmail(e.target.value)} required />
      </FormRow>
      <FormRow label={t('role')} htmlFor="invite-role">
        <Select id="invite-role" value={role} onChange={(e) => setRole(e.target.value as Exclude<LocalRole, 'owner'>)}>
          <option value="member">{t('role_member')}</option>
          <option value="admin">{t('role_admin')}</option>
        </Select>
      </FormRow>
      <FormActions>
        <button type="submit" className={SECONDARY_BUTTON} disabled={busy}>{t('createInvite')}</button>
        <Said error={error} />
      </FormActions>
      {link && (
        <FormRow label={t('inviteLink')}>
          <code className="min-w-0 flex-1 truncate rounded bg-slate-900 px-2 py-1.5 font-mono text-xs text-slate-200" data-testid="invite-link">{link}</code>
          <button type="button" className={SECONDARY_BUTTON} onClick={copy}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? t('copied') : t('copy')}
          </button>
        </FormRow>
      )}
    </form>
  );
};

export const InviteMemberModal: React.FC<InviteMemberModalProps> = ({ isOpen, onClose, serverName }) => {
  const { t } = useTranslation('community');
  if (!isOpen) return null;
  return (
    <Dialog title={t('inviteTo', { name: serverName })} onClose={onClose} size="md">
      <LocalInviteForm />
    </Dialog>
  );
};

export default InviteMemberModal;
