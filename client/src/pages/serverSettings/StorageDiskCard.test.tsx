// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useServerStatusStore } from '@runhq/ui';
import { StorageDiskCard } from './StorageDiskCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
}));

const GB = 1024 ** 3;
const extendVolume = vi.fn();

function setDisk(usedGb: number, totalGb: number) {
  useServerStatusStore.setState({
    systemUsage: { disk: { totalBytes: totalGb * GB, usedBytes: usedGb * GB, usedPercent: (usedGb / totalGb) * 100 } },
  } as never);
}

beforeEach(() => {
  extendVolume.mockReset().mockResolvedValue({ success: true, newSizeGb: 80 });
  (window as unknown as { server: unknown }).server = { cloud: { extendVolume } };
});
afterEach(() => {
  useServerStatusStore.setState({ systemUsage: null } as never);
});

describe('StorageDiskCard', () => {
  it('shows how full the disk is straight away, from the live usage — no survey', () => {
    setDisk(30, 60);
    render(<StorageDiskCard serverId="s1" currentDiskGb={60} onResized={vi.fn()} canResize />);
    expect(screen.getByText('50%')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: 'Disk used' }).getAttribute('aria-valuenow')).toBe('50');
    expect(screen.queryByText('Full')).toBeNull();
  });

  it('says a full disk is full', () => {
    setDisk(58.7, 58.7);
    render(<StorageDiskCard serverId="s1" currentDiskGb={60} onResized={vi.fn()} canResize />);
    expect(screen.getByText('Full')).toBeTruthy();
  });

  it('grows the disk from here, and reports the new size', async () => {
    setDisk(58, 60);
    const onResized = vi.fn();
    render(<StorageDiskCard serverId="s1" currentDiskGb={60} onResized={onResized} canResize />);
    fireEvent.change(screen.getByLabelText('diskNewSize'), { target: { value: '80' } });
    fireEvent.click(screen.getByRole('button', { name: 'extendDisk' }));
    await waitFor(() => expect(extendVolume).toHaveBeenCalledWith('s1', 80));
    expect(onResized).toHaveBeenCalledWith(80);
  });

  it('refuses a size that is not bigger, without calling the server', () => {
    setDisk(58, 60);
    render(<StorageDiskCard serverId="s1" currentDiskGb={60} onResized={vi.fn()} canResize />);
    fireEvent.change(screen.getByLabelText('diskNewSize'), { target: { value: '50' } });
    fireEvent.click(screen.getByRole('button', { name: 'extendDisk' }));
    expect(extendVolume).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('diskSizeMustBeGreater');
  });

  it('offers no resize to someone who may not, or where there is no volume', () => {
    setDisk(30, 60);
    const { rerender } = render(<StorageDiskCard serverId="s1" currentDiskGb={60} onResized={vi.fn()} canResize={false} />);
    expect(screen.queryByRole('button', { name: 'extendDisk' })).toBeNull();
    rerender(<StorageDiskCard serverId="s1" currentDiskGb={null} onResized={vi.fn()} canResize />);
    expect(screen.queryByRole('button', { name: 'extendDisk' })).toBeNull();
  });
});
