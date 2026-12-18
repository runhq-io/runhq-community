import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DANGER_BUTTON, Dialog, Field, SECONDARY_BUTTON } from './dialog/Dialog';
import { inputClass, Select } from './settings/settingsForm';

interface BanModalProps {
  userName: string;
  onConfirm: (reason: string, deleteMessageHours: number) => void;
  onCancel: () => void;
}

export const BanModal: React.FC<BanModalProps> = ({ userName, onConfirm, onCancel }) => {
  const { t } = useTranslation('moderation');
  const [reason, setReason] = useState('');
  const [deleteHours, setDeleteHours] = useState(0);

  const deleteOptions = [
    { label: t('dontDeleteAny'), value: 0 },
    { label: t('previousHour'), value: 1 },
    { label: t('previous6Hours'), value: 6 },
    { label: t('previous12Hours'), value: 12 },
    { label: t('previous24Hours'), value: 24 },
    { label: t('previous7Days'), value: 168 },
  ];

  return (
    <Dialog
      title={t('banUser', { name: userName })}
      purpose={t('banDescription')}
      onClose={onCancel}
      role="alertdialog"
      layer="top"
      onSubmit={() => onConfirm(reason, deleteHours)}
      footer={
        <>
          <button type="button" onClick={onCancel} className={SECONDARY_BUTTON}>{t('common:cancel')}</button>
          <button type="submit" className={DANGER_BUTTON}>{t('ban')}</button>
        </>
      }
    >
      <div className="space-y-5">
        <Field label={t('reasonForBan')} htmlFor="ban-reason">
          <input
            id="ban-reason"
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('common:optional')}
            className={inputClass()}
            autoFocus
          />
        </Field>
        <Field label={t('deleteMessages')} htmlFor="ban-delete-messages">
          <Select id="ban-delete-messages" value={deleteHours} onChange={(e) => setDeleteHours(Number(e.target.value))}>
            {deleteOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </Select>
        </Field>
      </div>
    </Dialog>
  );
};
