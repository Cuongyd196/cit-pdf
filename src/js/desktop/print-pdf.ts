/**
 * Makes the PDF that is sent to the printer: the pages asked for, or the
 * sheets of a layout (print-layout.ts). Text and lines stay vectors, and
 * comments, stamps and form fields are kept or left out as asked.
 */
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
  PDFRawStream,
  PDFContentStream,
  degrees,
  type PDFObject,
  type PDFPage,
} from 'pdf-lib';
import { loadPdfDocument } from '../utils/load-pdf-document.js';
import { dropUnreachable, pinInherited } from '../utils/pdf-page-edit.js';
import type { PageSize, Sheet } from './print-layout.js';

/** The document with everything on it, or only some of what lies on it. */
export type PrintContent = 'all' | 'document' | 'stamps' | 'forms';

export interface PrintJob {
  /** 1-based pages, null for an empty one; or the sheets of a layout. */
  pages?: Array<number | null>;
  sheets?: Array<Sheet | null>;
  content: PrintContent;
}

const name = (text: string) => PDFName.of(text);

const FLAG_HIDDEN = 2;
const FLAG_PRINT = 4;

function keepsAnnotation(subtype: string, content: PrintContent): boolean {
  // Links have nothing to print, and popups are for the screen.
  if (subtype === 'Popup') return false;
  if (content === 'all') return true;
  if (subtype === 'Widget') return true;
  return content === 'stamps' && subtype === 'Stamp';
}

const subtypeOf = (annotation: PDFDict): string =>
  annotation.lookupMaybe(name('Subtype'), PDFName)?.decodeText() ?? '';

function filterContent(doc: PDFDocument, content: PrintContent): void {
  if (content === 'all') return;
  for (const page of doc.getPages()) {
    const annotations = page.node.lookup(name('Annots'));
    if (annotations instanceof PDFArray) {
      const kept: PDFObject[] = [];
      for (let i = 0; i < annotations.size(); i++) {
        const annotation = annotations.lookup(i);
        if (
          annotation instanceof PDFDict &&
          keepsAnnotation(subtypeOf(annotation), content)
        ) {
          kept.push(annotations.get(i));
        }
      }
      page.node.set(name('Annots'), doc.context.obj(kept));
    }
    if (content === 'forms') {
      page.node.set(
        name('Contents'),
        doc.context.register(doc.context.stream(''))
      );
    }
  }
}

type Matrix = [number, number, number, number, number, number];

