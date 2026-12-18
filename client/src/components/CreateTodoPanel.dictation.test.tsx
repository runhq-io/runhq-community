// @vitest-environment jsdom
/**
 * Dictating a task's description: the mic beside the description field fills
 * it the way the chat composer's does, and what is sent is what is on screen.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { CreateTodoPanel } from './CreateTodoPanel';
import { FakeRecognition, installFakeSpeechRecognition, uninstallFakeSpeechRecognition } from '../test/fakeSpeechRecognition';

beforeEach(installFakeSpeechRecognition);
afterEach(uninstallFakeSpeechRecognition);

function renderPanel() {
  const onCreate = vi.fn(async () => true);
  render(<CreateTodoPanel onClose={vi.fn()} onCreate={onCreate} />);
  return { onCreate, description: screen.getByPlaceholderText('Add a description…') as HTMLTextAreaElement, mic: screen.getByRole('button', { name: 'Dictate' }) };
}

describe('CreateTodoPanel — dictating the description', () => {
  it('writes the spoken words after what was typed and revises the interim tail', () => {
    const { description, mic } = renderPanel();
    fireEvent.change(description, { target: { value: 'Fix the' } });
    fireEvent.click(mic);
    expect(mic.getAttribute('aria-pressed')).toBe('true');
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'login', final: false }]));
    expect(description.value).toBe('Fix the login');
    act(() => rec.results([{ text: 'login page', final: true }, { text: 'on mobile', final: false }]));
    expect(description.value).toBe('Fix the login page on mobile');
    // Focus goes back to the field, so Ctrl+Enter still submits.
    expect(document.activeElement).toBe(description);
  });

  it('keeps the newest dictated words in view, but leaves a hand edit where it is', () => {
    const { description, mic } = renderPanel();
    // jsdom has no layout: give the field content taller than itself and
    // record where it is scrolled to.
    Object.defineProperty(description, 'scrollHeight', { configurable: true, get: () => 480 });
    let scrollTop = 0;
    Object.defineProperty(description, 'scrollTop', { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v; } });
    fireEvent.click(mic);
    act(() => FakeRecognition.instances[0].results([{ text: 'a long dictated description', final: false }]));
    expect(scrollTop).toBe(480);
    scrollTop = 0;
    fireEvent.change(description, { target: { value: 'typed by hand' } });
    expect(scrollTop).toBe(0);
  });

  it('stops listening on a second press', () => {
    const { mic } = renderPanel();
    fireEvent.click(mic);
    fireEvent.click(mic);
    expect(FakeRecognition.instances[0].stop).toHaveBeenCalledTimes(1);
  });

  it('keeps listening while the user types, keeping what was typed and adding what is said next', () => {
    const { description, mic } = renderPanel();
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'hello', final: false }]));
    fireEvent.change(description, { target: { value: 'hello there' } });
    expect(rec.abort).not.toHaveBeenCalled();
    expect(rec.stop).not.toHaveBeenCalled();
    expect(mic.getAttribute('aria-pressed')).toBe('true');
    act(() => rec.results([{ text: 'hello', final: true }, { text: 'world', final: false }]));
    expect(description.value).toBe('hello there world');
  });

  it('creating mid-dictation stops it first, then creates the task with everything that was said', async () => {
    const { description, mic, onCreate } = renderPanel();
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'add dark', final: false }]));
    await act(async () => {
      fireEvent.keyDown(description, { key: 'Enter', ctrlKey: true });
    });
    expect(rec.stop).toHaveBeenCalled();
    expect(rec.abort).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
    await act(async () => {
      rec.results([{ text: 'add dark mode', final: true }]);
      rec.end();
    });
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith(undefined, 'add dark mode', undefined, expect.anything(), expect.anything());
  });

  it('shows the mic disabled, saying why, where the browser cannot dictate', () => {
    uninstallFakeSpeechRecognition();
    const { mic } = renderPanel();
    expect((mic as HTMLButtonElement).disabled).toBe(true);
    expect(mic.getAttribute('title')).toBe('Dictation is not available in this browser');
  });

  it('reports a blocked microphone under the field', () => {
    const { mic } = renderPanel();
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    act(() => { rec.error('not-allowed'); rec.end(); });
    expect(screen.getByRole('alert').textContent).toContain('Microphone access is blocked');
  });
});
