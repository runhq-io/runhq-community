// @vitest-environment jsdom
import React, { useState } from 'react';
import { describe, expect, it, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FilterSelect, SegmentedControl, SubTabs } from './crmControls';

afterEach(cleanup);

const OPTIONS = [{ id: 'a', label: 'Open' }, { id: 'b', label: 'Waiting' }, { id: 'c', label: 'All' }] as const;
type Id = (typeof OPTIONS)[number]['id'];

const Filter: React.FC = () => {
  const [value, setValue] = useState<Id>('a');
  return <SegmentedControl label="Show" options={OPTIONS} value={value} onChange={setValue} />;
};

describe('SegmentedControl — a filter', () => {
  it('is one radio group: one checked, the only one in the tab order; arrows move it and wrap', () => {
    render(<Filter />);
    expect(screen.getByRole('radiogroup', { name: 'Show' })).toBeTruthy();
    const checked = () => screen.getAllByRole('radio').filter((r) => r.getAttribute('aria-checked') === 'true').map((r) => r.textContent);
    expect(checked()).toEqual(['Open']);
    expect(screen.getAllByRole('radio').map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Open' }), { key: 'ArrowLeft' });
    expect(checked()).toEqual(['All']);
    expect(document.activeElement?.textContent).toBe('All');
    fireEvent.keyDown(screen.getByRole('radio', { name: 'All' }), { key: 'ArrowRight' });
    expect(checked()).toEqual(['Open']);
    fireEvent.click(screen.getByRole('radio', { name: 'Waiting' }));
    expect(checked()).toEqual(['Waiting']);
  });
});

describe('SubTabs — a section’s views', () => {
  it('is a tab list, not a filter', () => {
    render(<SubTabs label="Messages or tours" tabs={OPTIONS} value="b" onChange={() => {}} />);
    expect(screen.getByRole('tablist', { name: 'Messages or tours' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Waiting' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('radio')).toBeNull();
  });
});

const STAGES = [{ id: '', label: 'Every stage' }, { id: 'lead', label: 'Lead' }, { id: 'converted', label: 'Converted' }] as const;
type StageId = (typeof STAGES)[number]['id'];

const StageMenu: React.FC<{ onEdit?: () => void }> = ({ onEdit }) => {
  const [value, setValue] = useState<StageId>('');
  return (
    <FilterSelect
      label="Stage"
      options={STAGES}
      value={value}
      onChange={setValue}
      allId=""
      action={onEdit && { label: 'Edit stages…', onClick: onEdit }}
      testId="stage"
    />
  );
};

describe('FilterSelect — one dropdown, not a row of pills', () => {
  it('shows only its trigger until opened; the trigger names the choice while it narrows', () => {
    render(<StageMenu />);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByText('Lead')).toBeNull();
    const trigger = screen.getByTestId('stage');
    expect(trigger.textContent).toBe('Stage');
    fireEvent.click(trigger);
    expect(screen.getByRole('option', { name: 'Every stage' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('option', { name: 'Lead' }));
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger.textContent).toBe('Stage: Lead');
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('option', { name: 'Every stage' }));
    expect(trigger.textContent).toBe('Stage');
  });

  it('is driven from the keyboard: arrows open and move, Enter picks, Escape closes', () => {
    render(<StageMenu />);
    const trigger = screen.getByTestId('stage');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const list = screen.getByRole('listbox', { name: 'Stage' });
    expect(document.activeElement).toBe(list);
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(list.getAttribute('aria-activedescendant')).toBe('stage-converted');
    fireEvent.keyDown(list, { key: 'Enter' });
    expect(trigger.textContent).toBe('Stage: Converted');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger.textContent).toBe('Stage: Converted');
  });

  it('ends its menu with the action it was given', () => {
    let edited = 0;
    render(<StageMenu onEdit={() => { edited += 1; }} />);
    fireEvent.click(screen.getByTestId('stage'));
    fireEvent.click(screen.getByRole('button', { name: 'Edit stages…' }));
    expect(edited).toBe(1);
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});