/** The part of the page that shows: its crop box, within its media box. */
function shownBox(page: PDFPage) {
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const x = Math.max(media.x, crop.x);
  const y = Math.max(media.y, crop.y);
  const width = Math.min(media.x + media.width, crop.x + crop.width) - x;
  const height = Math.min(media.y + media.height, crop.y + crop.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : media;
}

/** The page's own space to its upright size on screen, from (0, 0). */
function uprightMatrix(page: PDFPage, shown: PageSize): Matrix {
  const { x, y, width: w, height: h } = shownBox(page);
  const angle = ((page.getRotation().angle % 360) + 360) % 360;
  const k = shown.width / (angle % 180 === 0 ? w : h);
  switch (angle) {
    case 90:
      return [0, -k, k, 0, -k * y, k * (x + w)];
    case 180:
      return [-k, 0, 0, -k, k * (x + w), k * (y + h)];
    case 270:
      return [0, k, -k, 0, k * (y + h), -k * x];
    default:
      return [k, 0, 0, k, -k * x, -k * y];
  }
}

const numbers = (array: PDFObject | undefined): number[] | null => {
  if (!(array instanceof PDFArray)) return null;
  const out: number[] = [];
  for (let i = 0; i < array.size(); i++) {
    const value = array.lookup(i);
    if (!(value instanceof PDFNumber)) return null;
    out.push(value.asNumber());
  }
  return out;
};

/** The look of an annotation that prints, and where its look goes. */
function appearance(
  annotation: PDFDict
): { form: PDFObject; matrix: Matrix } | null {
  const flags = annotation.lookupMaybe(name('F'), PDFNumber)?.asNumber() ?? 0;
  if (flags & FLAG_HIDDEN || !(flags & FLAG_PRINT)) return null;
  const subtype = subtypeOf(annotation);
  if (subtype === 'Popup' || subtype === 'Link') return null;
  const looks = annotation.lookup(name('AP'));
  if (!(looks instanceof PDFDict)) return null;
  let raw = looks.get(name('N'));
  let form = looks.lookup(name('N'));
  if (form instanceof PDFDict) {
    const state = annotation.lookup(name('AS'));
    if (!(state instanceof PDFName)) return null;
    raw = form.get(state);
    form = form.lookup(state);
  }
  if (!raw || !(form instanceof PDFStream)) return null;
  const rect = numbers(annotation.lookup(name('Rect')));
  const box = numbers(form.dict.lookup(name('BBox')));
  if (rect?.length !== 4 || box?.length !== 4) return null;
  const given = numbers(form.dict.lookup(name('Matrix')));
  const m = given?.length === 6 ? given : [1, 0, 0, 1, 0, 0];
  // PDF 32000, 12.5.5: the transformed box is fitted to the rectangle.
  const xs: number[] = [];
  const ys: number[] = [];
  for (const x of [box[0], box[2]]) {
    for (const y of [box[1], box[3]]) {
      xs.push(m[0] * x + m[2] * y + m[4]);
      ys.push(m[1] * x + m[3] * y + m[5]);
    }
  }
  const [left, right] = [Math.min(...xs), Math.max(...xs)];
  const [bottom, top] = [Math.min(...ys), Math.max(...ys)];
  if (right - left <= 0 || top - bottom <= 0) return null;
  const sx = Math.abs(rect[2] - rect[0]) / (right - left);
  const sy = Math.abs(rect[3] - rect[1]) / (top - bottom);
  return {
    form: raw,
    matrix: [
      sx,
      0,
      0,
      sy,
      Math.min(rect[0], rect[2]) - left * sx,
      Math.min(rect[1], rect[3]) - bottom * sy,
    ],
  };
}

const n = (value: number): string => Number(value.toFixed(5)).toString();
const cm = (matrix: number[]): string => `${matrix.map(n).join(' ')} cm`;

function contentsOf(page: PDFPage): Uint8Array[] {
  const out: Uint8Array[] = [];
  const add = (object: PDFObject | undefined) => {
    if (object instanceof PDFRawStream) {
      out.push(decodePDFRawStream(object).decode());
    } else if (object instanceof PDFContentStream) {
      out.push(object.getUnencodedContents());
    } else if (object instanceof PDFArray) {
      for (let i = 0; i < object.size(); i++) add(object.lookup(i));
    }
    out.push(new Uint8Array([10]));
  };
  add(page.node.lookup(name('Contents')));
  return out;
}

const bytesOf = (text: string) =>
  Uint8Array.from(text, (ch) => ch.charCodeAt(0));

function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The page as a form to draw on sheets, its annotations drawn into it. */
function pageForm(page: PDFPage, shown: PageSize): PDFRef {
  const { context } = page.doc;
  const inherited = page.node.getInheritableAttribute(name('Resources'));
  const own = context.lookup(inherited);
  let resources: PDFObject = inherited ?? context.obj({});
  const parts = [bytesOf('q\n'), ...contentsOf(page), bytesOf('\nQ\n')];

  const annotations = page.node.lookup(name('Annots'));
  const looks: Array<{ form: PDFObject; matrix: Matrix }> = [];
  if (annotations instanceof PDFArray) {
    for (let i = 0; i < annotations.size(); i++) {
      const annotation = annotations.lookup(i);
      const look =
        annotation instanceof PDFDict ? appearance(annotation) : null;
      if (look) looks.push(look);
    }
  }
  if (looks.length > 0) {
    const mine = own instanceof PDFDict ? own.clone(context) : context.obj({});
    const old = mine.lookup(name('XObject'));
    const xobjects =
      old instanceof PDFDict ? old.clone(context) : context.obj({});
    mine.set(name('XObject'), xobjects);
    looks.forEach(({ form, matrix }, i) => {
      const key = `CitPrint${i}`;
      xobjects.set(
        name(key),
        form instanceof PDFRef ? form : context.register(form)
      );
      parts.push(bytesOf(`q ${cm(matrix)} /${key} Do Q\n`));
    });
    resources = mine;
  }

  const { x, y, width, height } = shownBox(page);
  const form = context.flateStream(joined(parts), {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [x, y, x + width, y + height],
    Matrix: uprightMatrix(page, shown),
  });
  form.dict.set(name('Resources'), resources);
  // How the page blends with its paper.
  const group = page.node.get(name('Group'));
  if (group) form.dict.set(name('Group'), group);
  return context.register(form);
}

/** An empty sheet, whatever the page tree says about its pages. */
function addSheet(doc: PDFDocument, { width, height }: PageSize): PDFPage {
  const page = doc.addPage([width, height]);
  page.setCropBox(0, 0, width, height);
  page.setRotation(degrees(0));
  return page;
}

function drawSheet(
  doc: PDFDocument,
  sheet: Sheet,
  formOf: (page: number) => PDFRef,
  sizeOf: (page: number) => PageSize
): void {
  const { context } = doc;
  const page = addSheet(doc, sheet);
  const xobjects = context.obj({});
  let ops = '';
  sheet.placements.forEach((at, i) => {
    const size = sizeOf(at.page);
    xobjects.set(name(`P${i}`), formOf(at.page));
    ops += 'q\n';
    if (at.clip) {
      const { x, y, width, height } = at.clip;
      ops += `${[x, y, width, height].map(n).join(' ')} re W n\n`;
    }
    const scale = at.width / (at.turned ? size.height : size.width);
    ops += cm(
      at.turned
        ? [0, -scale, scale, 0, at.x, at.y + at.height]
        : [scale, 0, 0, scale, at.x, at.y]
    );
    ops += `\n/P${i} Do\nQ\n`;
    if (at.border) {
      const box = [at.x, at.y, at.width, at.height].map(n).join(' ');
      ops += `q 0.5 w 0.4 G ${box} re S Q\n`;
    }
  });
  for (const [x1, y1, x2, y2] of sheet.marks) {
    ops += `q 0.5 w 0 G ${n(x1)} ${n(y1)} m ${n(x2)} ${n(y2)} l S Q\n`;
  }
  page.node.set(
    name('Resources'),
    context.obj({ XObject: xobjects } as unknown as Record<string, never>)
  );
  page.node.set(name('Contents'), context.register(context.flateStream(ops)));
}

/** `sizeOf` gives a page's size as the viewer shows it, rotation included. */
export async function makePrintPdf(
  bytes: Uint8Array,
  job: PrintJob,
  sizeOf: (page: number) => PageSize
): Promise<Uint8Array> {
  const doc = await loadPdfDocument(bytes, { updateMetadata: false });
  if (doc.isEncrypted) throw new Error('The document is encrypted');
  filterContent(doc, job.content);
  const pages = doc.getPages();
  const removeAll = () => {
    for (let i = doc.getPageCount() - 1; i >= 0; i--) doc.removePage(i);
  };

  if (job.sheets) {
    const forms = new Map<number, PDFRef>();
    const formOf = (page: number): PDFRef => {
      let form = forms.get(page);
      if (!form) {
        form = pageForm(pages[page - 1], sizeOf(page));
        forms.set(page, form);
      }
      return form;
    };
    // Read before the pages leave the tree they inherit from.
    for (const sheet of job.sheets) {
      for (const { page } of sheet?.placements ?? []) formOf(page);
    }
    removeAll();
    const blank = job.sheets.find((sheet) => sheet) ?? null;
    for (const sheet of job.sheets) {
      if (sheet) drawSheet(doc, sheet, formOf, sizeOf);
      else if (blank) addSheet(doc, blank);
    }
    doc.catalog.delete(name('AcroForm'));
  } else if (job.pages) {
    const wanted = job.pages;
    const last = wanted.find((page) => page !== null) ?? 1;
    const size = sizeOf(last);
    pages.forEach(pinInherited);
    removeAll();
    const used = new Set<number>();
    for (const page of wanted) {
      if (page === null) addSheet(doc, size);
      else if (!used.has(page)) {
        used.add(page);
        doc.addPage(pages[page - 1]);
      }
    }
    for (let i = 0; i < pages.length; i++) {
      if (!used.has(i + 1)) doc.context.delete(pages[i].ref);
    }
  }

  // Only the pages matter from here on; what else the document holds could
  // keep pages alive that are not printed.
  for (const key of [
    'Outlines',
    'Names',
    'Dests',
    'OpenAction',
    'AA',
    'StructTreeRoot',
    'PageLabels',
  ]) {
    doc.catalog.delete(name(key));
  }
  dropUnreachable(doc);
  return new Uint8Array(
    await doc.save({ updateFieldAppearances: false, objectsPerTick: 500 })
  );
}
