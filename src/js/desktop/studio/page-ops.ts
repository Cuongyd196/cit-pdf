/**
 * What the page grid does to a document: each takes the current bytes and
 * returns new ones, one history step. Pages are zero-based positions.
 *
 * A large document is edited in a worker, and where the change allows it
 * comes back as the old bytes with a short update after them, so undo can
 * share the memory (see EditHistory.push).
 */
import { loadPdfDocument } from '../../utils/load-pdf-document.js';
import { applyPageEdit, type PageEdit } from '../../utils/pdf-page-edit.js';
import { LARGE_FILE_BYTES } from '../../logic/viewer-document.js';
import { noteExtends } from './history.js';

type WorkerAnswer = {
  update?: Uint8Array;
  whole?: Uint8Array;
  error?: string;
};

function inWorker(bytes: Uint8Array, edit: PageEdit): Promise<WorkerAnswer> {
  return new Promise<WorkerAnswer>((resolve, reject) => {
    const worker = new Worker(
      new URL('./page-ops.worker.ts', import.meta.url),
      { type: 'module' }
    );
    const done = () => worker.terminate();
    worker.onmessage = (e: MessageEvent<WorkerAnswer>) => {
      done();
      resolve(e.data);
    };
    worker.onerror = (e) => {
      done();
      reject(new Error(e.message));
    };
    worker.postMessage({ bytes, edit });
  });
}

async function edit(bytes: Uint8Array, change: PageEdit): Promise<Uint8Array> {
  if (bytes.length >= LARGE_FILE_BYTES) {
    const answer = await inWorker(bytes, change).catch(
      (e): WorkerAnswer => ({ error: String(e) })
    );
    if (answer.update) {
      const out = new Uint8Array(bytes.length + answer.update.length);
      out.set(bytes);
      out.set(answer.update, bytes.length);
      noteExtends(out, bytes);
      return out;
    }
    if (answer.whole) return answer.whole;
    console.warn('[Studio] Repairing the document first:', answer.error);
  }
  const doc = await loadPdfDocument(bytes);
  applyPageEdit(doc, change);
  return new Uint8Array(await doc.save());
}

/** Turns the pages by `delta` degrees (a multiple of 90). */
export function rotatePages(
  bytes: Uint8Array,
  pages: number[],
  delta: number
): Promise<Uint8Array> {
  return edit(bytes, { op: 'rotate', pages, delta });
}

export function deletePages(
  bytes: Uint8Array,
  pages: number[]
): Promise<Uint8Array> {
  return edit(bytes, { op: 'delete', pages });
}

/** Puts the pages in `order` (original positions). */
export function reorderPages(
  bytes: Uint8Array,
  order: number[]
): Promise<Uint8Array> {
  return edit(bytes, { op: 'reorder', order });
}

/** A blank page, the size of the page before it, at position `at`. */
export function insertBlankPage(
  bytes: Uint8Array,
  at: number
): Promise<Uint8Array> {
  return edit(bytes, { op: 'blank', at });
}
