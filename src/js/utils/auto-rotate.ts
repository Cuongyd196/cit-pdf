import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';

/**
 * Detecting which way up each page of a PDF is, so the Rotate PDF tool can
 * pre-fill the rotation for every page instead of making the user turn
 * thumbnails one by one.
 *
 * Two signals, in order:
 *
 * 1. The direction of the page's own extractable text (pdf.js). A text
 *    item's transform lives in unrotated page space, so its "up" vector
 *    says how the text sits on the page before the viewer's /Rotate is
 *    applied. Voting by character count keeps a rotated watermark or a
 *    sideways table from outvoting the body text.
 * 2. For scanned pages with no usable text, Tesseract orientation and
 *    script detection (OSD) over a rendering of the page as displayed.
 *    OSD needs the legacy engine and the `osd` language data, so that
 *    worker is only created when a document actually has scanned pages.
 *
 * A result is a clockwise correction in degrees to add to the page's
 * current rotation, or null when neither signal was confident enough and
 * the page should be left exactly as it is.
 */

/** Below this many non-space characters a page counts as having no text. */
export const MIN_TEXT_CHARS = 20;

/** The winning text direction must hold at least this share of the vote. */
export const MIN_TEXT_VOTE_SHARE = 0.6;

/**
 * Minimum Tesseract OSD orientation confidence. Clear pages score well
 * into double figures; near-empty or noisy ones score around or below 1,
 * and a wrong guess is worse than leaving the page for the user.
 */
export const MIN_OSD_CONFIDENCE = 1.5;

const OSD_FIRST_SCALE = 2;
const OSD_RETRY_SCALE = 3;
/** Keeps a huge page from turning into an enormous canvas. */
const OSD_MAX_DIMENSION = 2600;

export type OrientationSource = 'text' | 'osd';

export interface PageOrientationResult {
  /** 0-based page index. */
  pageIndex: number;
  /**
   * Clockwise degrees to add to the page's current rotation to stand it
   * upright (0, 90, 180 or 270), or null when detection was not confident
   * enough and the page must be left alone.
   */
  correctionDegrees: number | null;
  source: OrientationSource | null;
  /** Vote share for text pages, OSD confidence for scanned pages. */
  confidence: number | null;
}

export interface TextOrientationVote {
  /** Direction the text runs, in degrees CCW from page-space +x. */
  angleDegrees: number;
  /** Weight of the vote, normally a character count. */
  weight: number;
}

/** Normalizes an angle into [0, 360). */
export function normalizeDegrees(degrees: number): number {
  return ((degrees % 360) + 360) % 360;
}

/** Snaps an angle to the nearest quarter turn: 0, 90, 180 or 270. */
export function snapToQuarterTurn(degrees: number): number {
  return normalizeDegrees(Math.round(degrees / 90) * 90);
}

/**
 * The direction a pdf.js text item runs, in degrees counter-clockwise
 * from the +x axis of unrotated page space (0 for ordinary upright text
 * on a page with no /Rotate).
 *
 * Derived from the transform's "up" vector (c, d) rather than its
 * baseline vector (a, b): right-to-left text can carry a mirrored
 * baseline, but its glyphs still stand the same way up.
 */
export function textItemAngleDegrees(transform: readonly number[]): number {
  const [a, b, c, d] = transform;
  if (c || d) {
    return normalizeDegrees((Math.atan2(d, c) * 180) / Math.PI - 90);
  }
  return normalizeDegrees((Math.atan2(b, a) * 180) / Math.PI);
}

export interface TextOrientationResult {
  /** Winning direction, snapped to a quarter turn. */
  angleDegrees: number;
  totalWeight: number;
  winningWeight: number;
  /** winningWeight / totalWeight, in (0, 1]. */
  share: number;
}

/**
 * Picks the dominant text direction on a page. Returns null when there is
 * too little text to judge, or when no direction holds a clear majority
 * (a page that genuinely mixes orientations should not be guessed at).
 */
export function voteTextOrientation(
  votes: readonly TextOrientationVote[],
  minTotalWeight: number = MIN_TEXT_CHARS,
  minShare: number = MIN_TEXT_VOTE_SHARE
): TextOrientationResult | null {
  const totals = new Map<number, number>();
  let totalWeight = 0;
  for (const vote of votes) {
    if (!Number.isFinite(vote.angleDegrees) || !(vote.weight > 0)) continue;
    const snapped = snapToQuarterTurn(vote.angleDegrees);
    totals.set(snapped, (totals.get(snapped) ?? 0) + vote.weight);
    totalWeight += vote.weight;
  }
  if (totalWeight < minTotalWeight) return null;

  let angleDegrees = 0;
  let winningWeight = 0;
  for (const [angle, weight] of totals) {
    if (weight > winningWeight) {
      angleDegrees = angle;
      winningWeight = weight;
    }
  }
  const share = winningWeight / totalWeight;
  if (share < minShare) return null;
  return { angleDegrees, totalWeight, winningWeight, share };
}

