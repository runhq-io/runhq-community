/**
 * Storage's first card: how full the disk is, and the way to make it bigger.
 *
 * Someone who opens Storage usually has a full disk and wants space now, so
 * neither waits on anything: the reading is the machine's live usage (the
 * same numbers as the dashboard's Server card), and growing the volume is
 * one field and one button. Finding what can be cleaned up is the slower,
 * optional path below it (ServerStorageSection's survey).
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServerStatusStore } from '@runhq/ui';
import { formatBytes } from '../../utils/formatBytes';
import { SettingsSection } from '../../components/settings/SettingsSection';
import { FormRow, Said, UNIT_INPUT } from '../../components/settings/settingsForm';
import { EditorButton, StatusChip, type ChipTone } from '../../components/users/crmControls';

interface Props {
  serverId: string | null;
  /** The volume's size in GB, or null where there is no resizable volume (local dev, a BYOD host). */
  currentDiskGb: number | null;
  onResized: (gb: number) => void;
  /** Only the owner or an admin may grow the disk. */
  canResize: boolean;
}

function fullness(percent: number): { tone: ChipTone; label: string } | null {
  if (percent >= 95) return { tone: 'bad', label: 'Full' };
  if (percent >= 85) return { tone: 'warn', label: 'Nearly full' };
  return null;
}

export const StorageDiskCard: React.FC<Props> = ({ serverId, currentDiskGb, onResized, canResize }) => {
  const { t } = useTranslation('serverConfig');
  const disk = useServerStatusStore((s) => s.systemUsage?.disk ?? null);
  const [newDiskGb, setNewDiskGb] = useState('');
  const [extending, setExtending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const state = disk ? fullness(disk.usedPercent) : null;
  const bar = disk ? Math.min(100, Math.max(0, disk.usedPercent)) : 0;
  const barTone = disk && disk.usedPercent >= 95 ? 'bg-rose-300' : disk && disk.usedPercent >= 85 ? 'bg-amber-300' : 'bg-blue-300';
  const resizable = canResize && currentDiskGb != null;

  const extend = async () => {
    const size = parseInt(newDiskGb, 10);
    if (currentDiskGb == null) return;
    if (!size || size <= currentDiskGb) {
      setError(t('diskSizeMustBeGreater', { size: currentDiskGb }));
      return;
    }
    if (!serverId) return;
    setExtending(true);
    setError(null);
    setOk(null);
    try {
      const result = await window.server?.cloud?.extendVolume?.(serverId, size) as { success?: boolean; newSizeGb?: number; error?: string } | undefined;
      if (result?.success) {
        onResized(result.newSizeGb || size);
        setNewDiskGb('');
        setOk(t('diskExtended', { size: result.newSizeGb || size }));
      } else {
        setError(result?.error || 'Failed to extend disk');
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setExtending(false);
    }
  };

  return (
    <SettingsSection
      title={t('diskSize')}
      testId="storage-disk"
      badge={state && <StatusChip tone={state.tone}>{state.label}</StatusChip>}
    >
      {disk ? (
        <div>
          <div className="mb-1.5 flex items-baseline justify-between gap-3 text-sm">
            <span className="text-slate-200">
              {formatBytes(disk.usedBytes)} <span className="text-slate-400">of {formatBytes(disk.totalBytes)} used</span>
            </span>
            <span className="tabular-nums text-slate-300">{Math.round(disk.usedPercent)}%</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-slate-700/70" role="progressbar" aria-label="Disk used" aria-valuenow={Math.round(bar)} aria-valuemin={0} aria-valuemax={100}>
            <div className={`h-full rounded-full ${barTone}`} style={{ width: `${bar}%` }} />
          </div>
        </div>
      ) : (
        <p className="text-sm text-slate-400">Reading the disk…</p>
      )}

      {resizable && (
        <FormRow label={t('diskNewSize')} htmlFor="disk-size" note={t('diskSizeCannotShrink')}>
          <span className="relative inline-flex w-32">
            <input
              id="disk-size"
              type="number"
              min={currentDiskGb + 1}
              max={500}
              value={newDiskGb}
              onChange={(e) => { setNewDiskGb(e.target.value); setError(null); setOk(null); }}
              placeholder={`${currentDiskGb + 1}`}
              disabled={extending}
              className={UNIT_INPUT}
            />
            <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-slate-400">GB</span>
          </span>
          <EditorButton primary busy={extending} onClick={() => void extend()} disabled={extending || !newDiskGb}>
            {extending ? t('extending') : t('extendDisk')}
          </EditorButton>
          <Said error={error} ok={ok} />
        </FormRow>
      )}
    </SettingsSection>
  );
};
