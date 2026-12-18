// @vitest-environment jsdom
/**
 * The PR description panel — GitHub's markdown body, rendered in the workspace.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PrDescription } from './PrDescription';

/**
 * jsdom computes no layout, so the measured height of the rendered description
 * is staged here — the component reads it from the bounding rect (sub-pixel
 * truth; `scrollHeight` would round a 260.4px body down to 260 and clip it in
 * silence).
 */
const mockContentHeight = (height: number) =>
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ height, width: 600, top: 0, left: 0, right: 600, bottom: height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
  );

describe('PrDescription', () => {
  it('renders the body as markdown, not as raw text', () => {
    render(
      <PrDescription
        state={{ status: 'ready', body: '## Why\n\nFixes **the thing**.\n\n- [x] tested\n- [ ] documented' }}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Why' })).toBeTruthy();
    expect(screen.getByText('the thing').tagName).toBe('STRONG');
    // GFM task lists — the checkbox state the author left behind is meaningful.
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    expect(boxes.every((b) => b.disabled)).toBe(true);
  });

  it('opens links in a new tab', () => {
    render(<PrDescription state={{ status: 'ready', body: 'See [the issue](https://example.com/1).' }} onRetry={vi.fn()} />);
    const link = screen.getByRole('link', { name: 'the issue' }) as HTMLAnchorElement;
    expect(link.href).toBe('https://example.com/1');
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
  });

  it('neutralises a javascript: link in a description', () => {
    const { container } = render(
      <PrDescription state={{ status: 'ready', body: '[click me](javascript:alert(1))' }} onRetry={vi.fn()} />,
    );
    // The label survives; the scheme does not — and what is left is not a link
    // at all, so it can't navigate anywhere when clicked.
    expect(screen.getByText('click me')).toBeTruthy();
    expect(container.querySelectorAll('a')).toHaveLength(0);
  });

  it('never renders a non-https IMAGE url — inline or as a link to open', () => {
    // The image path needs its own scheme coverage: an image the policy refuses
    // to LOAD still used to reach an `<a href>`, and "not loadable" is not the
    // same claim as "safe to click". react-markdown blanks javascript:/data:
    // before this component sees them, but its safe-list passes mailto:, irc:
    // and plain http: — none of which belong behind an "open this image" link.
    const hostile = [
      '![x](javascript:alert(document.cookie))',
      '![x](JaVaScRiPt:alert(1))',
      '![x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
      '![x](vbscript:msgbox(1))',
      '![x](mailto:a@b.c)',
      '![x](irc://evil.example/x)',
      '![x](http://evil.example/x.png)',
      '[![x](javascript:alert(1))](https://ok.example)',
    ];
    for (const body of hostile) {
      const view = render(
        <PrDescription state={{ status: 'ready', body }} onRetry={vi.fn()} prUrl="https://github.com/o/r/pull/7" baseRef="main" />,
      );
      const urls = [
        ...[...view.container.querySelectorAll('a')].map((a) => a.getAttribute('href')),
        ...[...view.container.querySelectorAll('img')].map((i) => i.getAttribute('src')),
      ];
      // The one https URL in the set is the enclosing link of the last case.
      expect({ body, urls }).toEqual({ body, urls: urls.filter((u) => u?.startsWith('https://')) });
      view.unmount();
    }
  });

  it('keeps the caption of an image it will neither load nor link', () => {
    const { container } = render(
      <PrDescription state={{ status: 'ready', body: '![a diagram](http://evil.example/x.png)' }} onRetry={vi.fn()} />,
    );
    expect(screen.getByText('a diagram')).toBeTruthy();
    expect(container.querySelectorAll('a, img')).toHaveLength(0);
  });

  it('does not render raw HTML embedded in a description', () => {
    // A PR body is written by whoever opened the pull request — untrusted input.
    const { container } = render(
      <PrDescription state={{ status: 'ready', body: 'hi <img src=x onerror="alert(1)"> there' }} onRetry={vi.fn()} />,
    );
    expect(container.querySelector('img')).toBeNull();
  });

  it('loads a GitHub-hosted screenshot inline but never a third-party one', () => {
    const { container } = render(
      <PrDescription
        state={{
          status: 'ready',
          body: '![shot](https://user-images.githubusercontent.com/1/a.png)\n\n![beacon](https://attacker.example/id.png)',
        }}
        onRetry={vi.fn()}
        prUrl="https://github.com/o/r/pull/7"
        baseRef="main"
      />,
    );
    const imgs = [...container.querySelectorAll('img')];
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual(['https://user-images.githubusercontent.com/1/a.png']);
    // The third-party image is offered as a link instead — no request on open.
    const link = screen.getByRole('link', { name: /beacon/i }) as HTMLAnchorElement;
    expect(link.href).toBe('https://attacker.example/id.png');
  });

  it('resolves repository-relative links against the PR’s repo, not the app', () => {
    render(
      <PrDescription
        state={{ status: 'ready', body: 'See [the design](docs/design.md).' }}
        onRetry={vi.fn()}
        prUrl="https://github.com/o/r/pull/7"
        baseRef="main"
      />,
    );
    expect((screen.getByRole('link', { name: 'the design' }) as HTMLAnchorElement).href)
      .toBe('https://github.com/o/r/blob/main/docs/design.md');
  });

  it('renders nothing while loading, when idle, or with no description', () => {
    const { container: loading } = render(<PrDescription state={{ status: 'loading' }} onRetry={vi.fn()} />);
    expect(loading.innerHTML).toBe('');
    const { container: idle } = render(<PrDescription state={{ status: 'idle' }} onRetry={vi.fn()} />);
    expect(idle.innerHTML).toBe('');
    const { container: none } = render(<PrDescription state={{ status: 'ready', body: null }} onRetry={vi.fn()} />);
    expect(none.innerHTML).toBe('');
    const { container: blank } = render(<PrDescription state={{ status: 'ready', body: '   \n' }} onRetry={vi.fn()} />);
    expect(blank.innerHTML).toBe('');
  });

  it('offers a retry when the description could not be loaded', () => {
    const onRetry = vi.fn();
    render(<PrDescription state={{ status: 'error' }} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('collapses a long description behind a "Show more" toggle', () => {
    // The height is staged (see mockContentHeight) — this asserts the toggle's
    // behaviour, not the layout.
    const spy = mockContentHeight(4000);
    try {
      render(<PrDescription state={{ status: 'ready', body: 'a very long body' }} onRetry={vi.fn()} />);
      const toggle = screen.getByRole('button', { name: 'Show more' });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(toggle);
      expect(screen.getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');
    } finally {
      spy.mockRestore();
    }
  });

  it('shows a short description in full — no toggle', () => {
    const spy = mockContentHeight(40);
    try {
      render(<PrDescription state={{ status: 'ready', body: 'short' }} onRetry={vi.fn()} />);
      expect(screen.queryByRole('button', { name: /show (more|less)/i })).toBeNull();
      expect(screen.getByText('short')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('measures the body in a block formatting context', () => {
    // Verified in Chromium: without `flow-root` the first/last block's vertical
    // margins collapse OUT of this element, so it measures ~12px short of what
    // the clamp has to fit — a 268px body sat in the 260px box with no "Show
    // more" and 8px silently cut off. jsdom performs no layout, so the guard
    // here is the class that establishes the context.
    const { container } = render(<PrDescription state={{ status: 'ready', body: '- a\n- b' }} onRetry={vi.fn()} />);
    const content = container.querySelector('section > div > div');
    expect(content?.className).toContain('flow-root');
  });

  it('offers the toggle for a body that only just overflows the clamp', () => {
    // The boundary is where silent clipping hides: a body one pixel past the
    // clamp is cut off, so the toggle has to appear — no slack.
    const cases: Array<[number, boolean]> = [[260, false], [260.4, true], [261, true]];
    for (const [height, expected] of cases) {
      const spy = mockContentHeight(height);
      try {
        const view = render(<PrDescription state={{ status: 'ready', body: `body at ${height}` }} onRetry={vi.fn()} />);
        expect(!!view.queryByRole('button', { name: 'Show more' })).toBe(expected);
        view.unmount();
      } finally {
        spy.mockRestore();
      }
    }
  });
});