/**
 * Clockwise correction to add to a page's rotation so its text stands
 * upright, given the text direction in unrotated page space and the
 * page's current /Rotate (which a viewer applies clockwise).
 */
export function correctionForTextOrientation(
  textAngleDegrees: number,
  pageRotateDegrees: number
): number {
  return snapToQuarterTurn(textAngleDegrees - pageRotateDegrees);
}

/**
 * Clockwise correction from a Tesseract OSD result over a rendering of
 * the page as displayed. `orientation_degrees` is already the clockwise
 * rotation that stands the image upright; it is only trusted when the
 * confidence clears the threshold.
 */
export function correctionForOsdOrientation(
  orientationDegrees: number | null | undefined,
  orientationConfidence: number | null | undefined,
  minConfidence: number = MIN_OSD_CONFIDENCE
): number | null {
  if (
    orientationDegrees === null ||
    orientationDegrees === undefined ||
    !Number.isFinite(orientationDegrees) ||
    orientationConfidence === null ||
    orientationConfidence === undefined ||
    !Number.isFinite(orientationConfidence) ||
    orientationConfidence < minConfidence
  ) {
    return null;
  }
  return snapToQuarterTurn(orientationDegrees);
}

export interface OrientationSummary {
  /** 1-based pages that need turning. */
  rotatedPages: number[];
  /** 1-based pages already upright. */
  uprightPages: number[];
  /** 1-based pages detection could not judge; left untouched. */
  skippedPages: number[];
  textPages: number;
  osdPages: number;
}

export function summarizeOrientationResults(
  results: readonly PageOrientationResult[]
): OrientationSummary {
  const summary: OrientationSummary = {
    rotatedPages: [],
    uprightPages: [],
    skippedPages: [],
    textPages: 0,
    osdPages: 0,
  };
  for (const result of results) {
    const pageNumber = result.pageIndex + 1;
    if (result.correctionDegrees === null) {
      summary.skippedPages.push(pageNumber);
      continue;
    }
    if (result.source === 'text') summary.textPages++;
    if (result.source === 'osd') summary.osdPages++;
    if (result.correctionDegrees === 0) {
      summary.uprightPages.push(pageNumber);
    } else {
      summary.rotatedPages.push(pageNumber);
    }
  }
  return summary;
}

async function detectFromText(
  page: PDFPageProxy
): Promise<PageOrientationResult | null> {
  const content = await page.getTextContent();
  const votes: TextOrientationVote[] = [];
  for (const item of content.items) {
    if (!('str' in item)) continue;
    // Vertical writing runs top-to-bottom on an upright page, so its
    // direction says nothing about the page's orientation.
    if (item.dir === 'ttb') continue;
    const weight = item.str.replace(/\s/g, '').length;
    if (weight === 0) continue;
    votes.push({
      angleDegrees: textItemAngleDegrees(item.transform),
      weight,
    });
  }
  const vote = voteTextOrientation(votes);
  if (!vote) return null;
  return {
    pageIndex: page.pageNumber - 1,
    correctionDegrees: correctionForTextOrientation(
      vote.angleDegrees,
      page.rotate
    ),
    source: 'text',
    confidence: vote.share,
  };
}

async function renderPageCanvas(
  page: PDFPageProxy,
  scale: number
): Promise<HTMLCanvasElement> {
  // The default viewport rotation is the page's /Rotate, so the canvas
  // shows the page exactly as a viewer (and the thumbnail) does.
  const unscaled = page.getViewport({ scale: 1 });
  const capped = Math.min(
    scale,
    OSD_MAX_DIMENSION / Math.max(unscaled.width, unscaled.height)
  );
  const viewport = page.getViewport({ scale: capped });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Failed to create canvas context');
  await page.render({ canvasContext: context, viewport, canvas }).promise;
  return canvas;
}

interface OsdWorker {
  detect: (image: HTMLCanvasElement) => Promise<{
    data: {
      orientation_degrees: number | null;
      orientation_confidence: number | null;
    };
  }>;
  terminate: () => Promise<unknown>;
}

