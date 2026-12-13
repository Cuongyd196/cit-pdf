/** One page edit of a large document, off the page's own thread. */
import {
  applyPageEdit,
  loadAsIs,
  pageEditUpdate,
  type PageEdit,
} from '../../utils/pdf-page-edit.js';

const port = self as unknown as {
  onmessage: (e: MessageEvent<{ bytes: Uint8Array; edit: PageEdit }>) => void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

port.onmessage = async ({ data: { bytes, edit } }) => {
  try {
    const update = await pageEditUpdate(bytes, edit);
    if (update) {
      port.postMessage({ update }, [update.buffer as ArrayBuffer]);
      return;
    }
    const doc = await loadAsIs(bytes);
    if (doc.isEncrypted) throw new Error('The document is encrypted');
    applyPageEdit(doc, edit);
    const whole = await doc.save({ objectsPerTick: Infinity });
    port.postMessage({ whole }, [whole.buffer as ArrayBuffer]);
  } catch (e) {
    port.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
};
