// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { BuildPromptComposer } from './BuildPromptComposer';

// react-i18next mock: t() returns the key (matches sibling component tests).
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const putUiPreference = vi.fn();
vi.mock('@/api/userPreferences', () => ({
  getUiPreferences: vi.fn().mockResolvedValue(null),
  putUiPreference: (...args: unknown[]) => putUiPreference(...args),
}));

const onLaunch = vi.fn();

beforeEach(() => {
  localStorage.clear();
  onLaunch.mockReset();
  putUiPreference.mockReset().mockResolvedValue(null);
});
afterEach(cleanup);

const promptBox = () => screen.getByRole('textbox', { name: 'buildHeadline' });
const nameBox = () => screen.getByLabelText('buildProjectNameLabel') as HTMLInputElement;
const type = (text: string) => fireEvent.change(promptBox(), { target: { value: text } });

describe('BuildPromptComposer', () => {
  it('cannot be submitted until something has been described', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} />);
    const button = screen.getByText('buildStart').closest('button')!;
    expect(button.hasAttribute('disabled')).toBe(true);

    type('a habit tracker');
    expect(button.hasAttribute('disabled')).toBe(false);
  });

  it('leaves the project name blank until something has been described', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} />);
    // The fallback name is an answer to a real prompt, not a pre-filled default.
    expect(nameBox().value).toBe('');
    expect(nameBox().placeholder).toBe('New Project');
  });

  it('names the project from the prompt as it is typed', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} />);
    type('build me a habit tracker with streaks');
    expect(nameBox().value).toBe('Habit Tracker');

    type('a recipe box for my family');
    expect(nameBox().value).toBe('Recipe Box');
  });

  it('stops tracking the prompt once the user names the project themselves', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} />);
    type('a habit tracker');
    fireEvent.change(nameBox(), { target: { value: 'Streaks' } });
    type('a completely different idea');

    expect(nameBox().value).toBe('Streaks');
    fireEvent.click(screen.getByText('buildStart'));
    expect(onLaunch).toHaveBeenCalledWith(expect.objectContaining({ projectName: 'Streaks' }));
  });

  it('hands the prompt over verbatim, with the derived name and default coder', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} />);
    type('  a habit tracker with streaks  ');
    fireEvent.click(screen.getByText('buildStart'));

    expect(onLaunch).toHaveBeenCalledWith({
      prompt: 'a habit tracker with streaks',
      projectName: 'Habit Tracker',
      coder: 'claude-code',
    });
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('fills the prompt from a starter example', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} />);
    fireEvent.click(screen.getByText('buildExample1'));
    expect((promptBox() as HTMLTextAreaElement).value).toBe('buildExample1');
  });

  it('re-derives the name after an example replaces a name the user had NOT touched', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} />);
    type('a habit tracker');
    expect(nameBox().value).toBe('Habit Tracker');
    fireEvent.click(screen.getByText('buildExample1'));
    // The mocked t() returns the key, so the derived name follows from that.
    expect(nameBox().value).not.toBe('Habit Tracker');
  });

  it('submits on the create shortcut, not on a bare Enter', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} />);
    type('a habit tracker');

    fireEvent.keyDown(promptBox(), { key: 'Enter' });
    expect(onLaunch).not.toHaveBeenCalled();

    fireEvent.keyDown(promptBox(), { key: 'Enter', metaKey: true });
    expect(onLaunch).toHaveBeenCalledTimes(1);
  });

  it('locks the form and shows progress while a launch is in flight', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} submitting />);
    expect(screen.getByText('buildStarting')).toBeTruthy();
    expect((promptBox() as HTMLTextAreaElement).disabled).toBe(true);
  });

  describe('initialIntent — a prompt the user already typed', () => {
    it('opens on it and launches it unchanged', () => {
      render(<BuildPromptComposer onLaunch={onLaunch} initialIntent={{ prompt: 'a recipe box', projectName: 'Recipe Box', coder: 'codex' }} />);
      expect((promptBox() as HTMLTextAreaElement).value).toBe('a recipe box');
      expect(nameBox().value).toBe('Recipe Box');
      fireEvent.click(screen.getByText('buildStart'));
      expect(onLaunch).toHaveBeenCalledWith({ prompt: 'a recipe box', projectName: 'Recipe Box', coder: 'claude-code' });
    });

    it('a derived name keeps tracking the prompt; a name the user chose does not', () => {
      const { unmount } = render(<BuildPromptComposer onLaunch={onLaunch} initialIntent={{ prompt: 'a recipe box', projectName: 'Recipe Box', coder: 'codex' }} />);
      type('a habit tracker');
      expect(nameBox().value).toBe('Habit Tracker');
      unmount();

      render(<BuildPromptComposer onLaunch={onLaunch} initialIntent={{ prompt: 'a recipe box', projectName: 'Family Cookbook', coder: 'codex' }} />);
      type('a habit tracker');
      expect(nameBox().value).toBe('Family Cookbook');
    });
  });

  it('shows a failed launch above the button', () => {
    render(<BuildPromptComposer onLaunch={onLaunch} error="agent unavailable" />);
    expect(screen.getByText('agent unavailable')).toBeTruthy();
  });
});
