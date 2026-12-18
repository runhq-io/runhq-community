// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { Avatar, GuestAvatar } from './Avatar';

describe('Avatar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  it('renders an <img> when imageUrl is provided', () => {
    act(() => { root.render(<Avatar name="Alice" imageUrl="https://example.com/a.png" />); });
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('https://example.com/a.png');
    expect(img!.getAttribute('alt')).toBe('Alice');
    expect(container.textContent).not.toContain('A');
  });

  it('falls back to colored initial when imageUrl is missing', () => {
    act(() => { root.render(<Avatar name="Alice" />); });
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('A');
  });

  it('falls back to colored initial when the image errors', () => {
    act(() => { root.render(<Avatar name="Alice" imageUrl="https://example.com/broken.png" />); });
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    act(() => { img!.dispatchEvent(new Event('error')); });
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('A');
  });
});

describe('GuestAvatar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  it('renders a User icon inside a neutral circle', () => {
    act(() => { root.render(<GuestAvatar size="xs" />); });
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    const wrapper = svg!.parentElement!;
    expect(wrapper.className).toContain('rounded-full');
    expect(wrapper.className).toContain('bg-slate-700');
  });
});
