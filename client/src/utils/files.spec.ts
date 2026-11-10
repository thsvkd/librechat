import type { ExtendedFile } from '~/common';
import { formatDate, hasIncompleteFiles, normalizeExportFilename } from './files';
import { changeLanguageSafely } from '~/locales/i18n';

describe('formatDate', () => {
  afterEach(async () => {
    await changeLanguageSafely('en');
  });

  it('uses the selected language for full and compact dates', async () => {
    await changeLanguageSafely('ko');
    expect(formatDate('2026-06-01T12:00:00')).toBe('2026년 6월 1일');
    expect(formatDate(new Date('2026-06-01T12:00:00'))).toBe('2026년 6월 1일');
    expect(formatDate('2026-06-01T12:00:00', true)).toBe('26. 6. 1.');

    await changeLanguageSafely('en');
    expect(formatDate('2026-06-01T12:00:00')).toBe('Jun 1, 2026');
  });

  it('omits missing or invalid dates', () => {
    expect(formatDate('')).toBe('');
    expect(formatDate('not-a-date')).toBe('');
  });
});

describe('hasIncompleteFiles', () => {
  const createFile = (file_id: string, progress: number): ExtendedFile => ({
    file_id,
    progress,
    size: 1,
  });

  it('returns true while any attachment is still uploading', () => {
    const files = new Map([
      ['complete', createFile('complete', 1)],
      ['uploading', createFile('uploading', 0.9)],
    ]);

    expect(hasIncompleteFiles(files)).toBe(true);
  });

  it('returns false as soon as every attachment is complete', () => {
    const files = new Map([
      ['first', createFile('first', 1)],
      ['second', createFile('second', 1)],
    ]);

    expect(hasIncompleteFiles(files)).toBe(false);
  });
});

describe('normalizeExportFilename', () => {
  it('replaces every whitespace run with a single underscore', () => {
    expect(normalizeExportFilename('Word1 Word2 Word3')).toBe('Word1_Word2_Word3');
  });

  it('collapses consecutive whitespace into one underscore', () => {
    expect(normalizeExportFilename('Word1  Word2\tWord3')).toBe('Word1_Word2_Word3');
  });

  it('leaves filenames without whitespace unchanged', () => {
    expect(normalizeExportFilename('single-word_name')).toBe('single-word_name');
  });

  it('handles an empty string', () => {
    expect(normalizeExportFilename('')).toBe('');
  });

  it('never leaves whitespace, so downstream whitespace-based formatters are no-ops', () => {
    const inputs = ['Word1 Word2 Word3', ' leading', 'trailing ', 'tab\there', 'a  b   c'];
    for (const input of inputs) {
      expect(normalizeExportFilename(input)).not.toMatch(/\s/);
    }
  });
});
