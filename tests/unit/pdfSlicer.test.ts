import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import {
  chunkPages,
  formatPageNumbersCompact,
  getDensityLabel,
  getPagesPerBatch,
  mergeSourceCoverage,
  parsePageRangeInput,
  slicePdfBatchAdaptive,
} from '../../src/utils/pdfSlicer';

describe('pdfSlicer utilities', () => {
  describe('getPagesPerBatch & getDensityLabel', () => {
    it('returns expected batch sizes for each density', () => {
      expect(getPagesPerBatch('standard')).toBe(8);
      expect(getPagesPerBatch('exhaustive')).toBe(5);
      expect(getPagesPerBatch('ultra_dense')).toBe(3);
    });

    it('returns descriptive labels for each density', () => {
      expect(getDensityLabel('standard')).toContain('8 pp/batch');
      expect(getDensityLabel('exhaustive')).toContain('5 pp/batch');
      expect(getDensityLabel('ultra_dense')).toContain('3 pp/batch');
    });
  });

  describe('parsePageRangeInput', () => {
    it('returns all pages for empty string or "All" (case-insensitive)', () => {
      expect(parsePageRangeInput('', 5)).toEqual({ pages: [1, 2, 3, 4, 5] });
      expect(parsePageRangeInput('  all ', 4)).toEqual({ pages: [1, 2, 3, 4] });
    });

    it('parses single pages, ranges, duplicates, and out-of-order tokens cleanly', () => {
      expect(parsePageRangeInput('10, 1-3, 2, 5-6', 12)).toEqual({
        pages: [1, 2, 3, 5, 6, 10],
      });
    });

    it('rejects out-of-bounds, inverted, zero/negative, and malformed ranges', () => {
      expect(parsePageRangeInput('0', 5).error).toMatch(/out of bounds/i);
      expect(parsePageRangeInput('6', 5).error).toMatch(/out of bounds/i);
      expect(parsePageRangeInput('4-2', 5).error).toMatch(/invalid/i);
      expect(parsePageRangeInput('1-10', 5).error).toMatch(/invalid/i);
      expect(parsePageRangeInput('abc', 5).error).toMatch(/could not understand/i);
      expect(parsePageRangeInput(',,,', 5).error).toMatch(/enter "all"/i);
    });
  });

  describe('formatPageNumbersCompact', () => {
    it('handles empty, single, consecutive, and sparse pages', () => {
      expect(formatPageNumbersCompact([])).toBe('');
      expect(formatPageNumbersCompact([7])).toBe('7');
      expect(formatPageNumbersCompact([5, 1, 2, 3, 9, 8, 8])).toBe('1-3, 5, 8-9');
    });
  });

  describe('chunkPages', () => {
    it('splits pages into fixed-size chunks with trailing remainder', () => {
      expect(chunkPages([1, 2, 3, 4, 5, 6, 7], 3)).toEqual([
        [1, 2, 3],
        [4, 5, 6],
        [7],
      ]);
      expect(chunkPages([], 5)).toEqual([]);
    });
  });

  describe('mergeSourceCoverage', () => {
    it('adds new source file and merges/deduplicates existing source pages', () => {
      const initial = mergeSourceCoverage(undefined, 'notes.pdf', 10, [3, 1, 2]);
      expect(initial).toEqual([
        { name: 'notes.pdf', totalPages: 10, coveredPages: [1, 2, 3] },
      ]);

      const updated = mergeSourceCoverage(initial, 'notes.pdf', 12, [2, 5, 4]);
      expect(updated).toEqual([
        { name: 'notes.pdf', totalPages: 12, coveredPages: [1, 2, 3, 4, 5] },
      ]);

      const secondFile = mergeSourceCoverage(updated, 'second.pdf', 4, [1]);
      expect(secondFile).toHaveLength(2);
      expect(secondFile[1].coveredPages).toEqual([1]);
    });
  });

  describe('slicePdfBatchAdaptive', () => {
    it('keeps small PDF batch together and splits when maxBytes is small', async () => {
      const doc = await PDFDocument.create();
      for (let i = 0; i < 4; i++) {
        const page = doc.addPage([200, 200]);
        page.drawText(`Page ${i + 1}`);
      }

      const single = await slicePdfBatchAdaptive(doc, [1, 2, 3, 4]);
      expect(single).toHaveLength(1);
      expect(single[0].pages).toEqual([1, 2, 3, 4]);

      // Force adaptive halving using a tiny byte ceiling
      const split = await slicePdfBatchAdaptive(doc, [1, 2, 3, 4], 10);
      expect(split.length).toBeGreaterThan(1);
      expect(split.flatMap((s) => s.pages)).toEqual([1, 2, 3, 4]);
    });
  });
});
