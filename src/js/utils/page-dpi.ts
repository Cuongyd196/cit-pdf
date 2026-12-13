import * as pdfjsLib from 'pdfjs-dist';

type Matrix = number[];

/** Pages drawn from text and lines have no resolution of their own. */
const VECTOR_DPI = 300;
const MIN_DPI = 150;
const MAX_DPI = 600;
/** An image covering less of the page than this does not make it a scan. */
const SCAN_COVERAGE = 0.5;
/** Larger canvases than this run out of memory (pixels). */
const MAX_PIXELS = 50_000_000;

function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

/** Resolution of the images that cover the page, or 0 when none does. */
export function scanDpi(
  fnArray: ArrayLike<number>,
  argsArray: ArrayLike<unknown>,
  pageArea: number
): number {
  const { OPS } = pdfjsLib;
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  let covered = 0;
  let dpi = 0;

  for (let i = 0; i < fnArray.length; i++) {
    const args = argsArray[i] as unknown[] | null;
    let width = 0;
    let height = 0;
    switch (fnArray[i]) {
      case OPS.save:
        stack.push(ctm);
        break;
      case OPS.restore:
      case OPS.paintFormXObjectEnd:
        ctm = stack.pop() ?? ctm;
        break;
      case OPS.transform:
        ctm = multiply(ctm, args as Matrix);
        break;
      case OPS.paintFormXObjectBegin:
        stack.push(ctm);
        if (args?.[0]) ctm = multiply(ctm, Array.from(args[0] as Matrix));
        break;
      case OPS.paintImageXObject:
        width = args?.[1] as number;
        height = args?.[2] as number;
        break;
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
        ({ width, height } = args?.[0] as { width: number; height: number });
        break;
    }
    if (!width || !height) continue;

    const drawnW = Math.hypot(ctm[0], ctm[1]);
    const drawnH = Math.hypot(ctm[2], ctm[3]);
    if (!drawnW || !drawnH) continue;
    // Strips of one scan add up; small logos and stamps are left out of the
    // resolution, as they can be far denser than the page itself.
    const area = drawnW * drawnH;
    covered += area;
    if (area >= pageArea * 0.02) {
      dpi = Math.max(dpi, (width / drawnW) * 72, (height / drawnH) * 72);
    }
  }

  return covered >= pageArea * SCAN_COVERAGE ? dpi : 0;
}

/** The resolution that keeps a page as sharp as it is in the file. */
export async function originalDpi(
  page: pdfjsLib.PDFPageProxy
): Promise<number> {
  const { width, height } = page.getViewport({ scale: 1 });
  let dpi = VECTOR_DPI;
  try {
    const ops = await page.getOperatorList();
    const unit = page.userUnit || 1;
    const found =
      scanDpi(ops.fnArray, ops.argsArray, (width * height) / (unit * unit)) /
      unit;
    if (found) dpi = Math.min(MAX_DPI, Math.max(MIN_DPI, found));
  } catch {
    // Unreadable content: the default resolution still draws what it can.
  }
  const largest = Math.sqrt(MAX_PIXELS / (width * height)) * 72;
  return Math.max(1, Math.floor(Math.min(Math.round(dpi), largest)));
}
