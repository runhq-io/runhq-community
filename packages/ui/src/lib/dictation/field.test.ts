import { describe, it, expect } from 'vitest';
import { dictatedField } from './field';
import { transcriptOf } from './types';

/** A report: settled utterances, then the one in flight. */
const r = (settled: string[], tail: string[] = []) => transcriptOf(settled, tail);

describe('dictatedField', () => {
  it('puts what is heard after what the field said when listening began', () => {
    const field = dictatedField('Fix');
    expect(field.heard(r([], ['the log']))).toBe('Fix the log');
    expect(field.heard(r(['the login'], ['page']))).toBe('Fix the login page');
  });

  it('keeps words typed inside the utterance in flight, and adds what is said after them', () => {
    // Claude's engine reports one utterance, growing, until the person pauses.
    const field = dictatedField('');
    expect(field.heard(r([], ['Hi, can you listen to me?']))).toBe('Hi, can you listen to me?');
    field.edited('Hi, can you ohhh listen to me?');
    expect(field.heard(r([], ['Hi, can you listen to me? What about']))).toBe('Hi, can you ohhh listen to me? What about');
    expect(field.heard(r(['Hi, can you listen to me? What about this.']))).toBe('Hi, can you ohhh listen to me? What about this.');
  });

  it('keeps a correction to settled words and adds what is heard after it', () => {
    const field = dictatedField('');
    field.heard(r(['invite like this']));
    field.edited('invite links like this');
    expect(field.heard(r(['invite like this'], ['and that']))).toBe('invite links like this and that');
    expect(field.heard(r(['invite like this', 'and that']))).toBe('invite links like this and that');
  });

  it('keeps a corrected word the engine is still revising, with the words it adds after it', () => {
    const field = dictatedField('');
    field.heard(r([], ['hello wrld']));
    field.edited('hello world');
    expect(field.heard(r([], ['hello world how are']))).toBe('hello world how are');

    const other = dictatedField('');
    other.heard(r([], ['hello wrld']));
    other.edited('hello World!');
    expect(other.heard(r([], ['hello word how are']))).toBe('hello World! how are');
  });

  it('still applies the engine\'s revisions to words the person did not touch', () => {
    const field = dictatedField('');
    field.heard(r([], ['send twenty five']));
    field.edited('Send twenty five');
    expect(field.heard(r(['send 25'], ['dollars please']))).toBe('Send 25 dollars please');
  });

  it('puts what is said after what was typed at the end', () => {
    const field = dictatedField('');
    field.heard(r(['one']));
    field.edited('one, typed');
    expect(field.heard(r(['one'], ['two']))).toBe('one, typed two');
  });

  it('keeps text the person deleted deleted, and adds only what is said after it', () => {
    const field = dictatedField('');
    field.heard(r([], ['hello wrld']));
    field.edited('');
    expect(field.heard(r([], ['hello world how']))).toBe('how');

    const settled = dictatedField('');
    settled.heard(r(['scratch that']));
    settled.edited('');
    expect(settled.heard(r(['scratch that'], ['start over']))).toBe('start over');
  });

  it('keeps the person\'s own spacing and line breaks', () => {
    const field = dictatedField('Title');
    field.heard(r(['first point']));
    field.edited('Title\n\n- first point\n- ');
    expect(field.heard(r(['first point'], ['second']))).toBe('Title\n\n- first point\n- second');
  });

  it('builds on every edit, not only the first', () => {
    const field = dictatedField('');
    field.heard(r(['a b']));
    field.edited('A b');
    field.heard(r(['a b', 'c']));
    field.edited('A b C');
    expect(field.heard(r(['a b', 'c', 'd']))).toBe('A b C d');
  });

  it('keeps an edit made before anything was heard', () => {
    const field = dictatedField('draft');
    field.edited('draft:');
    expect(field.heard(r([], ['more']))).toBe('draft: more');
  });
});
