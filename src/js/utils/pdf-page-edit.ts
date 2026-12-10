/**
 * Changes to a document's pages, and what they need: writing only what
 * changed (an incremental update) and dropping what nothing refers to any
 * more. Runs on the page and in a worker, so it must not touch the DOM.
 */
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRef,
  PDFStream,
  ParseSpeeds,
  degrees,
  type PDFObject,
  type PDFPage,
} from 'pdf-lib';

/** Pages are zero-based positions. */
export type PageEdit =
  | { op: 'rotate'; pages: number[]; delta: number }
  | { op: 'delete'; pages: number[] }
  | { op: 'reorder'; order: number[] }
  | { op: 'blank'; at: number };

/** Loads a document as it is, without the repair of loadPdfDocument. */
export function loadAsIs(bytes: Uint8Array): Promise<PDFDocument> {
  return PDFDocument.load(bytes, {
    ignoreEncryption: true,
    throwOnInvalidObject: true,
    updateMetadata: false,
    parseSpeed: ParseSpeeds.Fastest,
  });
}

export function applyPageEdit(doc: PDFDocument, edit: PageEdit): void {
  switch (edit.op) {
    case 'rotate':
      for (const index of edit.pages) {
        const page = doc.getPage(index);
        const angle =
          (((page.getRotation().angle + edit.delta) % 360) + 360) % 360;
        page.setRotation(degrees(angle));
      }
      return;
    case 'delete': {
      if (edit.pages.length >= doc.getPageCount()) {
        throw new Error('A document keeps at least one page');
      }
      const refs = edit.pages.map((index) => doc.getPage(index).ref);
      for (const index of [...edit.pages].sort((a, b) => b - a)) {
        doc.removePage(index);
      }
      // Links and bookmarks may still point at them; what they showed must
      // not stay in the file.
      for (const ref of refs) doc.context.delete(ref);
      dropUnreachable(doc);
      return;
    }
    case 'reorder': {
      // The same page objects are moved, so links, form fields and
      // annotations stay with them.
      const pages = edit.order.map((index) => doc.getPage(index));
      pages.forEach(pinInherited);
      for (let i = doc.getPageCount() - 1; i >= 0; i--) doc.removePage(i);
      for (const page of pages) doc.addPage(page);
      return;
    }
    case 'blank': {
      const { at } = edit;
      const count = doc.getPageCount();
      const model =
        count > 0
          ? doc.getPage(Math.min(Math.max(at - 1, 0), count - 1))
          : null;
      const { width, height } = model?.getSize() ?? {
        width: 595.28,
        height: 841.89,
      };
      const turned = model ? model.getRotation().angle % 180 !== 0 : false;
      // A turned page shows its sides swapped; the new page looks the same.
      doc.insertPage(
        Math.min(at, count),
        turned ? [height, width] : [width, height]
      );
    }
  }
}

/** Gives a page what it takes from the tree above it, before it is moved. */
export function pinInherited({ node }: PDFPage): void {
  for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
    const name = PDFName.of(key);
    if (node.get(name)) continue;
    const value = node.getInheritableAttribute(name);
    if (value) node.set(name, value);
  }
}

/** Removes the objects the document no longer refers to. */
export function dropUnreachable(doc: PDFDocument): void {
  const { context } = doc;
  const seen = new Set<string>();
  const queue: PDFObject[] = [];
  const { Root, Info, Encrypt, ID } = context.trailerInfo;
  for (const start of [Root, Info, Encrypt, ID]) if (start) queue.push(start);
  while (queue.length > 0) {
    const object = queue.pop()!;
    if (object instanceof PDFRef) {
      if (seen.has(object.tag)) continue;
      seen.add(object.tag);
      const target = context.lookup(object);
      if (target) queue.push(target);
    } else if (object instanceof PDFDict) {
      for (const [, value] of object.entries()) queue.push(value);
    } else if (object instanceof PDFArray) {
      for (let i = 0; i < object.size(); i++) queue.push(object.get(i));
    } else if (object instanceof PDFStream) {
      queue.push(object.dict);
    }
  }
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (!seen.has(ref.tag)) context.delete(ref);
  }
}

/** The catalog and the page tree, as text, to tell what an edit changed. */
function pageTreeText(doc: PDFDocument): Map<string, string> | null {
  const { context } = doc;
  const out = new Map<string, string>();
  const root = context.trailerInfo.Root;
  if (!(root instanceof PDFRef)) return null;
  out.set(root.tag, doc.catalog.toString());
  const queue = [doc.catalog.get(PDFName.of('Pages'))];
  while (queue.length > 0) {
    const ref = queue.pop();
    if (!(ref instanceof PDFRef)) return null;
    if (out.has(ref.tag)) return null;
    const node = context.lookup(ref);
    if (!(node instanceof PDFDict)) return null;
    out.set(ref.tag, node.toString());
    const kids = node.lookup(PDFName.of('Kids'));
    if (kids instanceof PDFArray) {
      for (let i = 0; i < kids.size(); i++) queue.push(kids.get(i));
    }
  }
  return out;
}

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
};

