import Tesseract from 'tesseract.js';
import {
  PDFDocument,
  StandardFonts,
  rgb,
  PDFFont,
  degrees,
  pushGraphicsState,
  popGraphicsState,
  concatTransformationMatrix,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type { PDFPageProxy } from 'pdfjs-dist';
import { getFontForLanguage } from './font-loader.js';
import { languageToFontFamily } from '../config/font-mappings.js';
import { OcrPage, OcrLine } from '@/types';
import {
  parseHocrDocument,
  calculateWordTransform,
  calculateSpaceTransform,
  scaleOcrPageToPdfPoints,
} from './hocr-transform.js';
import { getPDFDocument } from './helpers.js';
import { loadPdfDocument } from './load-pdf-document.js';
import { createConfiguredTesseractWorker } from './tesseract-runtime.js';
import { prepareCanvasForOcr, unskewMatrix } from './ocr-preprocess.js';
import { shownPage } from './shown-page.js';

export interface OcrOptions {
  language: string;
  resolution: number;
  /**
   * Always even out the background before recognition. It is also done
   * on its own when a page's background is grey or uneven.
   */
  binarize: boolean;
  /** Straighten tilted pages before recognition (default on). */
  deskew?: boolean;
  whitelist: string;
  embedFullFonts?: boolean;
  psm?: Tesseract.PSM;
  perPageTimeoutMs?: number;
  /**
   * Add the text layer to the document itself, which keeps its bookmarks,
   * form and properties, instead of building a new one from its pages.
   */
  keepDocument?: boolean;
  /** 0-based pages to recognize; the others stay as they are. */
  pageIndices?: number[];
  /** Leave pages alone that already have text to select. */
  skipPagesWithText?: boolean;
  /** Stops before the next page, with the signal's reason. */
  signal?: AbortSignal;
  /**
   * Build pages that hold only the recognized text, drawn visibly line by
   * line, instead of the scan with a hidden text layer. Meant as input for
   * a text-based conversion such as PDF to Word.
   */
  textOnly?: boolean;
  onProgress?: (status: string, progress: number) => void;
}

export interface OcrWarning {
  page: number;
  kind: 'recognize-timeout' | 'recognize-error' | 'draw-error' | 'page-error';
  message: string;
}

export interface OcrResult {
  pdfBytes: Uint8Array;
  pdfDoc: PDFDocument;
  fullText: string;
  warnings: OcrWarning[];
  /** Pages that went through recognition. */
  recognizedPages: number;
}

// A page number or a header added to a scan does not make it a text page.
const TEXT_PAGE_MIN_CHARS = 50;

async function hasOwnText(page: PDFPageProxy): Promise<boolean> {
  const content = await page.getTextContent();
  let chars = 0;
  for (const item of content.items) {
    if ('str' in item) chars += item.str.replace(/\s/g, '').length;
  }
  return chars >= TEXT_PAGE_MIN_CHARS;
}

function drawOcrTextLayer(
  page: ReturnType<typeof PDFDocument.prototype.addPage>,
  ocrPage: OcrPage,
  pageHeight: number,
  primaryFont: PDFFont,
  latinFont: PDFFont
): { droppedWords: number; droppedSpaces: number } {
  let droppedWords = 0;
  let droppedSpaces = 0;
  ocrPage.lines.forEach(function (line: OcrLine) {
    const words =
      line.direction === 'rtl' ? [...line.words].reverse() : line.words;
    const lineRotation = degrees(
      -line.textangle + Math.atan(line.baseline.slope) * (180 / Math.PI)
    );

    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const text = word.text.replace(/[\p{Cc}\p{Cf}]/gu, '');

      if (!text.trim()) continue;

      const hasNonLatin = /[^\p{ASCII}]/u.test(text);
      const font = hasNonLatin ? primaryFont : latinFont;

      if (!font) {
        droppedWords++;
        continue;
      }

      const transform = calculateWordTransform(
        word,
        line,
        pageHeight,
        (txt: string, size: number) => {
          try {
            return font.widthOfTextAtSize(txt, size);
          } catch {
            return 0;
          }
        }
      );

      if (transform.fontSize <= 0) continue;

      try {
        page.drawText(text, {
          x: transform.x,
          y: transform.y,
          font,
          size: transform.fontSize,
          color: rgb(0, 0, 0),
          opacity: 0,
          rotate: lineRotation,
        });
      } catch {
        droppedWords++;
      }

      if (line.injectWordBreaks && i < words.length - 1) {
        const nextWord = words[i + 1];
        const spaceTransform = calculateSpaceTransform(
          word,
          nextWord,
          line,
          pageHeight,
          (size: number) => {
            try {
              return font.widthOfTextAtSize(' ', size);
            } catch {
              return 0;
            }
          }
        );

        if (spaceTransform && spaceTransform.horizontalScale > 0.1) {
          try {
            page.drawText(' ', {
              x: spaceTransform.x,
              y: spaceTransform.y,
              font,
              size: spaceTransform.fontSize,
              color: rgb(0, 0, 0),
              opacity: 0,
              rotate: lineRotation,
            });
          } catch {
            droppedSpaces++;
          }
        }
      }
    }
  });
  return { droppedWords, droppedSpaces };
}

