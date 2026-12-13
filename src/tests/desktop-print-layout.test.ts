// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  PDFDocument,
  PDFName,
  StandardFonts,
  degrees,
  type PDFPage,
} from 'pdf-lib';
import {
  arrangePages,
  planSheets,
  sidesOf,
  type LayoutOptions,
  type PageSize,
} from '../js/desktop/print-layout.js';
import { makePrintPdf } from '../js/desktop/print-pdf.js';

vi.mock('../js/utils/load-pdf-document.js', () => ({
  loadPdfDocument: (bytes: Uint8Array) =>
    PDFDocument.load(bytes, { updateMetadata: false }),
}));

const A4: [number, number] = [595, 842];
const a4 = (): PageSize => ({ width: 595, height: 842 });
const options = (more: Partial<LayoutOptions> = {}): LayoutOptions => ({
  handling: 'size',
  paper: A4,
  orientation: 'auto',
  sizing: 'fit',
  percent: 100,
  perSheet: 2,
  order: 'rows',
  border: false,
  binding: 'left',
  overlap: 28,
  cutMarks: true,
  ...more,
});
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const onSheets = (sheets: ReturnType<typeof planSheets>) =>
  sheets.map((s) => s.placements.map((p) => p.page));

describe('planSheets', () => {
  it('sizes one page a sheet', () => {
    const size = () => ({ width: 300, height: 400 });
    const [fit] = planSheets([1], size, options());
    expect(fit.placements[0].width).toBeCloseTo(595);
    const [shrink] = planSheets([1], size, options({ sizing: 'shrink' }));
    expect(shrink.placements[0]).toMatchObject({ width: 300, x: 147.5 });
    const [half] = planSheets(
      [1],
      size,
      options({ sizing: 'custom', percent: 50 })
    );
    expect(half.placements[0].width).toBe(150);
  });

  it('turns a page that lies the other way', () => {
    const sizes = [a4(), { width: 842, height: 595 }];
    const sheets = planSheets([1, 2], (p) => sizes[p - 1], options());
    expect(sheets[1].placements[0]).toMatchObject({
      turned: true,
      width: 595,
      height: 842,
    });
  });

  it('puts two pages side by side on a landscape sheet', () => {
    const sheets = planSheets(range(3), a4, options({ handling: 'multiple' }));
    expect(onSheets(sheets)).toEqual([[1, 2], [3]]);
    expect(sheets[0].width).toBe(842);
    const [left, right] = sheets[0].placements;
    expect(left.turned).toBe(false);
    expect(left.x + left.width).toBeLessThanOrEqual(right.x);
  });

  it.each([4, 6, 9, 16])('keeps %i pages apart and on the paper', (n) => {
    for (const order of ['rows', 'columns'] as const) {
      const [sheet] = planSheets(
        range(n),
        a4,
        options({ handling: 'multiple', perSheet: n, order })
      );
      expect(sheet.placements.length).toBe(n);
      for (const a of sheet.placements) {
        expect(a.x).toBeGreaterThanOrEqual(0);
        expect(a.y).toBeGreaterThanOrEqual(0);
        expect(a.x + a.width).toBeLessThanOrEqual(sheet.width);
        expect(a.y + a.height).toBeLessThanOrEqual(sheet.height);
        for (const b of sheet.placements) {
          if (a === b) continue;
          const apart =
            a.x + a.width <= b.x ||
            b.x + b.width <= a.x ||
            a.y + a.height <= b.y ||
            b.y + b.height <= a.y;
          expect(apart).toBe(true);
        }
      }
      const second = sheet.placements[1];
      const first = sheet.placements[0];
      if (order === 'rows') expect(second.x).toBeGreaterThan(first.x);
      else expect(second.y).toBeLessThan(first.y);
    }
  });

  it('folds into a booklet', () => {
    const book = (n: number, binding: 'left' | 'right' = 'left') =>
      onSheets(
        planSheets(range(n), a4, options({ handling: 'booklet', binding }))
      );
    expect(book(8)).toEqual([
      [8, 1],
      [2, 7],
      [6, 3],
      [4, 5],
    ]);
    expect(book(4, 'right')).toEqual([
      [1, 4],
      [3, 2],
    ]);
    // Page 1 stays on the right half when the last pages are empty.
    const [cover] = planSheets(range(5), a4, options({ handling: 'booklet' }));
    expect(cover.placements.map((p) => p.page)).toEqual([1]);
    expect(cover.placements[0].x).toBeGreaterThan(cover.width / 2);
  });

  it('covers the whole page with poster tiles', () => {
    const sheets = planSheets(
      [1],
      a4,
      options({ handling: 'poster', percent: 200 })
    );
    const { width, height } = sheets[0].placements[0];
    expect(width).toBe(1190);
    const seen = sheets.map((s) => {
      const p = s.placements[0];
      const c = p.clip!;
      return { left: c.x - p.x, right: c.x - p.x + c.width, bottom: c.y - p.y };
    });
    expect(Math.min(...seen.map((s) => s.left))).toBeCloseTo(0);
    expect(Math.max(...seen.map((s) => s.right))).toBeGreaterThanOrEqual(width);
    expect(Math.min(...seen.map((s) => s.bottom))).toBeLessThanOrEqual(0.01);
    expect(sheets[0].placements[0].clip!.height + 36).toBe(sheets[0].height);
    expect(height).toBe(1684);
    expect(sheets.length).toBeGreaterThanOrEqual(6);
  });
});

