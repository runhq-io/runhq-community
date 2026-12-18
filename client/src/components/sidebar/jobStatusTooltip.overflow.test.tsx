// @vitest-environment jsdom
/**
 * A job status tooltip keeps its detail INSIDE the bubble.
 *
 * The report was a screenshot of a job row's hover card with the raw audit
 * error painted straight across the page to the right of it. The bubble itself
 * was the right size — `max-w-[20rem]`, 320px, exactly as designed; what
 * escaped it was the detail.
 *
 * Root cause, measured in Chromium rather than reasoned about: the detail is a
 * flex item of the badge+detail row, and a flex item's default
 * `min-width: auto` floors its width at its MIN-CONTENT width. For prose that
 * is one word wide and invisible. For the detail that reported it — a raw
 * `claude returned no result event (exit 130): {"type":"system",…}` blob whose
 * only soft-wrap opportunities are the hyphens inside UUIDs — min-content was
 * 605px, so the item was laid out 605px wide in a 320px bubble. The bubble's
 * `break-words` could not save it: `overflow-wrap: break-word` explicitly does
 * NOT reduce min-content width, so no line ever overflowed and the rule never
 * fired.
 *
 * `min-w-0` removes that floor. Re-measured with the same content: 605px → 302px,
 * 9px clear of the bubble's inner edge, with the JSON wrapped across lines.
 *
 * This asserts the class because the class IS the fix — jsdom has no layout, so
 * the geometry it stands for cannot be asserted here. Anything that drops it
 * puts the bug back.
 */
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { jobStatusTooltip } from './jobListParts';

/** The error from the report, verbatim enough to have no break opportunities. */
const RAW_AUDIT_ERROR =
  'claude returned no result event (exit 130): ...}'
  + '{"type":"system","subtype":"thinking_tokens","estimated_tokens":9800,'
  + '"estimated_tokens_delta":50,"session_id":"0e000019-0000-4000-8000-000000000000"}';

const markup = (detail: string) =>
  renderToStaticMarkup(<>{jobStatusTooltip('Audit error', 'border-slate-600', detail)}</>);

describe('jobStatusTooltip', () => {
  it('lets the detail shrink below its min-content width', () => {
    const html = markup(RAW_AUDIT_ERROR);
    const detail = html.slice(html.indexOf(RAW_AUDIT_ERROR.slice(0, 20)) - 60);
    expect(detail).toContain('min-w-0');
  });

  it('holds for an ordinary one-line detail too — the rule is not conditional', () => {
    expect(markup('Merged 2d ago')).toContain('<span class="min-w-0">Merged 2d ago</span>');
  });

  /**
   * NOT `break-all`. That also fixes the width — it is one of the rules that
   * does shrink min-content — but it applies to every detail, and would chop
   * ordinary words mid-letter ("Mer/ged 2d ago"). The rule wanted is "break
   * only what cannot fit": `break-word` (inherited from the bubble) + `min-w-0`.
   */
  it('does not break ordinary words mid-letter', () => {
    expect(markup('Merged 2d ago')).not.toContain('break-all');
  });

  it('still leads with the badge, which never shrinks', () => {
    const html = markup('Merged 2d ago');
    expect(html.indexOf('Audit error')).toBeLessThan(html.indexOf('Merged 2d ago'));
    expect(html).toContain('shrink-0');
  });
});
