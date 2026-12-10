/**
 * Desktop (Electron) bridge.
 *
 * In the desktop app, heavy WASM engines (PyMuPDF, Ghostscript, LibreOffice)
 * are not shipped in the installer. They are downloaded on first use from
 * their official sources (npm registry / upstream GitHub repo), verified by
 * hash, and cached locally so they keep working offline afterwards.
 *
 * On the web build `window.bentoDesktop` is undefined and every function here
 * is a no-op.
 */

import { desktopLang, ds } from './strings.js';

export type DesktopModuleName =
  | 'pymupdf'
  | 'ghostscript'
  | 'libreoffice'
  | 'cpdf'
  | 'ocr'
  | 'ocr-vie'
  | 'ocr-eng';

interface ModuleProgress {
  name: string;
  label: string;
  received: number;
  total: number;
}

interface EnsureResult {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface ModuleStatus {
  name: DesktopModuleName;
  label: Record<string, string>;
  version: string;
  source: string;
  size: number;
  installed: boolean;
  bundled: boolean;
}

export type UpdateCheckResult =
  | {
      ok: true;
      current: string;
      latest: string;
      newer: boolean;
      url: string;
      /** The app can download and run the new installer itself. */
      canInstall?: boolean;
    }
  | { ok: false; current: string; error: 'network' | 'no-release' };

export interface SavedDownload {
  path: string;
  name: string;
  isPdf: boolean;
  canOpen: boolean;
  /** It replaced the file the tool was working on. */
  overwritten?: boolean;
  /** Replacing that file failed (locked); saved next to it instead. */
  overwriteFailed?: boolean;
}

/** Where the next PDF download of a tool goes: over its file, or Save as. */
export type SaveMode = 'overwrite' | 'saveAs';

export interface OpenedFile {
  path: string;
  name: string;
  /** Recent files only: when it was last opened, in ms since the epoch. */
  openedAt?: number;
}

export interface PrinterInfo {
  name: string;
  displayName: string;
  isDefault: boolean;
}

/** What a printer's driver says it can do. */
export interface PrinterCapabilities {
  /** Sizes in points, portrait. */
  papers: Array<{ name: string; width: number; height: number }>;
  duplex: boolean;
  color: boolean;
}

export type PrintPaperSize = 'A3' | 'A4' | 'A5' | 'Letter' | 'Legal';
export type PrintDuplexMode = 'simplex' | 'longEdge' | 'shortEdge';

export interface PrintRequest {
  deviceName: string;
  copies: number;
  paperSize: PrintPaperSize;
  /** A paper of another size, in points, portrait; instead of paperSize. */
  customPaper?: { width: number; height: number };
  landscape: boolean;
  duplexMode: PrintDuplexMode;
  color: boolean;
  printableArea: boolean;
  collate?: boolean;
  /** OS print dialog (per-job Properties / advanced settings). */
  systemDialog?: boolean;
  /** The PDF itself, printed as vectors (OS or Chromium), not the window. */
  pdf?: Uint8Array;
  /** A file the user opened, printed as it is on disk instead of `pdf`. */
  pdfPath?: string;
}

export interface PrintResult {
  success: boolean;
  error?: string;
}

interface DesktopBridge {
  platform: string;
  ensureModules(names: DesktopModuleName[]): Promise<EnsureResult>;
  onModuleProgress(cb: (p: ModuleProgress) => void): () => void;
  /** Stops the engine downloads under way; ensureModules says cancelled. */
  cancelModuleDownloads?(): Promise<void>;
  getModulesStatus(): Promise<ModuleStatus[]>;
  removeModule(name: DesktopModuleName): Promise<boolean>;
  /** Folder picker, then installs the missing engines found in it. */
  installModulesFromFolder?(): Promise<{
    picked: boolean;
    installed: DesktopModuleName[];
    failed: Array<{ name: DesktopModuleName; error: string }>;
  }>;
  onFileOpened(cb: () => void): () => void;
  /** File > Find a tool… in the menu bar. */
  onFindTool?(cb: () => void): () => void;
  takeOpenedFile(): Promise<OpenedFile | null>;
  readOpenedFile(path: string): Promise<Uint8Array>;
  statOpenedFile?(path: string): Promise<{ size: number; mtimeMs: number }>;
  readOpenedRange?(
    path: string,
    begin: number,
    end: number,
    mtimeMs: number
  ): Promise<Uint8Array>;
  listPrinters(): Promise<PrinterInfo[]>;
  /** Opens the printer's own preferences / advanced settings (Windows). */
  openPrinterPreferences?(deviceName: string): Promise<boolean>;
  printerCapabilities?(deviceName: string): Promise<PrinterCapabilities | null>;
  print(request: PrintRequest): Promise<PrintResult>;
  setLanguage(lang: string): void;
  registerPickedFile(file: File): Promise<OpenedFile | null>;
  openInNewWindow(path: string): Promise<boolean>;
  checkForUpdate(): Promise<UpdateCheckResult>;
  /** Downloads, checks and runs the new installer, then the app quits. */
  installUpdate?(): Promise<
    | { ok: true }
    | { ok: false; error: 'manual' | 'download' | 'verify' | 'launch' }
  >;
  onUpdateProgress?(
    cb: (p: { received: number; total: number }) => void
  ): () => void;
  onDownloadSaved(cb: (saved: SavedDownload) => void): () => void;
  setSaveTarget(mode: SaveMode, path: string): Promise<boolean>;
  showSavedInFolder(path: string): Promise<boolean>;
  openSavedFile(path: string): Promise<boolean>;
  noteRecentFile(path: string): Promise<boolean>;
  listRecentFiles(): Promise<OpenedFile[]>;
  clearRecentFiles(): Promise<void>;
}

declare global {
  interface Window {
    bentoDesktop?: DesktopBridge;
  }
}

export function getBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.bentoDesktop;
}

