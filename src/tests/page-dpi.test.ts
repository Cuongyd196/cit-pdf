import { describe, it, expect, vi } from 'vitest';

vi.mock('pdfjs-dist', () => ({
  OPS: {
    save: 10,
    restore: 11,
    transform: 12,
    paintFormXObjectBegin: 74,
    paintFormXObjectEnd: 75,
    paintImageMaskXObject: 83,
    paintImageXObject: 85,
    paintInlineImageXObject: 86,
  },
}));

import { originalDpi, scanDpi } from '@/js/utils/page-dpi';

const A4 = 595 * 842;
const page = (fnArray: number[], argsArray: unknown[], w = 595, h = 842) =>
  ({
    userUnit: 1,
    getViewport: () => ({ width: w, height: h }),
    getOperatorList: async () => ({ fnArray, argsArray }),
  }) as never;

describe('page resolution', () => {
  it('reads the resolution of a full-page scan', () => {
    const dpi = scanDpi(
      [10, 12, 85, 11],
      [null, [595, 0, 0, 842, 0, 0], ['img', 1653, 2339], null],
      A4
    );
    expect(Math.round(dpi)).toBe(200);
  });

  it('follows nested forms and a rotated image', () => {
    const dpi = scanDpi(
      [74, 12, 83, 75],
      [
        [[0.5, 0, 0, 0.5, 0, 0], null],
        [0, 1190, -1684, 0, 0, 0],
        [{ width: 2480, height: 7017 }],
        null,
      ],
      A4
    );
    expect(dpi).toBeGreaterThan(299);
  });

  it('ignores a small logo on a text page', async () => {
    expect(
      await originalDpi(
        page(
          [12, 85],
          [
            [50, 0, 0, 50, 0, 0],
            ['l', 900, 900],
          ]
        )
      )
    ).toBe(300);
  });

  it('keeps a scan as it is, within limits', async () => {
    const scan = (w: number, h: number) =>
      page(
        [12, 85],
        [
          [595, 0, 0, 842, 0, 0],
          ['s', w, h],
        ]
      );
    expect(await originalDpi(scan(1653, 2339))).toBe(200);
    expect(await originalDpi(scan(595, 842))).toBe(150);
    expect(await originalDpi(scan(9917, 14033))).toBe(600);
  });

  it('lowers the resolution of a huge page', async () => {
    expect(await originalDpi(page([], [], 6000, 6000))).toBeLessThan(90);
  });
});
