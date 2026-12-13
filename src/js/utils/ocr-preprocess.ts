/**
 * Image clean-up before OCR: straightening a tilted scan and evening out a
 * grey or uneven background. Tesseract loses most of a page tilted by 3° or
 * more, or one whose paper darkens towards an edge; both are common in
 * phone photos and old scans.
 */

/** Grey levels (0–255) of an RGBA buffer, one value per pixel. */
export function toGray(rgba: Uint8ClampedArray): Float32Array {
  const gray = new Float32Array(rgba.length / 4);
  for (let i = 0; i < gray.length; i++) {
    const p = i * 4;
    gray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  }
  return gray;
}

/** Box-averaged copy of a grey image, `outWidth` pixels wide. */
function shrink(
  gray: Float32Array,
  width: number,
  height: number,
  outWidth: number
): { gray: Float32Array; width: number; height: number } {
  if (width <= outWidth) return { gray, width, height };
  const k = width / outWidth;
  const ow = outWidth;
  const oh = Math.max(1, Math.floor(height / k));
  const out = new Float32Array(ow * oh);
  for (let oy = 0; oy < oh; oy++) {
    const y0 = Math.floor(oy * k);
    const y1 = Math.min(height, Math.floor((oy + 1) * k));
    for (let ox = 0; ox < ow; ox++) {
      const x0 = Math.floor(ox * k);
      const x1 = Math.min(width, Math.floor((ox + 1) * k));
      let sum = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) sum += gray[row + x];
      }
      out[oy * ow + ox] = sum / Math.max(1, (x1 - x0) * (y1 - y0));
    }
  }
  return { gray: out, width: ow, height: oh };
}

const SKEW_SAMPLE_WIDTH = 700;
const MAX_SKEW = 10;
const MIN_SKEW = 0.3;

/**
 * Tilt of the text lines in degrees, positive when lines run downwards to
 * the right (clockwise on screen); 0 when no clear tilt is found.
 *
 * Projects the dark pixels of a small copy along each candidate angle; at
 * the right angle the lines and the gaps between them stand out as sharp
 * peaks and troughs.
 */
export function estimateSkew(
  gray: Float32Array,
  width: number,
  height: number
): number {
  const s = shrink(gray, width, height, SKEW_SAMPLE_WIDTH);
  let mean = 0;
  for (let i = 0; i < s.gray.length; i++) mean += s.gray[i];
  mean /= s.gray.length || 1;

  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < s.gray.length; i++) {
    if (s.gray[i] < mean - 25) {
      xs.push(i % s.width);
      ys.push(Math.floor(i / s.width));
    }
  }
  if (xs.length < 200) return 0;

  const bins = new Float64Array(s.height * 3);
  const score = (deg: number): number => {
    const t = Math.tan((deg * Math.PI) / 180);
    bins.fill(0);
    for (let i = 0; i < xs.length; i++) {
      const b = Math.round(ys[i] - xs[i] * t) + s.height;
      if (b >= 0 && b < bins.length) bins[b]++;
    }
    let e = 0;
    for (let i = 1; i < bins.length; i++) e += (bins[i] - bins[i - 1]) ** 2;
    return e;
  };

  let best = 0;
  let bestScore = -1;
  for (let a = -MAX_SKEW; a <= MAX_SKEW + 1e-9; a += 0.5) {
    const v = score(a);
    if (v > bestScore) {
      bestScore = v;
      best = a;
    }
  }
  const coarse = best;
  for (let a = coarse - 0.5; a <= coarse + 0.5 + 1e-9; a += 0.1) {
    const v = score(a);
    if (v > bestScore) {
      bestScore = v;
      best = a;
    }
  }
  // A page without lines of text (a photo, a drawing) has no clear winner;
  // leave it as it is.
  if (bestScore < score(0) * 1.15) return 0;
  if (Math.abs(best) < MIN_SKEW) return 0;
  return Math.round(best * 10) / 10;
}

/**
 * How uneven the background is. The page is cut into an 8 × 8 grid and the
 * paper brightness of each cell (its 90th percentile, so ink does not
 * count) is taken; the result is the spread between the darker and the
 * brighter cells. Even paper, white or uniformly grey, scores near 0
 * however dense the text; paper that darkens towards an edge scores high.
 */
export function backgroundSpread(
  gray: Float32Array,
  width: number,
  height: number
): number {
  const s = shrink(gray, width, height, 160);
  const n = 8;
  const levels: number[] = [];
  for (let ty = 0; ty < n; ty++) {
    for (let tx = 0; tx < n; tx++) {
      const x0 = Math.floor((tx * s.width) / n);
      const x1 = Math.floor(((tx + 1) * s.width) / n);
      const y0 = Math.floor((ty * s.height) / n);
      const y1 = Math.floor(((ty + 1) * s.height) / n);
      const cell: number[] = [];
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) cell.push(s.gray[y * s.width + x]);
      if (!cell.length) continue;
      cell.sort((p, q) => p - q);
      levels.push(cell[Math.floor(cell.length * 0.9)]);
    }
  }
  if (levels.length < 4) return 0;
  levels.sort((p, q) => p - q);
  // Ignore the outermost cells: a photo or a dark margin is not paper.
  return (
    levels[Math.floor(levels.length * 0.9)] -
    levels[Math.floor(levels.length * 0.1)]
  );
}

