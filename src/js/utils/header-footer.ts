import { rgb, StandardFonts, type PDFFont } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { getFontForLanguage } from './font-loader.js';
import { loadPdfDocument } from './load-pdf-document.js';
import { drawAsShown } from './shown-page.js';

export interface HeaderFooterTexts {
  headerLeft: string;
  headerCenter: string;
  headerRight: string;
  footerLeft: string;
  footerCenter: string;
  footerRight: string;
}

export interface HeaderFooterOptions {
  texts: HeaderFooterTexts;
  fontSize: number;
  color: { r: number; g: number; b: number };
  /** 0-based pages to write on; every page when left out. */
  pageIndices?: number[];
}

const MARGIN = 40;

/** Helvetica has no Vietnamese letters; those texts take Noto Sans. */
function fits(font: PDFFont, text: string): boolean {
  try {
    font.encodeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes texts at the top and bottom of pages. "{page}" and "{total}" in a
 * text become the page's number and the number of pages.
 */
export async function addHeaderFooter(
  pdfBytes: Uint8Array | ArrayBuffer,
  options: HeaderFooterOptions
): Promise<Uint8Array> {
  const doc = await loadPdfDocument(pdfBytes);
  const pages = doc.getPages();
  const { texts, fontSize: size } = options;
  const everyText = Object.values(texts).join('');

  let font = await doc.embedFont(StandardFonts.Helvetica);
  if (!fits(font, everyText)) {
    doc.registerFontkit(fontkit);
    font = await doc.embedFont(await getFontForLanguage('vie'), {
      subset: true,
    });
  }

  for (const index of options.pageIndices ?? doc.getPageIndices()) {
    const page = pages[index];
    if (!page) continue;
    drawAsShown(page, (width, height) => {
      const draw = (
        template: string,
        align: 'left' | 'center' | 'right',
        y: number
      ) => {
        const text = template
          .replace(/{page}/g, String(index + 1))
          .replace(/{total}/g, String(pages.length));
        if (!text) return;
        const textWidth = font.widthOfTextAtSize(text, size);
        const x =
          align === 'left'
            ? MARGIN
            : align === 'center'
              ? (width - textWidth) / 2
              : width - MARGIN - textWidth;
        page.drawText(text, {
          x,
          y,
          font,
          size,
          color: rgb(options.color.r, options.color.g, options.color.b),
        });
      };
      const top = height - MARGIN;
      draw(texts.headerLeft, 'left', top);
      draw(texts.headerCenter, 'center', top);
      draw(texts.headerRight, 'right', top);
      draw(texts.footerLeft, 'left', MARGIN);
      draw(texts.footerCenter, 'center', MARGIN);
      draw(texts.footerRight, 'right', MARGIN);
    });
  }
  return new Uint8Array(await doc.save());
}
