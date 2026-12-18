// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, it, expect, beforeEach } from 'vitest';
import { useServerStatusStore } from '@runhq/ui';
import { SystemMetricMini } from './SystemMetricMini';

describe('SystemMetricMini', () => {
  beforeEach(() => {
    useServerStatusStore.setState({ systemUsage: null });
  });

  it('renders nothing when there is no system usage data', () => {
    const { container } = render(<SystemMetricMini />);
    expect(container.firstChild).toBeNull();
  });

  it('renders two bars (CPU, Mem) when disk usage is absent', () => {
    useServerStatusStore.setState({
      systemUsage: {
        cpu: { percent: 25 },
        memory: { usedPercent: 50 },
      } as any,
    });
    render(<SystemMetricMini />);
    const wrapper = screen.getByLabelText('System usage indicator');
    expect(wrapper.children).toHaveLength(2);
  });

  it('renders three bars (CPU, Mem, Disk) when disk usage is present', () => {
    useServerStatusStore.setState({
      systemUsage: {
        cpu: { percent: 25 },
        memory: { usedPercent: 50 },
        disk: { usedPercent: 80 },
      } as any,
    });
    render(<SystemMetricMini />);
    const wrapper = screen.getByLabelText('System usage indicator');
    expect(wrapper.children).toHaveLength(3);
  });
});