function indexOfTrailer(bytes: Uint8Array, from: number): number {
  for (let at = from; (at = bytes.indexOf(0x74, at)) >= 0; at++) {
    if (latin1(bytes.subarray(at, at + 7)) === 'trailer') return at;
  }
  return -1;
}

/** Where the newest cross-reference section starts and of what kind it is. */
export function findXref(
  bytes: Uint8Array
): { offset: number; stream: boolean; size: number } | null {
  // Offsets count from the header: anything before it would shift them.
  if (latin1(bytes.subarray(0, 5)) !== '%PDF-') return null;
  const end = latin1(bytes.subarray(Math.max(0, bytes.length - 2048)));
  const found = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(end);
  if (!found) return null;
  const offset = Number(found[1]);
  if (!(offset > 0 && offset < bytes.length)) return null;
  const at = latin1(bytes.subarray(offset, offset + 64));
  const stream = /^\d+\s+\d+\s+obj/.test(at);
  if (!stream && !at.startsWith('xref')) return null;
  // The numbers in use, those of object streams included: pdf-lib does not
  // keep these, and a new object must not take one.
  const from = stream ? offset : indexOfTrailer(bytes, offset);
  if (from < 0) return null;
  const dict = latin1(bytes.subarray(from, from + 4096)).split(
    />>\s*(?:stream|startxref)/
  )[0];
  const size = Number(/\/Size\s+(\d+)/.exec(dict)?.[1]);
  return size > 0 ? { offset, stream, size } : null;
}

/**
 * The bytes to append to `bytes` for the edit, or null when the file does
 * not lend itself to it (damaged, encrypted, or an edit that takes content
 * out of the file, which an appended update would leave behind).
 */
export async function pageEditUpdate(
  bytes: Uint8Array,
  edit: PageEdit
): Promise<Uint8Array | null> {
  if (edit.op === 'delete') return null;
  const xref = findXref(bytes);
  if (!xref) return null;
  const doc = await loadAsIs(bytes);
  if (doc.isEncrypted) return null;
  const before = pageTreeText(doc);
  if (!before) return null;
  const { context } = doc;
  context.largestObjectNumber = Math.max(
    context.largestObjectNumber,
    xref.size - 1
  );
  const largest = context.largestObjectNumber;
  applyPageEdit(doc, edit);
  const changed = context
    .enumerateIndirectObjects()
    .filter(([ref, object]) => {
      if (ref.objectNumber > largest) return true;
      const was = before.get(ref.tag);
      return was !== undefined && was !== object.toString();
    })
    .sort(([a], [b]) => a.objectNumber - b.objectNumber);
  // Page objects taken out of the tree for good would stay behind.
  for (const tag of before.keys()) {
    const [number, generation] = tag.split(' ').map(Number);
    if (!context.lookup(PDFRef.of(number, generation))) return null;
  }

  const parts: Uint8Array[] = [];
  let at = bytes.length;
  const put = (part: Uint8Array) => {
    parts.push(part);
    at += part.length;
  };
  const putText = (text: string) =>
    put(Uint8Array.from(text, (ch) => ch.charCodeAt(0)));
  putText('\n');
  const entries: Array<{ ref: PDFRef; offset: number }> = [];
  for (const [ref, object] of changed) {
    entries.push({ ref, offset: at });
    putText(`${ref.objectNumber} ${ref.generationNumber} obj\n`);
    const body = new Uint8Array(object.sizeInBytes());
    object.copyBytesInto(body, 0);
    put(body);
    putText('\nendobj\n');
  }

  const { Root, Info, ID } = context.trailerInfo;
  const common =
    `/Root ${Root}` +
    (Info ? ` /Info ${Info}` : '') +
    (ID ? ` /ID ${ID}` : '') +
    ` /Prev ${xref.offset}`;
  const start = at;
  if (xref.stream) {
    const number = context.largestObjectNumber + 1;
    entries.push({ ref: PDFRef.of(number), offset: start });
    const rows = new Uint8Array(entries.length * 9);
    entries.forEach(({ ref, offset }, i) => {
      const row = i * 9;
      rows[row] = 1;
      for (let b = 0, left = offset; b < 6; b++) {
        rows[row + 6 - b] = left % 256;
        left = Math.floor(left / 256);
      }
      rows[row + 7] = ref.generationNumber >> 8;
      rows[row + 8] = ref.generationNumber & 255;
    });
    const index = entries.map(({ ref }) => `${ref.objectNumber} 1`).join(' ');
    putText(
      `${number} 0 obj\n<< /Type /XRef /W [ 1 6 2 ] /Index [ ${index} ] ` +
        `/Size ${number + 1} ${common} /Length ${rows.length} >>\nstream\n`
    );
    put(rows);
    putText('\nendstream\nendobj\n');
  } else {
    putText('xref\n');
    for (const { ref, offset } of entries) {
      putText(
        `${ref.objectNumber} 1\n${String(offset).padStart(10, '0')} ` +
          `${String(ref.generationNumber).padStart(5, '0')} n \n`
      );
    }
    putText(
      `trailer\n<< /Size ${context.largestObjectNumber + 1} ${common} >>\n`
    );
  }
  putText(`startxref\n${start}\n%%EOF\n`);

  const out = new Uint8Array(at - bytes.length);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}
