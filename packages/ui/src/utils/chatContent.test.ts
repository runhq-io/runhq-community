import { describe, expect, it } from 'vitest';
import { chatUploadDisplayName, chatUploadMarker, splitChatContent } from './chatContent';

describe('splitChatContent', () => {
  it('keeps plain text as one part', () => {
    expect(splitChatContent('hello there')).toEqual([{ kind: 'text', text: 'hello there' }]);
  });

  it('splits images and files out of the words, in order', () => {
    expect(splitChatContent('look\n[chat-image:c1/img-1.png]\nand [chat-file:c1/file-123-abcdef-report.pdf]')).toEqual([
      { kind: 'text', text: 'look' },
      { kind: 'image', ref: 'c1/img-1.png' },
      { kind: 'text', text: 'and' },
      { kind: 'file', ref: 'c1/file-123-abcdef-report.pdf', name: 'report.pdf' },
    ]);
  });

  it('gives nothing for empty content', () => {
    expect(splitChatContent('  ')).toEqual([]);
  });
});

describe('chatUploadDisplayName / chatUploadMarker', () => {
  it('strips the stored-name prefix', () => {
    expect(chatUploadDisplayName('c1/file-1700000000-0a1b-notes.txt')).toBe('notes.txt');
  });
  it('round-trips through splitChatContent', () => {
    expect(splitChatContent(chatUploadMarker('image', 'c1/x.png'))).toEqual([{ kind: 'image', ref: 'c1/x.png' }]);
  });
});
