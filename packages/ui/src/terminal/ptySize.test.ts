import { describe, it, expect } from 'vitest';
import { PtySizeSync, measuredTerminalSize, type TerminalSize } from './ptySize';

function setup({ canReport = true } = {}) {
  const reported: TerminalSize[] = [];
  const followed: TerminalSize[] = [];
  const sync = new PtySizeSync({ report: (size) => { if (canReport) reported.push(size); return canReport; } });
  const follow = (size: TerminalSize) => { followed.push(size); };
  return { sync, reported, followed, follow };
}

describe('measuredTerminalSize', () => {
  it('takes a whole, positive proposal and nothing else', () => {
    expect(measuredTerminalSize({ cols: 80, rows: 24 })).toEqual({ cols: 80, rows: 24 });
    expect(measuredTerminalSize(undefined)).toBeNull();
    expect(measuredTerminalSize({ cols: NaN, rows: 24 })).toBeNull();
    expect(measuredTerminalSize({ cols: 0, rows: 24 })).toBeNull();
  });
});

describe('PtySizeSync', () => {
  it('carries this viewer\'s size with the attach, and writes the snapshot at the PTY\'s', () => {
    const { sync } = setup();
    expect(sync.attach({ cols: 80, rows: 24 })).toEqual({ cols: 80, rows: 24 });
    expect(sync.attached({ cols: 192, rows: 36, announcesResize: true })).toEqual({ cols: 192, rows: 36 });
  });

  it('writes the snapshot at the carried size when the server does not say the PTY\'s', () => {
    const { sync } = setup();
    sync.attach({ cols: 80, rows: 24 });
    expect(sync.attached({})).toEqual({ cols: 80, rows: 24 });
  });

  it('reports only a change of its own size', () => {
    const { sync, reported } = setup();
    sync.attach({ cols: 80, rows: 24 });
    sync.reportOwn({ cols: 80, rows: 24 });
    sync.reportOwn({ cols: 100, rows: 30 });
    sync.reportOwn({ cols: 100, rows: 30 });
    expect(reported).toEqual([{ cols: 100, rows: 30 }]);
  });

  describe('against a server that announces every PTY size', () => {
    it('follows announcements only — never its own reports', () => {
      const { sync, reported, followed, follow } = setup();
      sync.attach({ cols: 80, rows: 24 });
      sync.attached({ cols: 80, rows: 24, announcesResize: true });
      sync.streaming(follow);
      sync.reportOwn({ cols: 100, rows: 30 });
      expect(reported).toEqual([{ cols: 100, rows: 30 }]);
      expect(followed).toEqual([]);
      sync.announced({ cols: 100, rows: 30 });
      expect(followed).toEqual([{ cols: 100, rows: 30 }]);
    });

    it('drops a size reported while attaching: the announcement will come', () => {
      const { sync, followed, follow } = setup();
      sync.attach({ cols: 80, rows: 24 });
      sync.reportOwn({ cols: 100, rows: 30 });
      sync.attached({ cols: 192, rows: 36, announcesResize: true });
      sync.streaming(follow);
      expect(followed).toEqual([]);
    });
  });

  describe('against an older server, which announces only when the PTY is shared', () => {
    it('takes each size it reports, and the announcements after it', () => {
      const { sync, followed, follow } = setup();
      sync.attach({ cols: 80, rows: 24 });
      sync.attached({ cols: 80, rows: 24 });
      sync.streaming(follow);
      sync.reportOwn({ cols: 100, rows: 30 });
      sync.announced({ cols: 90, rows: 20 });
      expect(followed).toEqual([{ cols: 100, rows: 30 }, { cols: 90, rows: 20 }]);
    });

    it('takes a size reported while attaching once the stream is live', () => {
      const { sync, followed, follow } = setup();
      sync.attach({ cols: 80, rows: 24 });
      sync.reportOwn({ cols: 100, rows: 30 });
      sync.attached({ cols: 192, rows: 36 });
      sync.streaming(follow);
      expect(followed).toEqual([{ cols: 100, rows: 30 }]);
    });
  });

  it('a read-only viewer reports nothing and takes nothing of its own', () => {
    const { sync, reported, followed, follow } = setup({ canReport: false });
    sync.attach({ cols: 80, rows: 24 });
    sync.attached({ cols: 80, rows: 24 });
    sync.streaming(follow);
    sync.reportOwn({ cols: 100, rows: 30 });
    expect(reported).toEqual([]);
    expect(followed).toEqual([]);
    sync.announced({ cols: 90, rows: 20 });
    expect(followed).toEqual([{ cols: 90, rows: 20 }]);
  });

  it('follows nothing once detached, and a new attach starts clean', () => {
    const { sync, reported, followed, follow } = setup();
    sync.attach({ cols: 80, rows: 24 });
    sync.attached({ cols: 80, rows: 24 });
    sync.streaming(follow);
    sync.detach();
    sync.announced({ cols: 90, rows: 20 });
    expect(followed).toEqual([]);
    // Re-attaching without a measurement: the server holds no size of ours.
    sync.attach(null);
    sync.reportOwn({ cols: 80, rows: 24 });
    expect(reported).toEqual([{ cols: 80, rows: 24 }]);
  });
});
