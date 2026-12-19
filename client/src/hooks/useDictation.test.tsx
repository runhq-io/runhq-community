// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useState } from 'react';
import { useDictation, useFieldDictation, joinDictation, type DictationTranscript } from './useDictation';
import { FakeRecognition, installFakeSpeechRecognition, uninstallFakeSpeechRecognition, speechWindow } from '../test/fakeSpeechRecognition';

const w = speechWindow;

beforeEach(installFakeSpeechRecognition);
afterEach(uninstallFakeSpeechRecognition);

function mount() {
  const onTranscript = vi.fn<(transcript: DictationTranscript) => void>();
  const hook = renderHook(() => useDictation({ onTranscript }));
  return { ...hook, onTranscript };
}

describe('useDictation', () => {
  it('is unsupported, and start is a no-op, when the browser has no SpeechRecognition', () => {
    delete w.SpeechRecognition;
    const { result } = mount();
    expect(result.current.supported).toBe(false);
    act(() => result.current.start());
    expect(result.current.listening).toBe(false);
    expect(FakeRecognition.instances).toHaveLength(0);
  });

  it('finds the prefixed constructor Safari and older Chrome expose', () => {
    delete w.SpeechRecognition;
    w.webkitSpeechRecognition = FakeRecognition;
    const { result } = mount();
    expect(result.current.supported).toBe(true);
  });

  it('starts a continuous recognizer with interim results and reports listening', () => {
    const { result } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    expect(rec.start).toHaveBeenCalledTimes(1);
    expect(rec.continuous).toBe(true);
    expect(rec.interimResults).toBe(true);
    expect(result.current.listening).toBe(true);
  });

  it('separates what the service has settled on from the tail it is still guessing at', () => {
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'hello', final: false }]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: '', interim: 'hello' });
    act(() => rec.results([{ text: 'hello world', final: true }, { text: ' how are', final: false }]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'hello world', interim: 'how are' });
  });

  it('joins several final segments with single spaces, whatever spacing the service used', () => {
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'first sentence.', final: true }, { text: ' second one.', final: true }, { text: '', final: false }]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'first sentence. second one.', interim: '' });
  });

  // Every other engine follows the spec: each entry is its own stretch of
  // speech, so a phrase that happens to begin by repeating the last one is
  // still a phrase of its own.
  it('keeps a finished phrase when the next one starts by repeating it', () => {
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'Thank you', final: true }, { text: 'Thank you very', final: false }]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'Thank you', interim: 'Thank you very' });
    act(() => rec.results([{ text: 'Thank you', final: true }, { text: 'Thank you very much', final: true }]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'Thank you Thank you very much', interim: '' });
  });

  it('stop asks the service to finish; listening ends when it says it has', () => {
    const { result } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    act(() => result.current.stop());
    expect(rec.stop).toHaveBeenCalledTimes(1);
    // The service still delivers what it heard before the stop.
    expect(result.current.listening).toBe(true);
    act(() => rec.end());
    expect(result.current.listening).toBe(false);
  });

  it('abort discards the session at once and ignores anything the service still sends', () => {
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    act(() => result.current.abort());
    expect(rec.abort).toHaveBeenCalledTimes(1);
    expect(result.current.listening).toBe(false);
    act(() => rec.results([{ text: 'late', final: true }]));
    expect(onTranscript).not.toHaveBeenCalled();
    act(() => rec.end());
    expect(result.current.error).toBeNull();
  });

  it('a second start while listening does not open a second session', () => {
    const { result } = mount();
    act(() => result.current.start());
    act(() => result.current.start());
    expect(FakeRecognition.instances).toHaveLength(1);
    expect(FakeRecognition.instances[0].start).toHaveBeenCalledTimes(1);
  });

  it('each session is a fresh recognizer, so a new session starts from an empty transcript', () => {
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    act(() => FakeRecognition.instances[0].results([{ text: 'one', final: true }]));
    act(() => FakeRecognition.instances[0].end());
    act(() => result.current.start());
    expect(FakeRecognition.instances).toHaveLength(2);
    act(() => FakeRecognition.instances[1].results([{ text: 'two', final: false }]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: '', interim: 'two' });
  });

  it('a blocked microphone is reported in words the user can act on', () => {
    const { result } = mount();
    act(() => result.current.start());
    act(() => FakeRecognition.instances[0].error('not-allowed'));
    act(() => FakeRecognition.instances[0].end());
    expect(result.current.listening).toBe(false);
    expect(result.current.error).toMatch(/microphone/i);
    act(() => result.current.clearError());
    expect(result.current.error).toBeNull();
  });

  it('silence and the user\'s own abort are not errors', () => {
    const { result } = mount();
    act(() => result.current.start());
    act(() => FakeRecognition.instances[0].error('no-speech'));
    act(() => FakeRecognition.instances[0].end());
    expect(result.current.error).toBeNull();
    act(() => result.current.start());
    act(() => FakeRecognition.instances[1].error('aborted'));
    act(() => FakeRecognition.instances[1].end());
    expect(result.current.error).toBeNull();
  });

  it('the next start clears the previous session\'s error', () => {
    const { result } = mount();
    act(() => result.current.start());
    act(() => FakeRecognition.instances[0].error('network'));
    act(() => FakeRecognition.instances[0].end());
    expect(result.current.error).not.toBeNull();
    act(() => result.current.start());
    expect(result.current.error).toBeNull();
  });

  it('a recognizer that refuses to start is reported, not left "listening"', () => {
    const { result } = mount();
    FakeRecognition.failStart = new Error('already started');
    act(() => result.current.start());
    expect(result.current.listening).toBe(false);
    expect(result.current.error).toMatch(/could not start/i);
  });

  it('aborts a live session on unmount', () => {
    const { result, unmount } = mount();
    act(() => result.current.start());
    unmount();
    expect(FakeRecognition.instances[0].abort).toHaveBeenCalledTimes(1);
  });

  it('uses the latest onTranscript without restarting the session', () => {
    const first = vi.fn();
    const second = vi.fn();
    const hook = renderHook(({ cb }: { cb: (t: DictationTranscript) => void }) => useDictation({ onTranscript: cb }), { initialProps: { cb: first } });
    act(() => hook.result.current.start());
    hook.rerender({ cb: second });
    act(() => FakeRecognition.instances[0].results([{ text: 'hi', final: false }]));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith({ final: '', interim: 'hi' });
    expect(FakeRecognition.instances).toHaveLength(1);
  });
});

