// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { anchorProps, ASSISTANT_FOCUS_RING_CLASS, ASSISTANT_FOCUS_RING_MS, focusAnchor } from './anchors';

// jsdom has no layout, so it does not implement scrollIntoView at all; stub
// it on the prototype so the highlight step runs the way it does in a browser.
const scrollIntoView = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '';
  scrollIntoView.mockReset();
  Element.prototype.scrollIntoView = scrollIntoView;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('anchorProps', () => {
  it('spreads to the data attribute focusAnchor looks up', () => {
    expect(anchorProps('stripe-key')).toEqual({ 'data-assistant-anchor': 'stripe-key' });
  });
});

describe('focusAnchor', () => {
  it('waits for the element to render, then scrolls, focuses and rings it for a while', async () => {
    // The page is still rendering after navigate: the anchor shows up 300 ms later.
    const pending = focusAnchor('stripe-key');
    let settled: boolean | null = null;
    void pending.then((v) => { settled = v; });

    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBeNull();

    const input = document.createElement('input');
    Object.assign(input.dataset, { assistantAnchor: 'stripe-key' });
    document.body.appendChild(input);

    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
    expect(document.activeElement).toBe(input);
    expect(input.classList.contains(ASSISTANT_FOCUS_RING_CLASS)).toBe(true);

    await vi.advanceTimersByTimeAsync(ASSISTANT_FOCUS_RING_MS);
    expect(input.classList.contains(ASSISTANT_FOCUS_RING_CLASS)).toBe(false);
  });

  it('focuses the first focusable descendant when the anchor is a container', async () => {
    const box = document.createElement('div');
    Object.assign(box.dataset, { assistantAnchor: 'deploy-environments' });
    const label = document.createElement('span');
    const button = document.createElement('button');
    box.append(label, button);
    document.body.appendChild(box);

    const found = focusAnchor('deploy-environments');
    await vi.advanceTimersByTimeAsync(0);
    expect(await found).toBe(true);
    expect(document.activeElement).toBe(button);
    // The ring outlines the anchor the model asked for, not the control inside it.
    expect(box.classList.contains(ASSISTANT_FOCUS_RING_CLASS)).toBe(true);
    expect(button.classList.contains(ASSISTANT_FOCUS_RING_CLASS)).toBe(false);
  });

  it('resolves false — never throws — when the anchor never renders', async () => {
    const pending = focusAnchor('stripe-key', { attempts: 3, intervalMs: 10 });
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toBe(false);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('resolves false when the highlight itself fails, so the navigation that already happened stands', async () => {
    const input = document.createElement('input');
    Object.assign(input.dataset, { assistantAnchor: 'stripe-key' });
    document.body.appendChild(input);
    scrollIntoView.mockImplementation(() => { throw new Error('no layout'); });

    const pending = focusAnchor('stripe-key');
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toBe(false);
  });
});
