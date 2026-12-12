import type { PDFDocumentProxy } from 'pdfjs-dist';

const SCALE = 2;

async function renderPage(
  pdf: PDFDocumentProxy,
  pageNumber: number,
  quality: number
): Promise<Blob> {
  const page = await pdf.getPage(pageNumber);
  const viewport = page.getViewport({ scale: SCALE });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const canvasContext = canvas.getContext('2d');
  if (!canvasContext) throw new Error('Failed to create canvas context');
  await page.render({ canvasContext, viewport, canvas }).promise;
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', quality)
  );
  canvas.width = canvas.height = 0;
  page.cleanup();
  if (!blob) throw new Error(`Could not make an image of page ${pageNumber}`);
  return blob;
}

/** One page gives a JPG, several a ZIP of JPGs. */
export async function pdfToJpgs(
  pdf: PDFDocumentProxy,
  options: {
    /** 0 to 1. */
    quality: number;
    /** 0-based pages; every page when left out. */
    pageIndices?: number[];
    onPage?: (at: number, total: number) => void;
    signal?: AbortSignal;
  }
): Promise<{ blob: Blob; zipped: boolean }> {
  const pages =
    options.pageIndices ?? Array.from({ length: pdf.numPages }, (_, i) => i);
  if (pages.length === 1) {
    options.onPage?.(1, 1);
    return {
      blob: await renderPage(pdf, pages[0] + 1, options.quality),
      zipped: false,
    };
  }
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  for (const [i, index] of pages.entries()) {
    options.signal?.throwIfAborted();
    options.onPage?.(i + 1, pages.length);
    zip.file(
      `page_${index + 1}.jpg`,
      await renderPage(pdf, index + 1, options.quality)
    );
  }
  return { blob: await zip.generateAsync({ type: 'blob' }), zipped: true };
}