describe('useFieldDictation — finish(), what a send reads', () => {
  function mountField(initial = '') {
    return renderHook(() => {
      const [value, setValue] = useState(initial);
      return { value, dictation: useFieldDictation({ value, onChange: setValue }) };
    });
  }

  it('with nothing live, is the field\'s text at once — and never shows as finishing', async () => {
    const { result } = mountField('typed');
    const seen: boolean[] = [];
    let text: string | null = null;
    await act(async () => {
      const pending = result.current.dictation.finish();
      seen.push(result.current.dictation.finishing);
      text = await pending;
    });
    expect(text).toBe('typed');
    expect(seen).toEqual([false]);
    expect(result.current.dictation.finishing).toBe(false);
  });

  it('mid-session, stops like the mic button and answers once the last words have landed', async () => {
    const { result } = mountField('Note:');
    act(() => result.current.dictation.toggle());
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'buy', final: false }]));
    let text: string | null | undefined;
    let pending!: Promise<void>;
    act(() => { pending = result.current.dictation.finish().then((t) => { text = t; }); });
    expect(rec.stop).toHaveBeenCalledTimes(1);
    expect(rec.abort).not.toHaveBeenCalled();
    // The press registered: the send button has this to show.
    expect(result.current.dictation.finishing).toBe(true);
    await act(async () => { await Promise.resolve(); });
    expect(text).toBeUndefined();
    await act(async () => {
      rec.results([{ text: 'buy milk', final: true }]);
      rec.end();
      await pending;
    });
    expect(text).toBe('Note: buy milk');
    expect(result.current.dictation.listening).toBe(false);
    expect(result.current.dictation.finishing).toBe(false);
  });

  it('a second finish while the first waits answers null — the first caller sends', async () => {
    const { result } = mountField();
    act(() => result.current.dictation.toggle());
    const rec = FakeRecognition.instances[0];
    const answers: Array<string | null> = [];
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.dictation.finish().then((t) => { answers.push(t); });
      second = result.current.dictation.finish().then((t) => { answers.push(t); });
    });
    await act(async () => { await second; });
    expect(answers).toEqual([null]);
    await act(async () => {
      rec.results([{ text: 'hello', final: true }]);
      rec.end();
      await first;
    });
    expect(answers).toEqual([null, 'hello']);
  });

  it('an abort while waiting lets the finish go with the text as it stands', async () => {
    const { result } = mountField();
    act(() => result.current.dictation.toggle());
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'half', final: false }]));
    let text: string | null | undefined;
    let pending!: Promise<void>;
    act(() => { pending = result.current.dictation.finish().then((t) => { text = t; }); });
    await act(async () => {
      result.current.dictation.abort();
      await pending;
    });
    expect(text).toBe('half');
  });

  it('a session that fails still lets the finish go', async () => {
    const { result } = mountField();
    act(() => result.current.dictation.toggle());
    const rec = FakeRecognition.instances[0];
    let text: string | null | undefined;
    let pending!: Promise<void>;
    act(() => { pending = result.current.dictation.finish().then((t) => { text = t; }); });
    await act(async () => {
      rec.error('network');
      rec.end();
      await pending;
    });
    expect(text).toBe('');
  });
});

