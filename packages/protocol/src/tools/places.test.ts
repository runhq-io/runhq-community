import { describe, expect, it } from 'vitest';
import {
  defaultToolSection, isToolPlace, resolveToolDestination, resolveToolPlace, toolPlaceIds, toolPlaceLabel,
  toolPlaceSection, toolPlaceView, toolPlaces,
} from './places.js';

describe('a tool that is one page', () => {
  it('has no places, and nothing resolves into it', () => {
    expect(toolPlaces('jobs')).toBeUndefined();
    expect(toolPlaceIds('jobs')).toEqual([]);
    expect(defaultToolSection('jobs')).toBeUndefined();
    expect(isToolPlace('jobs', 'inbox')).toBe(false);
    expect(resolveToolDestination('jobs', 'inbox')).toBeUndefined();
    expect(resolveToolPlace('jobs', 'inbox')).toBeUndefined();
    expect(toolPlaceSection('jobs', 'inbox')).toBeUndefined();
    expect(toolPlaceView('jobs', 'inbox')).toBeNull();
    expect(toolPlaceLabel('jobs', 'inbox')).toBe('inbox');
  });
});
