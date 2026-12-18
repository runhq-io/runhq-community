/**
 * The text of a field being dictated into — shared by the web console's and
 * the RunHQ app's field dictation hooks.
 *
 * An engine reports the transcript of the whole session so far on every
 * result, revising the utterance still in flight, so what dictation alone
 * would show is always the text the field had when listening began followed
 * by that transcript.
 *
 * The person may edit the field while the microphone stays on — usually to
 * correct something it got wrong, often inside the utterance the engine is
 * still revising and still adding to. Each report is therefore a three-way
 * merge, word by word: from what dictation last rendered (the common
 * ancestor) to the person's text (their edits) and to what dictation renders
 * now (the engine's revisions and new words). Both sides' changes are kept;
 * where both changed the same words, the person's stand, and only the words
 * the engine added beyond them are taken.
 */

import { joinDictation, type DictationTranscript } from './types';

export interface DictatedField {
  /** The field's text after this report. */
  heard: (transcript: DictationTranscript) => string;
  /** The person edited the field to `text`; later reports merge into it. */
  edited: (text: string) => void;
}

/** One session's field text, starting from what the field said when listening began. */
export function dictatedField(initial: string): DictatedField {
  // What dictation alone rendered last, and the field as it stands.
  let rendered = initial;
  let text = initial;
  return {
    heard: ({ final, interim }) => {
      const next = joinDictation(initial, [final, interim].filter(Boolean).join(' '));
      text = text === rendered ? next : mergeEdits(rendered, text, next);
      rendered = next;
      return text;
    },
    edited: (edited) => {
      text = edited;
    },
  };
}

/** A word with the whitespace after it; `key` is what two versions of it compare by. */
interface Word {
  text: string;
  key: string;
}

function wordsOf(text: string): Word[] {
  // Leading whitespace rides on the first word, so joining the words gives the text back.
  const parts = text.match(/^\s*\S+\s*|\S+\s*/g) ?? (text ? [text] : []);
  return parts.map((part) => {
    const word = part.trim();
    // Case and punctuation are an engine's to revise ("me" → "Me?"): the same word.
    return { text: part, key: word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') || word };
  });
}

function sameKeys(a: readonly Word[], b: readonly Word[]): boolean {
  return a.length === b.length && a.every((w, i) => w.key === b[i].key);
}

function sameText(a: readonly Word[], b: readonly Word[]): boolean {
  return a.length === b.length && a.every((w, i) => w.text === b[i].text);
}

/** Above this many cells, the middle of two texts is compared as wholly different. */
const MAX_TABLE = 4_000_000;

/** The longest common subsequence of two word lists, as index pairs in order. */
function matching(x: readonly Word[], y: readonly Word[]): Array<[number, number]> {
  let start = 0;
  while (start < x.length && start < y.length && x[start].key === y[start].key) start++;
  let endX = x.length;
  let endY = y.length;
  while (endX > start && endY > start && x[endX - 1].key === y[endY - 1].key) {
    endX--;
    endY--;
  }
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);
  const n = endX - start;
  const m = endY - start;
  if (n > 0 && m > 0 && n * m <= MAX_TABLE) {
    // lengths[i * (m + 1) + j]: LCS length of x[start + i..endX) and y[start + j..endY).
    const lengths = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lengths[i * (m + 1) + j] = x[start + i].key === y[start + j].key
          ? lengths[(i + 1) * (m + 1) + j + 1] + 1
          : Math.max(lengths[(i + 1) * (m + 1) + j], lengths[i * (m + 1) + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (x[start + i].key === y[start + j].key) {
        pairs.push([start + i, start + j]);
        i++;
        j++;
      } else if (lengths[(i + 1) * (m + 1) + j] >= lengths[i * (m + 1) + j + 1]) i++;
      else j++;
    }
  }
  for (let i = 0; i < x.length - endX; i++) pairs.push([endX + i, endY + i]);
  return pairs;
}

/**
 * The words the engine added to a stretch the person also changed: those
 * after the last word it kept from the ancestor, less as many as the
 * ancestor still had after that word (those it revised in place).
 */
function addedBeyond(ancestor: readonly Word[], engine: readonly Word[]): Word[] {
  const kept = matching(ancestor, engine).at(-1);
  const revised = kept ? ancestor.length - 1 - kept[0] : ancestor.length;
  return engine.slice((kept ? kept[1] + 1 : 0) + revised);
}

function resolve(ancestor: Word[], person: Word[], engine: Word[]): Word[] {
  if (sameText(person, ancestor)) return engine;
  if (sameKeys(engine, ancestor) || sameKeys(person, engine)) return person;
  return [...person, ...addedBeyond(ancestor, engine)];
}

/** Three-way merge of the person's edits and the engine's new render, from what was rendered. */
function mergeEdits(ancestor: string, person: string, engine: string): string {
  const o = wordsOf(ancestor);
  const a = wordsOf(person);
  const b = wordsOf(engine);
  const inA = new Int32Array(o.length).fill(-1);
  const inB = new Int32Array(o.length).fill(-1);
  for (const [i, j] of matching(o, a)) inA[i] = j;
  for (const [i, j] of matching(o, b)) inB[i] = j;

  const merged: Word[] = [];
  let io = 0;
  let ia = 0;
  let ib = 0;
  // Words both sides kept are anchors; between anchors each stretch is resolved.
  for (let i = 0; i <= o.length; i++) {
    const end = i === o.length;
    if (!end && (inA[i] < 0 || inB[i] < 0)) continue;
    const ja = end ? a.length : inA[i];
    const jb = end ? b.length : inB[i];
    merged.push(...resolve(o.slice(io, i), a.slice(ia, ja), b.slice(ib, jb)));
    // An anchor the person retyped is theirs; otherwise the engine's latest reading.
    if (!end) merged.push(a[ja].text !== o[i].text ? a[ja] : b[jb]);
    io = i + 1;
    ia = ja + 1;
    ib = jb + 1;
  }

  let out = '';
  for (const { text } of merged) {
    if (out && text && !/\s$/.test(out) && !/^\s/.test(text)) out += ' ';
    out += text;
  }
  return out;
}
