/**
 * A tool page that edits by hand (edit-pdf-text.html, sign-pdf.html) opened
 * inside the desktop viewer, in a frame over the document, instead of as a
 * page of its own. The viewer hands it the document as it is on screen and
 * takes back what was edited as one step of the document's history, so the user never leaves the page
 * they were reading.
 *
 * Messages, all with `type: EMBED_MESSAGE`, between same-origin windows:
 *   editor → viewer  ready                      page loaded, waiting for a file
 *   viewer → editor  open { bytes, name, page } open these bytes on this page (1-based)
 *   editor → viewer  opened | failed            failed also answers a save
 *   viewer → editor  save                       hand back the edited bytes
 *   editor → viewer  saved { bytes, changed }   also sent on Ctrl+S in the editor
 *   viewer → editor  dirty?                     anything changed?
 *   editor → viewer  dirty { changed }
 */

export const EMBED_MESSAGE = 'cit-embedded-editor';

/** Query parameter that puts the editor page in embedded mode. */
export const EMBED_PARAM = 'embed';

export type EmbedMessage =
  | { type: typeof EMBED_MESSAGE; kind: 'ready' }
  | {
      type: typeof EMBED_MESSAGE;
      kind: 'open';
      bytes: ArrayBuffer;
      name: string;
      page: number;
    }
  | { type: typeof EMBED_MESSAGE; kind: 'opened' }
  | { type: typeof EMBED_MESSAGE; kind: 'failed' }
  | { type: typeof EMBED_MESSAGE; kind: 'save' }
  | {
      type: typeof EMBED_MESSAGE;
      kind: 'saved';
      bytes: ArrayBuffer;
      changed: boolean;
    }
  | { type: typeof EMBED_MESSAGE; kind: 'dirty?' }
  | { type: typeof EMBED_MESSAGE; kind: 'dirty'; changed: boolean };

export function isEmbedMessage(data: unknown): data is EmbedMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { type?: unknown }).type === EMBED_MESSAGE
  );
}

/** Whether this page was opened inside the viewer as an editor. */
export function isEmbeddedEditor(): boolean {
  try {
    return (
      window.parent !== window &&
      new URLSearchParams(window.location.search).get(EMBED_PARAM) === '1'
    );
  } catch {
    return false;
  }
}