export function isDesktopApp(): boolean {
  return !!getBridge();
}

const OVERLAY_ID = 'bento-desktop-module-progress';

function formatMB(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** The tool's "Processing…" card, when it is on screen. */
function loaderCard(): HTMLElement | null {
  const modal = document.getElementById('loader-modal');
  if (!modal || modal.classList.contains('hidden')) return null;
  return modal.firstElementChild as HTMLElement | null;
}

function showProgress(p: ModuleProgress): void {
  let overlay = document.getElementById(OVERLAY_ID);
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.dataset.noTranslate = '';

    const title = document.createElement('p');
    title.className = 'mb-2 text-sm font-semibold text-white';
    title.dataset.role = 'title';

    const track = document.createElement('div');
    track.className = 'h-2 w-full overflow-hidden rounded-full bg-gray-700';
    const bar = document.createElement('div');
    bar.className =
      'h-full rounded-full bg-gradient-to-r from-indigo-500 to-blue-500 transition-all duration-200';
    bar.style.width = '0%';
    bar.dataset.role = 'bar';
    track.appendChild(bar);

    const detail = document.createElement('p');
    detail.className = 'mt-2 text-xs text-gray-400';
    detail.dataset.role = 'detail';

    const note = document.createElement('p');
    note.className = 'mt-1 text-xs text-gray-400';
    note.textContent = ds('moduleDownloadNote');

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'desktop-module-cancel';
    cancel.textContent = ds('moduleDownloadCancel');
    cancel.addEventListener('click', () => {
      cancel.disabled = true;
      void getBridge()?.cancelModuleDownloads?.();
    });

    overlay.append(title, track, detail, note, cancel);
  }

  // Inside the tool's waiting card when there is one: one box, saying
  // what it waits for. Otherwise a card of its own in the corner.
  const card = loaderCard();
  const host = card ?? document.body;
  if (overlay.parentElement !== host) host.appendChild(overlay);
  overlay.className = card
    ? 'desktop-module-progress w-72'
    : 'desktop-module-progress fixed bottom-4 right-4 z-[9999] w-80 rounded-xl border border-gray-700 bg-gray-800/95 p-4 shadow-2xl backdrop-blur';

  const pct = p.total > 0 ? Math.min(100, (p.received / p.total) * 100) : 0;
  const title = overlay.querySelector<HTMLElement>('[data-role="title"]');
  const bar = overlay.querySelector<HTMLElement>('[data-role="bar"]');
  const detail = overlay.querySelector<HTMLElement>('[data-role="detail"]');
  if (title) title.textContent = ds('moduleDownloading', { label: p.label });
  if (bar) bar.style.width = `${pct.toFixed(1)}%`;
  if (detail) {
    detail.textContent =
      p.total > 0
        ? `${formatMB(p.received)} / ${formatMB(p.total)} MB (${pct.toFixed(0)}%)`
        : `${formatMB(p.received)} MB`;
  }
}

function hideProgress(): void {
  document.getElementById(OVERLAY_ID)?.remove();
}

/**
 * The status bar names the components this tool still lacks, after the
 * user cancelled their download or it failed; otherwise it says nothing.
 */
async function showMissingModules(names: DesktopModuleName[]): Promise<void> {
  const target = document.getElementById('desktop-modules-status');
  const bridge = getBridge();
  if (!target || !bridge) return;
  let missing: string[] = [];
  if (names.length > 0) {
    try {
      const lang = desktopLang();
      missing = (await bridge.getModulesStatus())
        .filter((mod) => names.includes(mod.name) && !mod.installed)
        .map((mod) =>
          (mod.label[lang] || mod.label.en || mod.name).split('(')[0].trim()
        );
    } catch {
      missing = [...names];
    }
  }
  target.textContent =
    missing.length > 0
      ? ds('modulesMissing', { names: missing.join(', ') })
      : '';
  target.classList.toggle('hidden', missing.length === 0);
}

/**
 * Make sure the given engine modules are installed locally (desktop only).
 * Prompts the user and downloads them if needed. Throws if the user cancels
 * or the download/verification fails. Resolves immediately on the web.
 */
export async function ensureDesktopModules(
  names: DesktopModuleName[]
): Promise<void> {
  const bridge = getBridge();
  if (!bridge) return;

  const off = bridge.onModuleProgress(showProgress);
  try {
    const result = await bridge.ensureModules(names);
    void showMissingModules(result.ok ? [] : names);
    if (!result.ok) {
      throw new Error(
        result.cancelled
          ? ds('moduleCancelled')
          : ds('moduleFailed', { error: result.error ?? '?' })
      );
    }
  } finally {
    off();
    hideProgress();
  }
}
