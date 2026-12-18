import { describe, it, expect } from 'vitest';
import { isSuggestionSwipe, SUGGESTION_SWIPE_MIN_DX } from './suggestionSwipe';

const at = (x: number, y: number) => ({ x, y });

describe('isSuggestionSwipe', () => {
  it('takes a swipe to the right', () => {
    expect(isSuggestionSwipe(at(20, 100), at(140, 110))).toBe(true);
    expect(isSuggestionSwipe(at(0, 0), at(SUGGESTION_SWIPE_MIN_DX, 0))).toBe(true);
  });

  it('ignores a tap, a short drag and a swipe to the left', () => {
    expect(isSuggestionSwipe(at(50, 50), at(52, 51))).toBe(false);
    expect(isSuggestionSwipe(at(0, 0), at(SUGGESTION_SWIPE_MIN_DX - 1, 0))).toBe(false);
    expect(isSuggestionSwipe(at(200, 50), at(40, 50))).toBe(false);
  });

  it('ignores a scroll that happens to drift right', () => {
    expect(isSuggestionSwipe(at(20, 300), at(90, 100))).toBe(false);
    expect(isSuggestionSwipe(at(20, 100), at(120, 151))).toBe(false);
  });
});