// Share of a line's height that lies below the baseline (descenders).
const DESCENT_RATIO = 0.22;
const MIN_TEXT_SIZE = 4;

/**
 * Draws each recognized line as one visible run of text where the scan had
 * it. One font size per line, in half-point steps, so the lines of a
 * paragraph come out alike instead of every word getting its own size.
 */
function drawOcrTextLines(
  page: ReturnType<typeof PDFDocument.prototype.addPage>,
  ocrPage: OcrPage,
  pageHeight: number,
  primaryFont: PDFFont,
  latinFont: PDFFont
): number {
  let droppedLines = 0;
  for (const line of ocrPage.lines) {
    const text = line.words
      .map((word) => word.text.replace(/[\p{Cc}\p{Cf}]/gu, '').trim())
      .filter(Boolean)
      .join(' ');
    if (!text) continue;

    const font = /[^\p{ASCII}]/u.test(text) ? primaryFont : latinFont;
    const width = line.bbox.x1 - line.bbox.x0;
    const height = line.bbox.y1 - line.bbox.y0;
    try {
      const widthAtOne = font.widthOfTextAtSize(text, 1);
      const fitted = widthAtOne > 0 ? width / widthAtOne : height;
      const size = Math.max(
        MIN_TEXT_SIZE,
        Math.round(Math.min(fitted, height) * 2) / 2
      );
      page.drawText(text, {
        x: line.bbox.x0,
        y: pageHeight - line.bbox.y1 + height * DESCENT_RATIO,
        font,
        size,
        color: rgb(0, 0, 0),
      });
    } catch {
      droppedLines++;
    }
  }
  return droppedLines;
}

const DEFAULT_PER_PAGE_TIMEOUT_MS = 5 * 60 * 1000;
const PDF_CLEANUP_INTERVAL_PAGES = 25;

