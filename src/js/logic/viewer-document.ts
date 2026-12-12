/**
 * Contract between the viewer page and Studio (desktop), which applies tools
 * to the document on screen. The viewer provides access to its tabs; Studio
 * may guard closing a tab that has unsaved changes. Tabs are named by the
 * File they were opened from, which never changes for a tab.
 */

export interface ViewerDocuments {
  /** The file of the tab on screen, or null when no tab is open. */
  active(): File | null;
  /** Shows these bytes in the file's tab, keeping the page and zoom. */
  show(file: File, bytes: Uint8Array): Promise<void>;
  /** Marks the file's tab as having unsaved changes, or not. */
  setDirty(file: File, dirty: boolean): void;
  /** Pages in the file's tab as shown, or null before it has loaded. */
  pageCount(file: File): number | null;
  /** Prints the tab on screen, as the viewer's own print button does. */
  print(): void;
  /** The page (1-based) the tab on screen shows; 1 before it has loaded. */
  currentPage(): number;
  /** Shows this page (1-based) of the tab on screen. */
  goToPage(page: number): void;
  /**
   * Shows or hides PDF.js's own toolbar in every tab. The ribbon hides it
   * while one of its tabs has a toolbar of its own, so that one row of
   * tools sits over the document, not two.
   */
  showToolbar(shown: boolean): void;
}

/** A tab finished laying out its pages (opened, or shown new bytes). */
export const VIEWER_PAGES_EVENT = 'cit:viewer-pages';

/** Answers whether a tab may close; may ask the user first. */
export type CloseGuard = (file: File) => Promise<boolean>;

/**
 * A key pressed inside a viewer frame, passed on to the page. Cancel the
 * event to keep the viewer from acting on the key too.
 */
export const VIEWER_KEYDOWN_EVENT = 'cit:viewer-keydown';

/** Files from this size on are read in parts instead of loaded whole. */
export const LARGE_FILE_BYTES = 32 * 1024 * 1024;

/** One version of a large file, read in parts. */
export interface FileReading {
  size: number;
  /** Bytes begin..end (end excluded). Fails when the file has changed. */
  read(begin: number, end: number): Promise<Uint8Array>;
}

/**
 * Where a tab's bytes come from when its File holds none: the desktop app
 * opens a large file by path and leaves the File empty.
 */
export interface FileSource {
  path: string;
  size: number;
  open(): Promise<FileReading>;
  readAll(): Promise<Uint8Array>;
}

const sources = new WeakMap<File, FileSource>();

export function setFileSource(file: File, source: FileSource): void {
  sources.set(file, source);
}

export function fileSource(file: File): FileSource | undefined {
  return sources.get(file);
}

export function fileSize(file: File): number {
  return sources.get(file)?.size ?? file.size;
}

export async function fileBytes(file: File): Promise<Uint8Array> {
  const source = sources.get(file);
  return source ? source.readAll() : new Uint8Array(await file.arrayBuffer());
}

/** How to read a file in parts, or null for one small enough to load whole. */
export function readInParts(file: File): (() => Promise<FileReading>) | null {
  const source = sources.get(file);
  if (source) return () => source.open();
  if (file.size < LARGE_FILE_BYTES) return null;
  return async () => ({
    size: file.size,
    read: async (begin, end) =>
      new Uint8Array(await file.slice(begin, end).arrayBuffer()),
  });
}

let documents: ViewerDocuments | null = null;
const waiting: Array<(docs: ViewerDocuments) => void> = [];
let closeGuard: CloseGuard | null = null;

export function provideViewerDocuments(docs: ViewerDocuments): void {
  documents = docs;
  for (const resolve of waiting.splice(0)) resolve(docs);
}

export function whenViewerDocuments(): Promise<ViewerDocuments> {
  return documents
    ? Promise.resolve(documents)
    : new Promise((resolve) => waiting.push(resolve));
}

export function setCloseGuard(guard: CloseGuard): void {
  closeGuard = guard;
}

export function mayClose(file: File): Promise<boolean> {
  return closeGuard ? closeGuard(file) : Promise.resolve(true);
}
