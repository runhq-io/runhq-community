import { describe, it, expect } from 'vitest';
import { buildWrappedLine, sliceCommandOutput, pollForOutput, pollForQuiescence } from './terminalCapture.js';

describe('sliceCommandOutput', () => {
  // Simulated scrollback: echoed input line (literal %d), then printed sentinels.
  function scrollbackFor(token: string, stdout: string, code: number): string {
    const echo =
      `$ printf '__RUNHQ_BOC_${token}__\\n'; echo x; printf '__RUNHQ_EOC_${token}__%d__\\n' "$?"`;
    return [
      echo,
      `__RUNHQ_BOC_${token}__`,
      stdout,
      `__RUNHQ_EOC_${token}__${code}__`,
      '$ ',
    ].join('\n');
  }

  it('returns null output/exitCode when the end sentinel has not appeared', () => {
    const r = sliceCommandOutput(`$ run\n__RUNHQ_BOC_t__\npartial`, 't');
    expect(r).toEqual({ output: null, exitCode: null });
  });

  it('slices stdout between the printed sentinels, excluding the echoed input line', () => {
    const r = sliceCommandOutput(scrollbackFor('t', 'RESUME', 0), 't');
    expect(r.output).toBe('RESUME');
    expect(r.exitCode).toBe(0);
  });

  it('parses a non-zero exit code', () => {
    const r = sliceCommandOutput(scrollbackFor('t', 'NEW', 1), 't');
    expect(r.output).toBe('NEW');
    expect(r.exitCode).toBe(1);
  });

  it('isolates this run on a shared session with prior output', () => {
    const prior = `$ echo old\nOLD_OUTPUT\n$ `;
    const sb = prior + scrollbackFor('t2', 'CURRENT', 0);
    const r = sliceCommandOutput(sb, 't2');
    expect(r.output).toBe('CURRENT');
    expect(r.exitCode).toBe(0);
  });

  it('handles empty stdout', () => {
    const r = sliceCommandOutput(scrollbackFor('t', '', 0), 't');
    expect(r.output).toBe('');
    expect(r.exitCode).toBe(0);
  });

  it('returns from-start output + exitCode when the begin sentinel was truncated away', () => {
    // EOC present, BOC evicted by clean-log truncation: best-effort tail of output.
    const r = sliceCommandOutput(`tail of huge output\n__RUNHQ_EOC_t__0__\n$ `, 't');
    expect(r.output).toBe('tail of huge output');
    expect(r.exitCode).toBe(0);
  });

  it('handles CRLF line endings from real PTY output', () => {
    const sb = `__RUNHQ_BOC_t__\r\nRESUME\r\n__RUNHQ_EOC_t__0__\r\n`;
    const r = sliceCommandOutput(sb, 't');
    expect(r.output).toBe('RESUME');
    expect(r.exitCode).toBe(0);
  });

  it('uses the LAST end sentinel when the command stdout contains a look-alike', () => {
    // A command that echoes a string resembling the end sentinel; the real
    // terminator is always printed last, so slicing must anchor on the last EOC.
    const sb =
      `__RUNHQ_BOC_t__\n` +
      `echo __RUNHQ_EOC_t__999__\n` +   // appears in the command's own stdout
      `__RUNHQ_EOC_t__0__\n$ `;          // the real terminator, printed last
    const r = sliceCommandOutput(sb, 't');
    expect(r.exitCode).toBe(0);
    expect(r.output).toBe('echo __RUNHQ_EOC_t__999__');
  });
});

describe('buildWrappedLine', () => {
  it('wraps the command with begin/end sentinels and captures $? after the command', () => {
    const { wrapped, token } = buildWrappedLine('echo hi', 'abc123');
    expect(token).toBe('abc123');
    expect(wrapped).toBe(
      "printf '__RUNHQ_BOC_abc123__\\n'; echo hi; printf '__RUNHQ_EOC_abc123__%d__\\n' \"$?\"",
    );
  });

  it('treats && within the command as part of the command, not as a sentinel delimiter', () => {
    const { wrapped } = buildWrappedLine("cd '/some dir' && pwd", 'tok9');
    expect(wrapped).toBe(
      "printf '__RUNHQ_BOC_tok9__\\n'; cd '/some dir' && pwd; printf '__RUNHQ_EOC_tok9__%d__\\n' \"$?\"",
    );
  });
});

describe('pollForOutput', () => {
  function readerYielding(scrollbacks: string[]): () => string {
    let i = 0;
    return () => scrollbacks[Math.min(i++, scrollbacks.length - 1)] ?? '';
  }

  it('resolves with output + exitCode once the end sentinel appears', async () => {
    const tok = 'tk';
    const done = `__RUNHQ_BOC_${tok}__\nDONE\n__RUNHQ_EOC_${tok}__0__`;
    const read = readerYielding(['', '', done]);
    const r = await pollForOutput(read, tok, {
      timeoutMs: 1000,
      pollIntervalMs: 1,
    });
    expect(r).toEqual({ output: 'DONE', exitCode: 0, timedOut: false });
  });

  it('times out with best-effort partial output and exitCode null', async () => {
    const tok = 'tk';
    const partial = `__RUNHQ_BOC_${tok}__\nhalf-written`;
    const read = () => partial; // end sentinel never arrives
    const r = await pollForOutput(read, tok, {
      timeoutMs: 20,
      pollIntervalMs: 5,
    });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(r.output).toBe('half-written');
  });

  it('stops promptly and returns partial when the signal aborts', async () => {
    const tok = 'tk';
    const ac = new AbortController();
    const read = () => `__RUNHQ_BOC_${tok}__\nstarted`;
    const p = pollForOutput(read, tok, {
      timeoutMs: 10_000,
      pollIntervalMs: 5,
      signal: ac.signal,
    });
    ac.abort();
    const r = await p;
    expect(r.timedOut).toBe(true);
    expect(r.output).toBe('started');
    expect(r.exitCode).toBeNull();
  });
});

describe('pollForQuiescence', () => {
  it('resolves once new output beyond sinceLength appears and stays quiet', async () => {
    let log = 'old';
    setTimeout(() => { log = 'old+new output'; }, 20);
    const t0 = Date.now();
    await pollForQuiescence(() => log, {
      timeoutMs: 5_000, pollIntervalMs: 5, quietMs: 40, sinceLength: 3,
    });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1_000);        // returned on quiescence, not timeout
    expect(elapsed).toBeGreaterThanOrEqual(40); // honored the quiet window
  });

  it('keeps waiting while output is still growing, then resolves when it settles', async () => {
    let log = '';
    const grower = setInterval(() => { log += 'x'; }, 10);
    setTimeout(() => clearInterval(grower), 80);
    const t0 = Date.now();
    await pollForQuiescence(() => log, {
      timeoutMs: 5_000, pollIntervalMs: 5, quietMs: 40, sinceLength: 0,
    });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80); // didn't return mid-growth
  });

  it('resolves at the deadline when no new output ever appears', async () => {
    const t0 = Date.now();
    await pollForQuiescence(() => 'static', {
      timeoutMs: 60, pollIntervalMs: 5, quietMs: 20, sinceLength: 6,
    });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
  });

  it('resolves promptly on abort', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    const t0 = Date.now();
    await pollForQuiescence(() => 'static', {
      timeoutMs: 5_000, pollIntervalMs: 5, quietMs: 20, sinceLength: 6, signal: ac.signal,
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});