function recognizeWithTimeout(
  worker: Tesseract.Worker,
  canvas: HTMLCanvasElement,
  timeoutMs: number
): Promise<Tesseract.RecognizeResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`OCR recognize timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    worker
      .recognize(canvas, {}, { text: true, hocr: true })
      .then((result) => {
        clearTimeout(timer);
        resolve(result);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

export async function performOcr(
  pdfBytes: Uint8Array | ArrayBuffer,
  options: OcrOptions
): Promise<OcrResult> {
  const {
    language,
    resolution,
    binarize,
    deskew,
    whitelist,
    embedFullFonts,
    psm,
    perPageTimeoutMs,
    textOnly,
    keepDocument,
    pageIndices,
    skipPagesWithText,
    signal,
    onProgress,
  } = options;
  const wanted = pageIndices ? new Set(pageIndices) : null;
  let recognizedPages = 0;
  const progress = onProgress || (() => {});
  const pageTimeoutMs = perPageTimeoutMs ?? DEFAULT_PER_PAGE_TIMEOUT_MS;
  const warnings: OcrWarning[] = [];

  const worker = await createConfiguredTesseractWorker(
    language,
    1,
    function (m: { status: string; progress: number }) {
      progress(m.status, m.progress || 0);
    }
  );

  let fullText = '';
  let newPdfDoc: PDFDocument | undefined;

  try {
    await worker.setParameters({
      tessedit_pageseg_mode: psm ?? Tesseract.PSM.AUTO,
    });

    if (whitelist) {
      await worker.setParameters({
        tessedit_char_whitelist: whitelist,
      });
    }

    const sourcePdfDoc = await loadPdfDocument(pdfBytes);
    const pdf = await getPDFDocument({ data: pdfBytes }).promise;
    newPdfDoc = keepDocument ? sourcePdfDoc : await PDFDocument.create();

    newPdfDoc.registerFontkit(fontkit);

    progress('Loading fonts...', 0);

    const selectedLangs = language.split('+');
    const cjkLangs = ['jpn', 'chi_sim', 'chi_tra', 'kor'];
    const indicLangs = [
      'hin',
      'ben',
      'guj',
      'kan',
      'mal',
      'ori',
      'pan',
      'tam',
      'tel',
      'sin',
    ];
    const priorityLangs = [...cjkLangs, ...indicLangs, 'ara', 'rus', 'ukr'];

    const primaryLang =
      selectedLangs.find((l) => priorityLangs.includes(l)) ||
      selectedLangs[0] ||
      'eng';

    const hasCJK = selectedLangs.some((l) => cjkLangs.includes(l));
    const hasLatin =
      selectedLangs.some((l) => !priorityLangs.includes(l)) ||
      selectedLangs.includes('eng');
    const primaryFontFamily = languageToFontFamily[primaryLang] ?? 'Noto Sans';
    const latinFontFamily = languageToFontFamily['eng'] ?? 'Noto Sans';
    const sharesLatinFamily = primaryFontFamily === latinFontFamily;
    const needsSeparateLatinFont =
      priorityLangs.includes(primaryLang) &&
      hasLatin &&
      !hasCJK &&
      !sharesLatinFamily;

    let primaryFont: PDFFont;
    let latinFont: PDFFont;

    try {
      if (needsSeparateLatinFont) {
        const [scriptFontBytes, latinFontBytes] = await Promise.all([
          getFontForLanguage(primaryLang),
          getFontForLanguage('eng'),
        ]);
        primaryFont = await newPdfDoc.embedFont(scriptFontBytes, {
          subset: !embedFullFonts,
        });
        latinFont = await newPdfDoc.embedFont(latinFontBytes, {
          subset: !embedFullFonts,
        });
      } else {
        const fontBytes = await getFontForLanguage(primaryLang);
        primaryFont = await newPdfDoc.embedFont(fontBytes, {
          subset: !embedFullFonts,
        });
        latinFont = primaryFont;
      }
    } catch (e) {
      console.error('Font loading failed, falling back to Helvetica', e);
      primaryFont = await newPdfDoc.embedFont(StandardFonts.Helvetica);
      latinFont = primaryFont;
    }

    for (let i = 1; i <= pdf.numPages; i++) {
      progress(
        `Processing page ${i} of ${pdf.numPages}`,
        (i - 1) / pdf.numPages
      );

      signal?.throwIfAborted();
      if (wanted && !wanted.has(i - 1)) continue;
      const pdfJsPage = await pdf.getPage(i);
      try {
        if (skipPagesWithText && (await hasOwnText(pdfJsPage))) continue;
        recognizedPages++;
        const viewport = pdfJsPage.getViewport({ scale: resolution });

        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Failed to create canvas context');

        await pdfJsPage.render({ canvasContext: context, viewport, canvas })
          .promise;

        // Recognition runs on the straightened page; the hidden text layer
        // is turned back by the same angle so it lies over the scan.
        const { skew } = prepareCanvasForOcr(canvas, {
          deskew: deskew !== false,
          forceClean: binarize,
        });

        let pageText = '';
        let pageHocr = '';
        try {
          const result = await recognizeWithTimeout(
            worker,
            canvas,
            pageTimeoutMs
          );
          pageText = result.data.text ?? '';
          pageHocr = result.data.hocr ?? '';
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          warnings.push({
            page: i,
            kind: /timed out/i.test(message)
              ? 'recognize-timeout'
              : 'recognize-error',
            message,
          });
        }

        canvas.width = 0;
        canvas.height = 0;

        if (textOnly) {
          // The rendered page, rotation included, is what was recognized.
          const size = pdfJsPage.getViewport({ scale: 1 });
          const textPage = newPdfDoc.addPage([size.width, size.height]);
          if (pageHocr) {
            const ocrPage = parseHocrDocument(pageHocr);
            scaleOcrPageToPdfPoints(ocrPage, size.width, size.height);
            const droppedLines = drawOcrTextLines(
              textPage,
              ocrPage,
              size.height,
              primaryFont,
              latinFont
            );
            if (droppedLines > 0) {
              warnings.push({
                page: i,
                kind: 'draw-error',
                message: `${droppedLines} line(s) could not be written`,
              });
            }
          }
          fullText += pageText + '\n\n';
          continue;
        }

        let outPage: ReturnType<typeof newPdfDoc.addPage>;
        if (keepDocument) {
          outPage = newPdfDoc.getPage(i - 1);
        } else {
          const [copied] = await newPdfDoc.copyPages(sourcePdfDoc, [i - 1]);
          outPage = newPdfDoc.addPage(copied);
        }

        if (pageHocr) {
          const ocrPage = parseHocrDocument(pageHocr);
          // Recognition saw the page as shown: turned by its /Rotate and cut
          // to its crop box. The layer is drawn in that view, then placed.
          const shown = shownPage(pdfJsPage.rotate, pdfJsPage.view);
          scaleOcrPageToPdfPoints(ocrPage, shown.width, shown.height);
          outPage.pushOperators(
            pushGraphicsState(),
            concatTransformationMatrix(...shown.toPage)
          );
          if (skew) {
            outPage.pushOperators(
              concatTransformationMatrix(
                ...unskewMatrix(skew, shown.width, shown.height)
              )
            );
          }
          const drawStats = drawOcrTextLayer(
            outPage,
            ocrPage,
            shown.height,
            primaryFont,
            latinFont
          );
          outPage.pushOperators(popGraphicsState());
          if (drawStats.droppedWords > 0 || drawStats.droppedSpaces > 0) {
            warnings.push({
              page: i,
              kind: 'draw-error',
              message: `${drawStats.droppedWords} word(s) and ${drawStats.droppedSpaces} space(s) failed to render in the text layer`,
            });
          }
        }

        fullText += pageText + '\n\n';
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push({ page: i, kind: 'page-error', message });
      } finally {
        pdfJsPage.cleanup();
      }

      if (i % PDF_CLEANUP_INTERVAL_PAGES === 0) {
        pdf.cleanup();
      }
    }
  } finally {
    await worker.terminate();
  }

  if (!newPdfDoc) {
    throw new Error('OCR aborted before any page was processed');
  }

  const savedBytes = await newPdfDoc.save();

  return {
    pdfBytes: new Uint8Array(savedBytes),
    pdfDoc: newPdfDoc,
    fullText,
    warnings,
    recognizedPages,
  };
}