describe('joinDictation', () => {
  it('appends to typed text with one space, and leaves the typed text itself alone', () => {
    expect(joinDictation('', 'hello')).toBe('hello');
    expect(joinDictation('Fix the', 'login bug')).toBe('Fix the login bug');
    expect(joinDictation('Fix the ', 'login bug')).toBe('Fix the login bug');
    expect(joinDictation('Line one\n', 'line two')).toBe('Line one\nline two');
    expect(joinDictation('typed', '')).toBe('typed');
  });
});

describe('useDictation on Chrome for Android', () => {
  beforeEach(() => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36',
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // In continuous mode Android does not revise a phrase in place: every
  // partial arrives as a NEW entry flagged final, repeating the phrase so far,
  // with a confidence of 0; the phrase it settles on carries a real one. Like
  // every engine's, the list only grows within a session. Read as segments,
  // this list was the observed "hello hello hello hello hello hello mike hello
  // mike testing hello mike testing" for one "hello Mike testing".
  const copy = (text: string) => ({ text, final: true, confidence: 0 });
  const settled = (text: string) => ({ text, final: true, confidence: 0.92 });
  const reported = ['hello', 'hello', 'hello', 'hello', 'hello', 'hello Mike', 'hello Mike testing'].map(copy);

  it('shows the growing copies of one phrase as that phrase, still being recognised', () => {
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([...reported, { text: 'hello Mike testing', final: false }]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: '', interim: 'hello Mike testing' });
    act(() => rec.results([...reported, settled('hello Mike testing')]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'hello Mike testing', interim: '' });
  });

  it('takes the latest copy even when it revises an earlier word', () => {
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    const copies = [copy('hello'), copy('hello Mike'), copy('hello Mic testing')];
    act(() => rec.results(copies));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: '', interim: 'hello Mic testing' });
    act(() => rec.results([...copies, settled('hello Mike testing')]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'hello Mike testing', interim: '' });
  });

  it('keeps each settled phrase once across a pause', () => {
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    const first = [copy('buy'), copy('buy milk'), settled('buy milk')];
    act(() => rec.results([...first, copy('and'), copy('and eggs')]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'buy milk', interim: 'and eggs' });
    act(() => rec.results([...first, copy('and'), copy('and eggs'), settled('and eggs')]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'buy milk and eggs', interim: '' });
  });

  it('keeps a settled phrase when the next one starts by repeating it', () => {
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    const first = [copy('Thank you'), settled('Thank you')];
    act(() => rec.results([...first, copy('Thank you very')]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'Thank you', interim: 'Thank you very' });
    act(() => rec.results([...first, copy('Thank you very'), settled('Thank you very much')]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: 'Thank you Thank you very much', interim: '' });
  });
});

