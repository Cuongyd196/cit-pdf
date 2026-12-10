// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import {
  applyPageEdit,
  findXref,
  loadAsIs,
  pageEditUpdate,
  type PageEdit,
} from '../js/utils/pdf-page-edit.js';
import { EditHistory, noteExtends } from '../js/desktop/studio/history.js';

async function sample(pages: number, objectStreams: boolean) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    // Widths tell the pages apart.
    doc.addPage([100 + i, 500]).drawText(`secret-${i}`, { font, x: 5, y: 5 });
  }
  return doc.save({ useObjectStreams: objectStreams });
}

async function update(bytes: Uint8Array, edit: PageEdit) {
  const tail = await pageEditUpdate(bytes, edit);
  if (!tail) return null;
  const out = new Uint8Array(bytes.length + tail.length);
  out.set(bytes);
  out.set(tail, bytes.length);
  return out;
}

async function read(bytes: Uint8Array) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const [, , width] = page.view;
    pages.push({ width, rotate: page.rotate });
  }
  return pages;
}

describe.each([
  ['classic xref', false],
  ['xref stream', true],
])('pageEditUpdate (%s)', (_name, streams) => {
  it('turns pages, keeping the file before the update', async () => {
    const bytes = await sample(3, streams);
    const out = (await update(bytes, {
      op: 'rotate',
      pages: [1],
      delta: 90,
    }))!;
    expect(findXref(bytes)?.stream).toBe(streams);
    expect(out.length - bytes.length).toBeLessThan(2000);
    expect((await read(out)).map((p) => p.rotate)).toEqual([0, 90, 0]);
    expect((await read(bytes)).map((p) => p.rotate)).toEqual([0, 0, 0]);
  });

  it('updates an update, moves pages and adds a blank one', async () => {
    let out = (await update(await sample(3, streams), {
      op: 'rotate',
      pages: [0],
      delta: -90,
    }))!;
    out = (await update(out, { op: 'reorder', order: [2, 0, 1] }))!;
    out = (await update(out, { op: 'blank', at: 1 }))!;
    const pages = await read(out);
    expect(pages.map((p) => p.width)).toEqual([103, 103, 101, 102]);
    expect(pages.map((p) => p.rotate)).toEqual([0, 0, 270, 0]);
    // And a writer that reads objects one after the other agrees.
    const again = await PDFDocument.load(out);
    expect(again.getPages().map((p) => p.getWidth())).toEqual([
      103, 103, 101, 102,
    ]);
  });

  it('never leaves deleted pages behind', async () => {
    const bytes = await sample(3, streams);
    expect(
      await pageEditUpdate(bytes, { op: 'delete', pages: [1] })
    ).toBeNull();
    const doc = await loadAsIs(bytes);
    const gone = doc.getPage(1).ref;
    const contents = doc.getPage(1).node.get(PDFName.of('Contents'));
    // Something else still points at the page.
    doc.catalog.set(PDFName.of('OpenAction'), doc.context.obj([gone, 'Fit']));
    const before = doc.context.enumerateIndirectObjects().length;
    applyPageEdit(doc, { op: 'delete', pages: [1] });
    const left = doc.context.enumerateIndirectObjects();
    expect(left.length).toBeLessThan(before - 1);
    expect(left.some(([ref]) => ref === contents)).toBe(false);
    expect((await read(await doc.save())).map((p) => p.width)).toEqual([
      101, 103,
    ]);
  });
});

it('leaves damaged files to the other way', async () => {
  const bytes = await sample(1, false);
  expect(findXref(bytes.slice(0, -10))).toBeNull();
  const junk = new Uint8Array(bytes.length + 3);
  junk.set(bytes, 3);
  expect(findXref(junk)).toBeNull();
});

describe('EditHistory sharing memory', () => {
  const extend = (base: Uint8Array, more: number) => {
    const out = new Uint8Array(base.length + 1);
    out.set(base);
    out[base.length] = more;
    noteExtends(out, base);
    return out;
  };

  it('keeps earlier states as views of the newest bytes', () => {
    const original = new Uint8Array([0]);
    const history = new EditHistory(original);
    const one = extend(history.current, 1);
    history.push('one', one);
    history.markSaved(one);
    history.push('two', extend(history.current, 2));
    expect(history.dirty).toBe(true);
    const { buffer } = history.current;
    expect([...history.undo()!]).toEqual([0, 1]);
    expect(history.current.buffer).toBe(buffer);
    expect(history.dirty).toBe(false);
    // A save that ends late names the bytes by what they were.
    history.redo();
    history.markSaved(one);
    history.undo();
    expect(history.dirty).toBe(false);
    expect([...history.undo()!]).toEqual([0]);
    expect(history.revert('back')).toBeNull();
    history.redo();
    expect([...history.revert('back')!]).toEqual([0]);
  });

  it('drops old steps past the memory limit, but not the last undo', () => {
    const history = new EditHistory(new Uint8Array(10), 20, 25);
    for (let i = 1; i <= 4; i++) history.push(`s${i}`, new Uint8Array(10));
    expect(history.steps.length).toBe(1);
    expect(history.canUndo).toBe(true);
  });
});
