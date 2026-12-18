// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { JobsSection, type AutoCloseFormState } from './JobsSection';

const AUTO_CLOSE_OFF: AutoCloseFormState = { enabled: false, thresholdValue: 1, unit: 'days', environmentIds: [] };

/** Find an on/off switch by (part of) its accessible name. */
function switchByLabel(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('[role="switch"]'))
    .find((s) => s.getAttribute('aria-label')?.toLowerCase().includes(text.toLowerCase()));
}

describe('JobsSection', () => {
  let container: HTMLDivElement; let root: Root;
  beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  it('renders the shipped-jobs cleanup switch driven by value/onChange', async () => {
    const changes: AutoCloseFormState[] = [];
    await act(async () => { root.render(<JobsSection value={AUTO_CLOSE_OFF} onChange={(n) => changes.push(n)} environments={[]} onOpenDeploy={() => {}} />); });

    const autoClose = switchByLabel(container, 'Close their sessions');
    expect(autoClose).toBeDefined();
    await act(async () => { autoClose!.click(); });
    expect(changes.at(-1)).toMatchObject({ enabled: true });
  });

  it('leaves pull-request automation to the GitHub tab', async () => {
    await act(async () => { root.render(<JobsSection value={AUTO_CLOSE_OFF} onChange={() => {}} environments={[]} onOpenDeploy={() => {}} />); });

    expect(container.textContent).not.toContain('Finished jobs');
    expect(switchByLabel(container, 'merge conflicts')).toBeUndefined();
    expect(switchByLabel(container, 'audit')).toBeUndefined();
  });
});