async function createOsdWorker(): Promise<OsdWorker> {
  // Loaded on demand: documents with a text layer never pay for the
  // Tesseract engine or its language data.
  const { createConfiguredTesseractWorker } =
    await import('./tesseract-runtime.js');
  // OSD only exists in the legacy engine and needs the `osd` language
  // data; the usual OCR worker (LSTM core, a real language) silently
  // reports every page as upright with zero confidence.
  const worker = await createConfiguredTesseractWorker(
    'osd',
    0,
    undefined,
    undefined,
    {
      legacyCore: true,
      legacyLang: true,
    }
  );
  return worker as unknown as OsdWorker;
}

async function detectFromOsd(
  worker: OsdWorker,
  page: PDFPageProxy
): Promise<PageOrientationResult> {
  const skipped: PageOrientationResult = {
    pageIndex: page.pageNumber - 1,
    correctionDegrees: null,
    source: null,
    confidence: null,
  };
  for (const scale of [OSD_FIRST_SCALE, OSD_RETRY_SCALE]) {
    const canvas = await renderPageCanvas(page, scale);
    const { data } = await worker.detect(canvas);
    const correction = correctionForOsdOrientation(
      data.orientation_degrees,
      data.orientation_confidence
    );
    if (correction !== null) {
      return {
        pageIndex: page.pageNumber - 1,
        correctionDegrees: correction,
        source: 'osd',
        confidence: data.orientation_confidence,
      };
    }
    // A null or low-confidence result at the first scale often just
    // means the rendering was too small to read; retry once, larger.
  }
  return skipped;
}

export interface DetectOrientationOptions {
  onProgress?: (message: string, percent: number) => void;
  /** Injectable for tests; defaults to the real Tesseract OSD worker. */
  createOsdWorker?: () => Promise<OsdWorker>;
}

/**
 * Detects the orientation of every page. Pages whose orientation cannot
 * be judged confidently come back with a null correction rather than a
 * guess. If the OSD worker cannot start at all (for example a build that
 * does not bundle the `osd` data), scanned pages are reported that way
 * too and text pages still get their result.
 */
export async function detectPageOrientations(
  pdfJsDoc: PDFDocumentProxy,
  options: DetectOrientationOptions = {}
): Promise<PageOrientationResult[]> {
  const { onProgress } = options;
  const results: PageOrientationResult[] = new Array(pdfJsDoc.numPages);
  const scannedPages: PDFPageProxy[] = [];

  for (let i = 1; i <= pdfJsDoc.numPages; i++) {
    onProgress?.(
      `Detecting page orientation: ${i} of ${pdfJsDoc.numPages}`,
      ((i - 1) / pdfJsDoc.numPages) * 100
    );
    const page = await pdfJsDoc.getPage(i);
    let result: PageOrientationResult | null = null;
    try {
      result = await detectFromText(page);
    } catch (error) {
      console.error(`Text orientation failed on page ${i}:`, error);
    }
    if (result) {
      results[i - 1] = result;
    } else {
      scannedPages.push(page);
    }
  }

  if (scannedPages.length > 0) {
    let worker: OsdWorker | null = null;
    try {
      onProgress?.(
        `Loading orientation detection for ${scannedPages.length} scanned page(s)...`,
        (results.filter(Boolean).length / pdfJsDoc.numPages) * 100
      );
      worker = await (options.createOsdWorker ?? createOsdWorker)();
    } catch (error) {
      console.error('Orientation detection worker failed to start:', error);
    }
    try {
      for (const page of scannedPages) {
        onProgress?.(
          `Detecting page orientation: ${page.pageNumber} of ${pdfJsDoc.numPages}`,
          ((page.pageNumber - 1) / pdfJsDoc.numPages) * 100
        );
        if (!worker) {
          results[page.pageNumber - 1] = {
            pageIndex: page.pageNumber - 1,
            correctionDegrees: null,
            source: null,
            confidence: null,
          };
          continue;
        }
        try {
          results[page.pageNumber - 1] = await detectFromOsd(worker, page);
        } catch (error) {
          console.error(
            `Orientation detection failed on page ${page.pageNumber}:`,
            error
          );
          results[page.pageNumber - 1] = {
            pageIndex: page.pageNumber - 1,
            correctionDegrees: null,
            source: null,
            confidence: null,
          };
        }
      }
    } finally {
      try {
        await worker?.terminate();
      } catch {
        // The results are already in; a worker that will not stop
        // cleanly should not turn them into a failure.
      }
    }
  }

  return results;
}