export const UNEVEN_BACKGROUND = 40;

/**
 * How dark the ink is against the paper: the gap between the typical
 * (median) grey level and the darkest 0.5% of a sample of pixels. Black
 * print on white paper scores about 200; a faded copy scores under 100.
 */
export function inkContrast(gray: Float32Array): number {
  const step = Math.max(1, Math.floor(gray.length / 200000));
  const sample: number[] = [];
  for (let i = 0; i < gray.length; i += step) sample.push(gray[i]);
  if (!sample.length) return 255;
  sample.sort((p, q) => p - q);
  return (
    sample[Math.floor(sample.length * 0.5)] -
    sample[Math.floor(sample.length * 0.005)]
  );
}

export const FAINT_INK = 100;

/**
 * Divides every pixel by the average brightness around it, so the paper
 * comes out evenly white however dark or uneven it was, then stretches the
 * contrast so faint ink turns dark. Unlike a fixed black-and-white
 * threshold it keeps the soft edges Tesseract reads small letters and
 * Vietnamese marks from.
 */
export function normalizeBackground(
  gray: Float32Array,
  width: number,
  height: number
): Float32Array {
  const w = width;
  const h = height;
  const stride = w + 1;
  const sums = new Float64Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += gray[y * w + x];
      sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + row;
    }
  }
  const r = Math.max(4, Math.round(w / 30));
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const t = Math.max(0, y - r);
    const b = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const l = Math.max(0, x - r);
      const rr = Math.min(w, x + r + 1);
      const total =
        sums[b * stride + rr] -
        sums[t * stride + rr] -
        sums[b * stride + l] +
        sums[t * stride + l];
      const mean = total / ((rr - l) * (b - t)) || 1;
      out[y * w + x] = Math.min(255, (gray[y * w + x] / mean) * 235);
    }
  }
  const hist = new Float64Array(256);
  for (let i = 0; i < out.length; i++) hist[out[i] | 0]++;
  let lo = 0;
  for (let acc = 0; lo < 255; lo++) {
    acc += hist[lo];
    if (acc > out.length * 0.01) break;
  }
  const hi = 225;
  lo = Math.min(lo, hi - 30);
  const span = hi - lo;
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.max(0, Math.min(255, ((out[i] - lo) / span) * 255));
  }
  return out;
}

/**
 * PDF transformation matrix that turns text laid out on the straightened
 * image back onto the tilted page: a rotation by `skew` degrees, clockwise
 * on screen, about the page centre. Coordinates are PDF points, y upwards.
 */
export function unskewMatrix(
  skew: number,
  pageWidth: number,
  pageHeight: number
): [number, number, number, number, number, number] {
  const phi = (-skew * Math.PI) / 180;
  const c = Math.cos(phi);
  const s = Math.sin(phi);
  const cx = pageWidth / 2;
  const cy = pageHeight / 2;
  return [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy];
}

export interface PreparedOcrImage {
  /** Degrees the page was turned back by; 0 when left as it was. */
  skew: number;
  /** Whether the background was evened out. */
  cleaned: boolean;
}

/**
 * Straightens and, when the background is uneven, the ink faint, or `forceClean` is set,
 * cleans a rendered page in place before it goes to Tesseract.
 */
export function prepareCanvasForOcr(
  canvas: HTMLCanvasElement,
  options: { deskew?: boolean; forceClean?: boolean } = {}
): PreparedOcrImage {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  if (!ctx || !w || !h) return { skew: 0, cleaned: false };

  let image = ctx.getImageData(0, 0, w, h);
  let gray = toGray(image.data);
  let skew = 0;

  if (options.deskew !== false) {
    skew = estimateSkew(gray, w, h);
    if (skew) {
      const copy = document.createElement('canvas');
      copy.width = w;
      copy.height = h;
      copy.getContext('2d')?.putImageData(image, 0, 0);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      ctx.translate(w / 2, h / 2);
      ctx.rotate((-skew * Math.PI) / 180);
      ctx.drawImage(copy, -w / 2, -h / 2);
      ctx.restore();
      copy.width = 0;
      copy.height = 0;
      image = ctx.getImageData(0, 0, w, h);
      gray = toGray(image.data);
    }
  }

  const cleaned =
    options.forceClean === true ||
    backgroundSpread(gray, w, h) > UNEVEN_BACKGROUND ||
    inkContrast(gray) < FAINT_INK;
  if (cleaned) {
    const out = normalizeBackground(gray, w, h);
    const d = image.data;
    for (let i = 0; i < out.length; i++) {
      const p = i * 4;
      d[p] = d[p + 1] = d[p + 2] = out[i];
      d[p + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
  }

  return { skew, cleaned };
}
