import { describe, expect, it } from 'vitest';
import {
  backgroundSpread,
  estimateSkew,
  FAINT_INK,
  inkContrast,
  normalizeBackground,
  toGray,
  unskewMatrix,
  UNEVEN_BACKGROUND,
} from '../js/utils/ocr-preprocess';

const W = 800;
const H = 1100;

/** A page of dark text-like bars tilted by `deg` (clockwise on screen). */
function textPage(deg: number, paper = 248, ink = 30): Float32Array {
  const g = new Float32Array(W * H).fill(paper);
  const t = Math.tan((deg * Math.PI) / 180);
  for (let line = 0; line < 30; line++) {
    const y0 = 80 + line * 32;
    for (let x = 90; x < 710; x++) {
      // gaps between "words"
      if (x % 60 > 50) continue;
      for (let dy = 0; dy < 12; dy++) {
        const y = Math.round(y0 + dy + (x - W / 2) * t);
        if (y >= 0 && y < H) g[y * W + x] = ink;
      }
    }
  }
  return g;
}

describe('estimateSkew', () => {
  it('finds the tilt of the text lines', () => {
    for (const deg of [-6, -2.5, 1.5, 4, 8]) {
      expect(estimateSkew(textPage(deg), W, H)).toBeCloseTo(deg, 0);
    }
  });

  it('leaves straight pages alone', () => {
    expect(estimateSkew(textPage(0), W, H)).toBe(0);
    expect(estimateSkew(textPage(0.1), W, H)).toBe(0);
  });

  it('returns 0 for a blank page', () => {
    expect(estimateSkew(new Float32Array(W * H).fill(250), W, H)).toBe(0);
  });
});

describe('background clean-up', () => {
  function shaded(): Float32Array {
    const g = textPage(0, 240, 60);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) g[y * W + x] -= (x / W) * 120;
    return g;
  }

  it('tells an uneven background from a clean one', () => {
    expect(backgroundSpread(textPage(0), W, H)).toBeLessThan(UNEVEN_BACKGROUND);
    expect(backgroundSpread(shaded(), W, H)).toBeGreaterThan(UNEVEN_BACKGROUND);
  });

  it('turns darkened paper white and keeps the ink dark', () => {
    const out = normalizeBackground(shaded(), W, H);
    // paper at the dark right edge, between two lines
    const paperRight = out[(80 + 32 * 10 + 20) * W + 700];
    const paperLeft = out[(80 + 32 * 10 + 20) * W + 100];
    const inkRight = out[(80 + 32 * 10 + 5) * W + 700];
    expect(paperRight).toBeGreaterThan(240);
    expect(paperLeft).toBeGreaterThan(240);
    expect(inkRight).toBeLessThan(80);
  });
});

describe('inkContrast', () => {
  it('tells faded print from black print', () => {
    expect(inkContrast(textPage(0))).toBeGreaterThan(FAINT_INK);
    expect(inkContrast(textPage(0, 235, 175))).toBeLessThan(FAINT_INK);
  });
});

describe('toGray', () => {
  it('weights the channels', () => {
    const g = toGray(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]));
    expect(g[0]).toBeCloseTo(255, 0);
    expect(g[1]).toBe(0);
  });
});

describe('unskewMatrix', () => {
  const apply = (m: number[], x: number, y: number) => [
    m[0] * x + m[2] * y + m[4],
    m[1] * x + m[3] * y + m[5],
  ];

  it('keeps the page centre in place', () => {
    const m = unskewMatrix(5, 600, 800);
    const [x, y] = apply(m, 300, 400);
    expect(x).toBeCloseTo(300, 6);
    expect(y).toBeCloseTo(400, 6);
  });

  it('tilts a straight line the way the scan is tilted', () => {
    // Lines running down to the right on screen go down in PDF space too
    // (y upwards), so the right end of a line ends up lower.
    const m = unskewMatrix(4, 600, 800);
    const [, yLeft] = apply(m, 100, 400);
    const [, yRight] = apply(m, 500, 400);
    expect(yRight).toBeLessThan(yLeft);
    expect((yLeft - yRight) / 400).toBeCloseTo(
      Math.tan((4 * Math.PI) / 180),
      2
    );
  });
});