describe('useDictation on an Android client-hinted as such', () => {
  afterEach(() => {
    delete (navigator as Navigator & { userAgentData?: unknown }).userAgentData;
  });

  // Chrome on a large Android tablet asks for desktop sites, so its UA string
  // reads as Linux; the client hint still names the platform.
  it('reads partial copies as partial even when the UA string does not say Android', () => {
    Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'Android' }, configurable: true });
    const { result, onTranscript } = mount();
    act(() => result.current.start());
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'hello', final: true, confidence: 0 }, { text: 'hello Mike', final: true, confidence: 0 }]));
    expect(onTranscript).toHaveBeenLastCalledWith({ final: '', interim: 'hello Mike' });
  });
});

describe('useFieldDictation — edit(), typing with the mic on', () => {
  function mountField(initial = '') {
    return renderHook(() => {
      const [value, setValue] = useState(initial);
      return { value, dictation: useFieldDictation({ value, onChange: setValue }) };
    });
  }

  it('keeps listening, keeps the correction, and adds what is heard after it', async () => {
    const { result } = mountField();
    act(() => result.current.dictation.toggle());
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'invite like this', final: true }]));
    expect(result.current.value).toBe('invite like this');

    act(() => result.current.dictation.edit('invite links like this'));
    expect(result.current.value).toBe('invite links like this');
    expect(result.current.dictation.listening).toBe(true);
    expect(rec.abort).not.toHaveBeenCalled();
    expect(rec.stop).not.toHaveBeenCalled();

    act(() => rec.results([{ text: 'invite like this', final: true }, { text: 'to the team', final: false }]));
    expect(result.current.value).toBe('invite links like this to the team');

    let text: string | null = null;
    await act(async () => {
      const pending = result.current.dictation.finish();
      rec.results([{ text: 'invite like this', final: true }, { text: 'to the team', final: true }]);
      rec.end();
      text = await pending;
    });
    expect(text).toBe('invite links like this to the team');
  });

  it('keeps listen() the same function across a session, so effects keyed on it do not restart the mic', () => {
    const { result } = mountField();
    const before = result.current.dictation.listen;
    act(() => result.current.dictation.listen());
    expect(result.current.dictation.listen).toBe(before);
    act(() => FakeRecognition.instances[0].end());
    expect(result.current.dictation.listen).toBe(before);
    expect(FakeRecognition.instances).toHaveLength(1);
  });

  it('with nothing live, just sets the field', () => {
    const { result } = mountField('a');
    act(() => result.current.dictation.edit('ab'));
    expect(result.current.value).toBe('ab');
    expect(FakeRecognition.instances).toHaveLength(0);
  });
});

describe('useFieldDictation — the field while correcting', () => {
  function mountBound(initial = '') {
    const el = document.createElement('textarea');
    document.body.appendChild(el);
    const fieldRef = { current: el };
    const hook = renderHook(() => {
      const [value, setValue] = useState(initial);
      el.value = value;
      return { value, dictation: useFieldDictation({ value, onChange: setValue, fieldRef }) };
    });
    return { ...hook, el };
  }
  afterEach(() => { document.body.innerHTML = ''; });

  it('leaves the caret where the person is correcting while words keep landing', () => {
    const { result, el } = mountBound();
    act(() => result.current.dictation.toggle());
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'invite like this', final: true }, { text: 'and', final: false }]));
    act(() => result.current.dictation.edit('invite links like this and'));
    el.focus();
    el.setSelectionRange(12, 12);
    act(() => rec.results([{ text: 'invite like this', final: true }, { text: 'and then', final: false }]));
    expect(result.current.value).toBe('invite links like this and then');
    expect(el.selectionStart).toBe(12);
    expect(el.selectionEnd).toBe(12);
  });

  it('holds a result while an input method composes, and lands it when the composition ends', () => {
    const { result, el } = mountBound('Note:');
    act(() => result.current.dictation.toggle());
    const rec = FakeRecognition.instances[0];
    el.dispatchEvent(new Event('compositionstart'));
    act(() => rec.results([{ text: 'buy milk', final: true }]));
    expect(result.current.value).toBe('Note:');
    act(() => { el.dispatchEvent(new Event('compositionend')); });
    expect(result.current.value).toBe('Note: buy milk');
  });
});