it('arranges pages and sides', () => {
  expect(arrangePages(range(5), 'odd', false)).toEqual([1, 3, 5]);
  expect(arrangePages(range(5), 'even', true)).toEqual([4, 2]);
  expect(sidesOf(range(5), 'front')).toEqual([1, 3, 5]);
  expect(sidesOf(range(5), 'back')).toEqual([2, 4, null]);
  expect(sidesOf(range(5), 'back', true)).toEqual([null, 4, 2]);
});

describe('makePrintPdf', () => {
  async function sample(change?: (page: PDFPage, i: number) => void) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 4; i++) {
      const page = doc.addPage([200, 300]);
      page.drawText(`Page${i}`, { x: 20, y: 150, size: 20, font });
      change?.(page, i);
    }
    return doc.save();
  }
  const size = () => ({ width: 200, height: 300 });

  /** Every piece of text with where it starts, page by page. */
  async function read(bytes: Uint8Array) {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
    const out = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const { items } = await page.getTextContent();
      const texts = items.flatMap((item) =>
        'str' in item && item.str
          ? [{ text: item.str, at: item.transform.slice(4).map(Math.round) }]
          : []
      );
      out.push({ view: page.view, rotate: page.rotate, texts });
    }
    return out;
  }
  const words = (pages: Awaited<ReturnType<typeof read>>) =>
    pages.map((p) => p.texts.map((t) => t.text).join(' '));

  it('picks and orders pages, with empty backs', async () => {
    const out = await read(
      await makePrintPdf(
        await sample(),
        { pages: [3, null, 1], content: 'all' },
        size
      )
    );
    expect(words(out)).toEqual(['Page3', '', 'Page1']);
  });

  it('draws several pages on a sheet', async () => {
    const opts = options({ handling: 'multiple', paper: [300, 400] });
    const sheets = planSheets([1, 2, 3, 4], size, opts);
    const out = await read(
      await makePrintPdf(await sample(), { sheets, content: 'all' }, size)
    );
    expect(words(out)).toEqual(['Page1 Page2', 'Page3 Page4']);
    expect(out[0].view).toEqual([0, 0, 400, 300]);
    const p = sheets[0].placements[1];
    const scale = p.width / 200;
    expect(out[0].texts[1].at).toEqual([
      Math.round(p.x + 20 * scale),
      Math.round(p.y + 150 * scale),
    ]);
  });

  // Where (20, 150) of the page shows, from the lower left as displayed.
  it.each([
    [0, [10, 140]],
    [90, [140, 170]],
    [180, [170, 140]],
    [270, [140, 10]],
  ])('follows a crop box and a rotation of %i', async (angle, at) => {
    const bytes = await sample((page) => {
      page.setCropBox(10, 10, 180, 280);
      page.setRotation(degrees(angle));
    });
    const shown =
      angle % 180 === 0
        ? { width: 180, height: 280 }
        : { width: 280, height: 180 };
    const sheets = planSheets(
      [1],
      () => shown,
      options({
        sizing: 'custom',
        paper: [
          Math.min(shown.width, shown.height),
          Math.max(shown.width, shown.height),
        ],
      })
    );
    const [page] = await read(
      await makePrintPdf(bytes, { sheets, content: 'all' }, () => shown)
    );
    expect(page.texts[0].at).toEqual(at);
  });

  it('keeps comments and stamps, or leaves them out', async () => {
    const bytes = await sample((page, i) => {
      if (i !== 1) return;
      const { context } = page.doc;
      const font = page.node.Resources()!.get(PDFName.of('Font'))!;
      const key = page.node
        .Resources()!
        .lookup(PDFName.of('Font'))!
        .toString()
        .match(/\/(\S+)/)![1];
      const annotation = (subtype: string, text: string, flags: number) => {
        const look = context.register(
          context.stream(`BT /${key} 10 Tf 2 2 Td (${text}) Tj ET`, {
            Type: 'XObject',
            Subtype: 'Form',
            BBox: [0, 0, 50, 20],
            Resources: { Font: font } as never,
          })
        );
        return context.register(
          context.obj({
            Type: 'Annot',
            Subtype: subtype,
            Rect: [100, 200, 150, 220],
            F: flags,
            AP: { N: look },
          })
        );
      };
      page.node.set(
        PDFName.of('Annots'),
        context.obj([
          annotation('FreeText', 'Note', 4),
          annotation('Stamp', 'Seal', 4),
          annotation('Widget', 'Field', 4),
          annotation('FreeText', 'Screen', 0),
        ])
      );
    });
    const sheets = planSheets(
      [1],
      size,
      options({ sizing: 'custom', paper: [200, 300] })
    );
    const print = async (content: 'all' | 'document' | 'stamps' | 'forms') =>
      words(
        await read(await makePrintPdf(bytes, { sheets, content }, size))
      )[0];
    expect(await print('all')).toBe('Page1 Note Seal Field');
    expect(await print('stamps')).toBe('Page1 Seal Field');
    expect(await print('document')).toBe('Page1 Field');
    expect(await print('forms')).toBe('Field');
  });

  it('leaves out what is not printed', async () => {
    const bytes = await sample();
    const one = await makePrintPdf(bytes, { pages: [2], content: 'all' }, size);
    const doc = await PDFDocument.load(one);
    const streams = doc.context
      .enumerateIndirectObjects()
      .filter(([, o]) => o.toString().startsWith('<<') && 'contents' in o);
    expect(streams.length).toBe(1);
  });
});
