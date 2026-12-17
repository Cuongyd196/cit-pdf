import { describe, it, expect, vi } from 'vitest';
import {
  normalizeDegrees,
  snapToQuarterTurn,
  textItemAngleDegrees,
  voteTextOrientation,
  correctionForTextOrientation,
  correctionForOsdOrientation,
  summarizeOrientationResults,
  detectPageOrientations,
  MIN_OSD_CONFIDENCE,
  type PageOrientationResult,
} from '@/js/utils/auto-rotate';

describe('auto-rotate', () => {
  describe('normalizeDegrees', () => {
    it('keeps angles already in [0, 360)', () => {
      expect(normalizeDegrees(0)).toBe(0);
      expect(normalizeDegrees(90)).toBe(90);
      expect(normalizeDegrees(359)).toBe(359);
    });

    it('wraps negative and overflowing angles', () => {
      expect(normalizeDegrees(-90)).toBe(270);
      expect(normalizeDegrees(-360)).toBe(0);
      expect(normalizeDegrees(360)).toBe(0);
      expect(normalizeDegrees(450)).toBe(90);
      expect(normalizeDegrees(720 + 180)).toBe(180);
    });
  });

  describe('snapToQuarterTurn', () => {
    it('snaps to the nearest quarter turn', () => {
      expect(snapToQuarterTurn(0)).toBe(0);
      expect(snapToQuarterTurn(10)).toBe(0);
      expect(snapToQuarterTurn(80)).toBe(90);
      expect(snapToQuarterTurn(179)).toBe(180);
      expect(snapToQuarterTurn(265)).toBe(270);
      expect(snapToQuarterTurn(350)).toBe(0);
    });

    it('handles negative angles', () => {
      expect(snapToQuarterTurn(-90)).toBe(270);
      expect(snapToQuarterTurn(-170)).toBe(180);
      expect(snapToQuarterTurn(-10)).toBe(0);
    });
  });

  describe('textItemAngleDegrees', () => {
    it('reads upright text as 0', () => {
      // pdf.js transform for ordinary text: [size, 0, 0, size, x, y]
      expect(textItemAngleDegrees([12, 0, 0, 12, 100, 700])).toBe(0);
    });

    it('reads text turned counter-clockwise on the page', () => {
      // Baseline pointing up the page, glyph tops facing left.
      expect(textItemAngleDegrees([0, 12, -12, 0, 100, 100])).toBe(90);
      // Upside-down text.
      expect(textItemAngleDegrees([-12, 0, 0, -12, 500, 100])).toBe(180);
      // Baseline pointing down the page.
      expect(textItemAngleDegrees([0, -12, 12, 0, 500, 700])).toBe(270);
    });

    it('is not fooled by a mirrored right-to-left baseline', () => {
      // Advance direction flipped, but the glyphs still stand upright.
      expect(textItemAngleDegrees([-12, 0, 0, 12, 500, 700])).toBe(0);
    });

    it('falls back to the baseline when the up vector is degenerate', () => {
      expect(textItemAngleDegrees([0, 12, 0, 0, 0, 0])).toBe(90);
    });
  });

  describe('voteTextOrientation', () => {
    it('picks the direction holding most characters', () => {
      const result = voteTextOrientation([
        { angleDegrees: 90, weight: 800 },
        { angleDegrees: 0, weight: 40 }, // e.g. a rotated watermark
      ]);
      expect(result?.angleDegrees).toBe(90);
      expect(result?.totalWeight).toBe(840);
      expect(result?.share).toBeCloseTo(800 / 840);
    });

    it('snaps near-quarter angles before counting them', () => {
      const result = voteTextOrientation([
        { angleDegrees: 88, weight: 100 },
        { angleDegrees: 93, weight: 100 },
        { angleDegrees: -268, weight: 50 },
      ]);
      expect(result?.angleDegrees).toBe(90);
      expect(result?.share).toBe(1);
    });

    it('returns null when there is too little text to judge', () => {
      expect(voteTextOrientation([{ angleDegrees: 90, weight: 5 }])).toBeNull();
      expect(voteTextOrientation([])).toBeNull();
    });

    it('returns null when no direction holds a clear majority', () => {
      const result = voteTextOrientation([
        { angleDegrees: 0, weight: 100 },
        { angleDegrees: 90, weight: 100 },
      ]);
      expect(result).toBeNull();
    });

    it('ignores non-finite angles and empty weights', () => {
      const result = voteTextOrientation([
        { angleDegrees: Number.NaN, weight: 500 },
        { angleDegrees: 180, weight: 0 },
        { angleDegrees: 180, weight: 100 },
      ]);
      expect(result?.angleDegrees).toBe(180);
      expect(result?.totalWeight).toBe(100);
    });
  });

  describe('correctionForTextOrientation', () => {
    it('leaves upright text on an unrotated page alone', () => {
      expect(correctionForTextOrientation(0, 0)).toBe(0);
    });

    it('cancels a /Rotate that turns upright text sideways', () => {
      // Viewer turns the page 90° clockwise; turning back 90° (i.e.
      // adding 270°) stands the text up again.
      expect(correctionForTextOrientation(0, 90)).toBe(270);
      expect(correctionForTextOrientation(0, 180)).toBe(180);
      expect(correctionForTextOrientation(0, 270)).toBe(90);
    });

    it('turns sideways text upright on an unrotated page', () => {
      // Text running up the page needs a clockwise quarter turn.
      expect(correctionForTextOrientation(90, 0)).toBe(90);
      expect(correctionForTextOrientation(180, 0)).toBe(180);
      expect(correctionForTextOrientation(270, 0)).toBe(270);
    });

    it('combines text direction and /Rotate', () => {
      // Sideways text already stood up by the page rotation.
      expect(correctionForTextOrientation(90, 90)).toBe(0);
      expect(correctionForTextOrientation(90, 180)).toBe(270);
      expect(correctionForTextOrientation(180, 90)).toBe(90);
    });
  });

  describe('correctionForOsdOrientation', () => {
    it('passes through a confident OSD correction', () => {
      expect(correctionForOsdOrientation(0, 15.5)).toBe(0);
      expect(correctionForOsdOrientation(90, 14.2)).toBe(90);
      expect(correctionForOsdOrientation(180, 14.5)).toBe(180);
      expect(correctionForOsdOrientation(270, 14.8)).toBe(270);
    });

    it('rejects low-confidence results instead of guessing', () => {
      expect(correctionForOsdOrientation(90, 0)).toBeNull();
      expect(
        correctionForOsdOrientation(90, MIN_OSD_CONFIDENCE - 0.1)
      ).toBeNull();
      expect(correctionForOsdOrientation(90, MIN_OSD_CONFIDENCE)).toBe(90);
    });

    it('rejects missing results', () => {
      expect(correctionForOsdOrientation(null, null)).toBeNull();
      expect(correctionForOsdOrientation(undefined, 10)).toBeNull();
      expect(correctionForOsdOrientation(90, undefined)).toBeNull();
      expect(correctionForOsdOrientation(Number.NaN, 10)).toBeNull();
    });
  });

  describe('summarizeOrientationResults', () => {
    it('names rotated, upright and skipped pages by 1-based number', () => {
      const results: PageOrientationResult[] = [
        { pageIndex: 0, correctionDegrees: 90, source: 'text', confidence: 1 },
        { pageIndex: 1, correctionDegrees: 0, source: 'text', confidence: 1 },
        { pageIndex: 2, correctionDegrees: 180, source: 'osd', confidence: 9 },
        {
          pageIndex: 3,
          correctionDegrees: null,
          source: null,
          confidence: null,
        },
      ];
      expect(summarizeOrientationResults(results)).toEqual({
        rotatedPages: [1, 3],
        uprightPages: [2],
        skippedPages: [4],
        textPages: 2,
        osdPages: 1,
      });
    });
  });

  describe('detectPageOrientations', () => {
    // jsdom has no canvas implementation; the rendering itself is
    // pdf.js's job, so a stub context is enough here.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      {} as never
    );

    function fakePage(
      pageNumber: number,
      rotate: number,
      items: Array<{ str: string; dir: string; transform: number[] }>
    ) {
      return {
        pageNumber,
        rotate,
        getTextContent: async () => ({ items }),
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
        }),
        render: () => ({ promise: Promise.resolve() }),
      };
    }

    const bodyText = (transform: number[]) => ({
      str: 'The quick brown fox jumps over the lazy dog',
      dir: 'ltr',
      transform,
    });

    it('uses text direction and never starts OSD for text pages', async () => {
      const createOsdWorker = vi.fn();
      const pages = [
        fakePage(1, 0, [bodyText([12, 0, 0, 12, 72, 700])]),
        // Upright text, but /Rotate turns it sideways in the viewer.
        fakePage(2, 90, [bodyText([12, 0, 0, 12, 72, 700])]),
        // Text running up the page.
        fakePage(3, 0, [bodyText([0, 12, -12, 0, 72, 72])]),
      ];
      const doc = {
        numPages: pages.length,
        getPage: async (n: number) => pages[n - 1],
      };

      const results = await detectPageOrientations(doc as never, {
        createOsdWorker,
      });

      expect(createOsdWorker).not.toHaveBeenCalled();
      expect(results.map((r) => r.correctionDegrees)).toEqual([0, 270, 90]);
      expect(results.every((r) => r.source === 'text')).toBe(true);
    });

    it('falls back to OSD for scanned pages and retries larger', async () => {
      const detect = vi
        .fn()
        // First rendering too small to judge, retry succeeds.
        .mockResolvedValueOnce({
          data: { orientation_degrees: null, orientation_confidence: null },
        })
        .mockResolvedValueOnce({
          data: { orientation_degrees: 270, orientation_confidence: 12 },
        });
      const terminate = vi.fn(async () => undefined);
      const pages = [fakePage(1, 0, [])];
      const doc = {
        numPages: 1,
        getPage: async (n: number) => pages[n - 1],
      };

      const results = await detectPageOrientations(doc as never, {
        createOsdWorker: async () => ({ detect, terminate }),
      });

      expect(detect).toHaveBeenCalledTimes(2);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(results[0]).toMatchObject({
        correctionDegrees: 270,
        source: 'osd',
      });
    });

    it('leaves a scanned page untouched when OSD is not confident', async () => {
      const detect = vi.fn(async () => ({
        data: { orientation_degrees: 90, orientation_confidence: 0.4 },
      }));
      const pages = [fakePage(1, 0, [])];
      const doc = {
        numPages: 1,
        getPage: async (n: number) => pages[n - 1],
      };

      const results = await detectPageOrientations(doc as never, {
        createOsdWorker: async () => ({
          detect,
          terminate: async () => undefined,
        }),
      });

      expect(results[0].correctionDegrees).toBeNull();
      expect(results[0].source).toBeNull();
    });

    it('still reports text pages when the OSD worker cannot start', async () => {
      const pages = [
        fakePage(1, 0, [bodyText([0, 12, -12, 0, 72, 72])]),
        fakePage(2, 0, []),
      ];
      const doc = {
        numPages: pages.length,
        getPage: async (n: number) => pages[n - 1],
      };

      const results = await detectPageOrientations(doc as never, {
        createOsdWorker: async () => {
          throw new Error('osd data not bundled');
        },
      });

      expect(results[0].correctionDegrees).toBe(90);
      expect(results[1].correctionDegrees).toBeNull();
    });
  });
});
