import { describe, expect, it } from 'vitest';
import { buildServerDocumentTitle, DEFAULT_DOCUMENT_TITLE } from './documentTitle';

describe('buildServerDocumentTitle', () => {
  it('names the server, then the project', () => {
    expect(buildServerDocumentTitle('Acme Labs', 'console')).toBe('Acme Labs / console');
  });

  it('names only the server when no project is on screen', () => {
    expect(buildServerDocumentTitle('Acme Labs', null)).toBe('Acme Labs');
    expect(buildServerDocumentTitle('Acme Labs', '   ')).toBe('Acme Labs');
  });

  it('names the project alone while the server name is still loading', () => {
    expect(buildServerDocumentTitle(null, 'console')).toBe('console');
  });

  it('falls back to RunHQ when there is nothing to name', () => {
    expect(buildServerDocumentTitle(null, undefined)).toBe(DEFAULT_DOCUMENT_TITLE);
    expect(buildServerDocumentTitle('', '')).toBe(DEFAULT_DOCUMENT_TITLE);
  });
});
