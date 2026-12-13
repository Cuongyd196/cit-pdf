/**
 * Studio: tools applied in place to the document on screen in the viewer,
 * with undo, saved once at the end (over the original, or as a new file).
 * The drawer on the right holds a tool's options; the ribbon (ribbon.ts)
 * opens tools through the StudioApi and the page grid applies its edits
 * through it. Undo, Redo and Save sit at the end of the ribbon's tab row.
 */
import { downloadFile } from '../../utils/helpers.js';
import {
  VIEWER_KEYDOWN_EVENT,
  VIEWER_PAGES_EVENT,
  fileBytes,
  fileSize as openedFileSize,
  readInParts,
  setCloseGuard,
  type FileReading,
  whenViewerDocuments,
  type ViewerDocuments,
} from '../../logic/viewer-document.js';
import {
  VIEWER_TABS_EVENT,
  type ViewerTabsDetail,
} from '../../logic/view-pdf-events.js';
import { getBridge, type OpenedFile, type SaveMode } from '../bridge.js';
import { confirmOverwrite, overwriteConfirmed } from '../confirm-overwrite.js';
import { ds, type DesktopStringKey } from '../strings.js';
import {
  EMBED_MESSAGE,
  isEmbedMessage,
  type EmbedMessage,
} from '../../logic/embedded-editor.js';
import {
  exportEmbedEditorPdf,
  startEmbedEditor,
} from '../../logic/embed-editor.js';
import { needsPassword } from '../../utils/pdf-encryption-check.js';
import { EditHistory } from './history.js';
import {
  STUDIO_TOOLS,
  StudioInputError,
  type StudioField,
  type StudioTool,
  type StudioValues,
} from './tools.js';

export interface StudioOptions {
  /** Where Undo, Redo and Save go: the end of the ribbon's tab row. */
  row: HTMLElement;
  /** The file on disk behind the tab on screen, if it has one. */
  currentFile: () => OpenedFile | null;
}

/** What the ribbon and the page grid ask of Studio. */
export interface StudioApi {
  /**
   * Opens a tool's options in the drawer (the editor, for Edit), with some
   * fields set beforehand; asked again for the tool on show, closes it.
   */
  openTool(id: string, preset?: StudioValues): void;
  closeDrawer(): void;
  /** The tool in the open drawer, or null. */
  shownTool(): string | null;
  isEditing(): boolean;
  /** The tool whose editor is open over the document, or null. */
  editingTool(): string | null;
  isBusy(): boolean;
  /**
   * The document on screen to read from, edits included, without loading a
   * large file that has none. `version` changes when the content does.
   */
  view(): Promise<{
    file: File;
    version: object;
    size: number;
    open(): Promise<FileReading>;
  } | null>;
  /** The tab on screen and its bytes as Studio has them, edits included. */
  current(): Promise<{ file: File; bytes: Uint8Array } | null>;
  /** One history step: `change` makes the new bytes from the current ones. */
  apply(
    label: string,
    change: (bytes: Uint8Array) => Promise<Uint8Array>
  ): Promise<{ ok: true } | { ok: false; error: unknown }>;
  /** A file made from the document, offered with Save as next to it. */
  saveNewFile(bytes: Uint8Array, name: string, type?: string): Promise<void>;
  /** Called after any change: history, drawer, busy, tab on screen. */
  onChange(listener: () => void): void;
}

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name: string): HTMLElement {
  return make('i', `ph ph-${name}`);
}

/** "2,3 MB", in the app's language. */
function fileSize(bytes: number): string {
  const lang = document.documentElement.lang || 'vi';
  const [value, unit] =
    bytes >= 1024 * 1024
      ? [bytes / (1024 * 1024), 'MB']
      : [Math.max(1, Math.round(bytes / 1024)), 'KB'];
  const shown = new Intl.NumberFormat(lang, {
    maximumFractionDigits: unit === 'MB' ? 1 : 0,
  }).format(value);
  return `${shown} ${unit}`;
}

function iconButton(
  name: string,
  title: string,
  className = 'pdf-view-action pdf-view-action-icon'
): HTMLButtonElement {
  const button = make('button', className);
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label', title);
  button.append(icon(name));
  return button;
}

const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .trim();

/** 2: the name matches, 1: only the description, 0: no match. */
function score(tool: StudioTool, query: string): number {
  const q = fold(query);
  if (fold(ds(tool.name)).includes(q)) return 2;
  return fold(ds(tool.hint)).includes(q) ? 1 : 0;
}

/** Tools for a search, those named after it first. */
function search(query: string): StudioTool[] {
  return STUDIO_TOOLS.map((tool) => ({ tool, score: score(tool, query) }))
    .filter((found) => found.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((found) => found.tool);
}

/** Asked before a tab with unsaved changes closes. */
function confirmDiscard(
  name: string,
  texts: { title: DesktopStringKey; body: DesktopStringKey } = {
    title: 'studioDiscardTitle',
    body: 'studioDiscardBody',
  }
): Promise<boolean> {
  document.getElementById('studio-confirm-discard')?.remove();
  return new Promise((resolve) => {
    const overlay = make(
      'div',
      'fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4'
    );
    overlay.id = 'studio-confirm-discard';
    const dialog = make(
      'div',
      'w-full max-w-md rounded-xl border border-gray-700 bg-gray-800 p-6 shadow-2xl'
    );
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    const title = make('h2', 'text-lg font-bold text-white', ds(texts.title));
    title.id = 'studio-confirm-discard-title';
    dialog.setAttribute('aria-labelledby', title.id);
    const body = make(
      'p',
      'mt-2 text-sm text-gray-300',
      ds(texts.body, { name })
    );
    const actions = make('div', 'mt-6 flex justify-end gap-2');
    const stay = make(
      'button',
      'rounded-lg px-4 py-2 text-sm font-medium text-gray-300 hover:bg-gray-700',
      ds('cancel')
    );
    const discard = make(
      'button',
      'rounded-lg bg-red-700 px-4 py-2 text-sm font-semibold text-white hover:bg-red-800',
      ds('studioDiscard')
    );
    stay.type = discard.type = 'button';
    actions.append(stay, discard);
    dialog.append(title, body, actions);
    overlay.append(dialog);

    const finish = (answer: boolean) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(answer);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      finish(false);
    };
    stay.addEventListener('click', () => finish(false));
    discard.addEventListener('click', () => finish(true));
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) finish(false);
    });
    document.addEventListener('keydown', onKey, true);
    document.body.append(overlay);
    stay.focus();
  });
}

const readingOf = (bytes: Uint8Array): FileReading => ({
  size: bytes.length,
  read: async (begin, end) => bytes.subarray(begin, end),
});

export async function initStudio(
  options: StudioOptions
): Promise<StudioApi | null> {
  const drawer = document.getElementById('studio-drawer');
  const bridge = getBridge();
  if (!drawer || !bridge) return null;
  const docs: ViewerDocuments = await whenViewerDocuments();
  const listeners: Array<() => void> = [];

  const histories = new Map<File, EditHistory>();
  let tool: StudioTool | null = null;
  let busy = false;
  // Stops the work under way, for a tool that can be stopped.
  let stopper: AbortController | null = null;
  let pendingSave: { file: File; bytes: Uint8Array } | null = null;
  let message: { text: string; error: boolean } | null = null;
  // The full editor, open over one document's viewer.
  let editing: {
    file: File;
    tool: StudioTool;
    host: HTMLElement;
    registry: Awaited<ReturnType<typeof startEmbedEditor>>['registry'] | null;
    /** The tool page's frame, for Edit text and Sign. */
    frame: EditorFrame | null;
    drawerWasOpen: boolean;
  } | null = null;

  // ---- Tools are opened by the ribbon: options in the drawer, or, for
  // editing, the editor itself.
  const toolById = (id: string) => STUDIO_TOOLS.find((t) => t.id === id);
  const openTool = (next: StudioTool, preset?: StudioValues) => {
    if (next.opensEditor) {
      void startEditing(next);
      return;
    }
    // Its button again closes the drawer.
    if (!drawer.hidden && tool === next && !preset) {
      setOpen(false);
      return;
    }
    showTool(next, preset);
    setOpen(true);
  };

  // ---- Undo, Redo, Save at the end of the ribbon's tab row
  const cluster = make('div', 'studio-cluster hidden');
  const info = make('span', 'studio-info');
  const folder = iconButton('folder-open', ds('studioFolder'));
  const print = iconButton('printer', ds('studioPrint'));
  folder.classList.add('studio-folder');
  print.classList.add('studio-print');
  const undo = iconButton('arrow-counter-clockwise', ds('studioUndo'));
  const redo = iconButton('arrow-clockwise', ds('studioRedo'));
  const unsaved = make('span', 'studio-unsaved', ds('studioUnsaved'));
  const saveAs = make('button', 'pdf-view-action studio-save-as');
  saveAs.type = 'button';
  saveAs.title = ds('saveAsHint');
  saveAs.append(icon('copy'), make('span', '', ds('workspaceSaveAs')));
  const save = make('button', 'studio-save');
  save.type = 'button';
  save.title = ds('studioSaveHint');
  save.append(icon('floppy-disk'), make('span', '', ds('studioSave')));
  cluster.append(info, undo, redo, unsaved, folder, print, saveAs, save);
  options.row.append(cluster);
  folder.addEventListener('click', () => {
    const onDisk = options.currentFile();
    if (onDisk?.path) void bridge.showSavedInFolder(onDisk.path);
  });
  print.addEventListener('click', () => docs.print());
  document.addEventListener(VIEWER_PAGES_EVENT, () => render());
  undo.addEventListener('click', () => void step('undo'));
  redo.addEventListener('click', () => void step('redo'));
  saveAs.addEventListener('click', () => void saveActive(true));
  save.addEventListener('click', () => void saveActive(false));

  // ---- Drawer
  const head = make('div', 'studio-head');
  const title = make('h2', 'studio-title', ds('studioOpen'));
  const close = iconButton('x', ds('studioClose'), 'studio-icon-button');
  close.addEventListener('click', () => setOpen(false));
  head.append(title, close);
  const body = make('div', 'studio-body');
  const historyBox = make('section', 'studio-history');
  drawer.replaceChildren(head, body, historyBox);

  function setOpen(open: boolean): void {
    drawer!.hidden = !open;
    drawer!.classList.toggle('hidden', !open);
    render();
    if (open && !tool) {
      window.setTimeout(() =>
        body.querySelector<HTMLInputElement>('.studio-search')?.focus()
      );
    }
  }

  function activeHistory(): EditHistory | undefined {
    const file = docs.active();
    return file ? histories.get(file) : undefined;
  }

  function showList(query = ''): void {
    tool = null;
    message = null;
    const input = make('input', 'studio-search');
    input.type = 'search';
    input.placeholder = ds('studioSearch');
    input.value = query;
    const list = make('div', 'studio-tools');
    const fill = () => {
      const found = search(input.value);
      list.replaceChildren(
        ...found.map((t) => {
          const item = make('button', 'studio-tool');
          item.type = 'button';
          item.dataset.tool = t.id;
          const text = make('span', 'min-w-0');
          text.append(
            make('span', 'studio-tool-name', ds(t.name)),
            make('span', 'studio-tool-hint', ds(t.hint))
          );
          item.append(icon(t.icon), text);
          item.addEventListener('click', () => pick(t));
          return item;
        })
      );
      if (found.length === 0) {
        list.append(make('p', 'studio-empty', ds('studioNoResults')));
      }
    };
    input.addEventListener('input', fill);
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const first = search(input.value)[0];
      if (first) pick(first);
    });
    fill();
    body.replaceChildren(input, list);
    render();
  }

  function fieldInput(field: StudioField, preset?: string): HTMLElement {
    let input: HTMLInputElement | HTMLSelectElement;
    if (field.kind === 'select') {
      input = make('select', 'studio-input');
      for (const [value, label] of field.options) {
        const option = make('option', '', ds(label));
        option.value = value;
        input.append(option);
      }
      input.value = preset ?? field.value;
    } else {
      input = make(
        'input',
        field.kind === 'color'
          ? 'studio-color'
          : field.kind === 'file'
            ? 'studio-file'
            : 'studio-input'
      );
      input.type = field.kind;
      if (field.kind === 'password') input.autocomplete = 'new-password';
      if (field.kind === 'file') input.accept = '.pdf,application/pdf';
      if (field.kind === 'number') {
        input.min = String(field.min);
        input.max = String(field.max);
      }
      if (field.kind === 'text' && field.placeholder) {
        input.placeholder = ds(field.placeholder);
      }
      if (field.kind !== 'file') input.value = preset ?? String(field.value);
    }
    input.name = field.id;
    input.id = `studio-field-${field.id}`;
    const label = make('label', 'studio-label', ds(field.label));
    label.htmlFor = input.id;
    const wrap = make('div', 'studio-field');
    wrap.dataset.field = field.id;
    if (field.kind === 'file' && input instanceof HTMLInputElement) {
      // The system's own button speaks the system's language; ours, the app's.
      const file = input;
      file.hidden = true;
      const pick = make('button', 'studio-file-pick');
      pick.type = 'button';
      pick.append(
        icon('folder-open'),
        make('span', '', ds('studioChooseFile'))
      );
      const chosen = make('span', 'studio-file-name', ds('studioNoFile'));
      pick.addEventListener('click', () => file.click());
      file.addEventListener('change', () => {
        chosen.textContent = file.files?.[0]?.name ?? ds('studioNoFile');
        chosen.classList.toggle('chosen', Boolean(file.files?.[0]));
      });
      const row = make('div', 'studio-file-row');
      row.append(pick, chosen);
      wrap.append(label, file, row);
      return wrap;
    }
    if (field.kind === 'number' && field.shownWhen) wrap.hidden = true;
    wrap.append(label, input);
    return wrap;
  }

  /** Shows the fields that depend on another field's value. */
  function followShownWhen(form: HTMLFormElement, fields: StudioField[]): void {
    const update = () => {
      for (const field of fields) {
        if (field.kind !== 'number' || !field.shownWhen) continue;
        const other = form.elements.namedItem(
          field.shownWhen.field
        ) as HTMLSelectElement | null;
        const wrap = form.querySelector<HTMLElement>(
          `[data-field="${field.id}"]`
        );
        if (wrap) wrap.hidden = other?.value !== field.shownWhen.value;
      }
    };
    form.addEventListener('change', update);
    update();
  }

  function showTool(next: StudioTool, preset: StudioValues = {}): void {
    tool = next;
    message = null;
    const back = make('button', 'studio-back');
    back.type = 'button';
    back.append(icon('caret-left'), make('span', '', ds('studioBack')));
    back.addEventListener('click', () => showList());
    const heading = make('div', 'studio-tool-head');
    heading.append(
      icon(next.icon),
      make('h3', 'studio-tool-title', ds(next.name))
    );
    const hint = make('p', 'studio-tool-hint', ds(next.hint));
    const form = make('form', 'studio-form');
    form.noValidate = true;
    form.append(
      ...next.fields.map((field) => fieldInput(field, preset[field.id]))
    );
    followShownWhen(form, next.fields);
    const note = make('p', 'studio-message');
    note.setAttribute('role', 'status');
    const apply = make('button', 'studio-apply');
    apply.type = 'submit';
    apply.textContent = ds('studioApply');
    const stop = make('button', 'studio-stop', ds('studioStop'));
    stop.type = 'button';
    stop.hidden = true;
    stop.addEventListener('click', () => {
      stopper?.abort();
      // It may still be downloading the engine it needs.
      void bridge!.cancelModuleDownloads?.();
      message = { text: ds('studioStopping'), error: false };
      render();
    });
    form.append(note, apply, stop);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const values: StudioValues = {};
      const files: Record<string, File | undefined> = {};
      for (const field of next.fields) {
        const input = form.elements.namedItem(field.id) as
          | HTMLInputElement
          | HTMLSelectElement
          | null;
        values[field.id] = input?.value ?? String(field.value);
        if (field.kind === 'file' && input instanceof HTMLInputElement) {
          files[field.id] = input.files?.[0];
        }
      }
      void applyTool(next, values, files);
    });
    body.replaceChildren(back, heading, hint, form);
    render();
    form.querySelector<HTMLElement>('input, select')?.focus();
  }

  function pick(next: StudioTool): void {
    if (next.opensEditor) void startEditing(next);
    else showTool(next);
  }

  async function historyFor(file: File): Promise<EditHistory> {
    const known = histories.get(file);
    if (known) return known;
    const bytes = await fileBytes(file);
    const made = histories.get(file);
    if (made) return made;
    const history = new EditHistory(bytes);
    histories.set(file, history);
    return history;
  }

  /**
   * Opens an editor over the document on screen, on its current version:
   * the full editor (EmbedPDF) for Edit & mark up, the text editor for Edit
   * text. "Done" makes what was edited one step of the history; the page
   * stays where it was.
   */
  async function startEditing(which: StudioTool): Promise<void> {
    const file = docs.active();
    const container = document.getElementById('pdf-viewer-container');
    if (!file || !container || busy || editing) return;
    const history = await historyFor(file);
    const startPage = docs.currentPage();

    const host = make('div', 'studio-edit');
    const bar = make('div', 'studio-edit-bar');
    const title = make('div', 'studio-edit-title');
    title.append(
      icon(which.icon),
      make('span', 'font-semibold text-white', ds(which.name)),
      make('span', 'studio-edit-hint', ds('studioEditDoneHint'))
    );
    const note = make('span', 'studio-edit-note');
    note.setAttribute('role', 'status');
    const cancel = make('button', 'studio-edit-cancel', ds('cancel'));
    const done = make('button', 'studio-edit-done');
    cancel.type = done.type = 'button';
    done.append(icon('check'), make('span', '', ds('studioEditDone')));
    cancel.addEventListener('click', () => void finishEditing(false));
    done.addEventListener('click', () => void finishEditing(true));
    bar.append(title, note, cancel, done);
    const area = make('div', 'studio-edit-body');
    const loading = make('p', 'studio-edit-loading', ds('studioEditLoading'));
    area.append(loading);
    host.append(bar, area);
    container.append(host);

    editing = {
      file,
      tool: which,
      host,
      registry: null,
      frame: null,
      drawerWasOpen: !drawer!.hidden,
    };
    setOpen(false);
    // Until "Done", leaving or closing the tab asks first.
    docs.setDirty(file, true);
    render();

    if (typeof which.opensEditor === 'object') {
      const session = editing;
      session.frame = openEditorFrame(area, {
        page: which.opensEditor.page,
        bytes: history.current,
        name: file.name,
        startPage,
        onOpened: () => loading.remove(),
        onFailed: () => {
          note.textContent = ds('studioFailed');
        },
        // Ctrl+S inside the editor: as Done.
        onSavedUnasked: (bytes, changed) =>
          void takeEdits(session, bytes, changed),
      });
      render();
      return;
    }

    try {
      const started = await startEmbedEditor(area, {
        fileName: file.name,
        tabBar: 'never',
        maxDocuments: 1,
      });
      if (editing?.host !== host) {
        host.remove();
        return;
      }
      const manager = started.registry
        .getPlugin('document-manager')
        .provides() as unknown as {
        openDocumentBuffer(options: {
          buffer: ArrayBuffer;
          name: string;
          autoActivate: boolean;
        }): void;
      };
      manager.openDocumentBuffer({
        buffer: history.current.slice().buffer,
        name: file.name,
        autoActivate: true,
      });
      editing.registry = started.registry;
    } catch (e) {
      console.error('[Studio] The editor did not start:', e);
      note.textContent = ds('studioFailed');
    }
    render();
  }

  /** Leaves the editor, keeping what was edited as a step, or not. */
  async function finishEditing(keep: boolean): Promise<void> {
    const session = editing;
    if (!session || busy) return;
    const note = session.host.querySelector('.studio-edit-note');

    if (session.frame) {
      const frame = session.frame;
      if (!keep) {
        const changed = await frame.isDirty();
        if (editing !== session) return;
        if (
          changed &&
          !(await confirmDiscard(session.file.name, {
            title: 'studioEditDiscardTitle',
            body: 'studioEditDiscardBody',
          }))
        ) {
          return;
        }
        closeEditing(session);
        return;
      }
      busy = true;
      render();
      if (note) note.textContent = ds('studioApplying');
      try {
        const result = await frame.save();
        busy = false;
        await takeEdits(session, result.bytes, result.changed);
      } catch (e) {
        console.error('[Studio] Could not take the edits from the frame:', e);
        if (note) note.textContent = ds('studioFailed');
        busy = false;
        render();
      }
      return;
    }

    const history = histories.get(session.file);
    if (keep && session.registry && history) {
      busy = true;
      render();
      if (note) note.textContent = ds('studioApplying');
      try {
        const bytes = await exportEmbedEditorPdf(session.registry);
        history.push(ds(session.tool.name), bytes);
        editing = null;
        session.host.remove();
        await show(session.file, bytes);
      } catch (e) {
        console.error('[Studio] Could not take the edits:', e);
        if (note) note.textContent = ds('studioFailed');
        busy = false;
        render();
        return;
      } finally {
        busy = false;
      }
      if (session.drawerWasOpen) setOpen(true);
      render();
    } else {
      closeEditing(session);
    }
  }

  /** Makes the editor's bytes a step of the history, then leaves it. */
  async function takeEdits(
    session: NonNullable<typeof editing>,
    bytes: Uint8Array,
    changed: boolean
  ): Promise<void> {
    if (editing !== session) return;
    const history = histories.get(session.file);
    if (!changed || !history) {
      closeEditing(session);
      return;
    }
    busy = true;
    try {
      history.push(ds(session.tool.name), bytes);
      editing = null;
      session.frame?.dispose();
      session.host.remove();
      await show(session.file, bytes);
    } finally {
      busy = false;
    }
    if (session.drawerWasOpen) setOpen(true);
    render();
  }

  /** Leaves the editor without keeping anything. */
  function closeEditing(session: NonNullable<typeof editing>): void {
    if (editing === session) editing = null;
    session.frame?.dispose();
    session.host.remove();
    docs.setDirty(session.file, histories.get(session.file)?.dirty ?? false);
    if (session.drawerWasOpen) setOpen(true);
    render();
  }

  async function show(file: File, bytes: Uint8Array): Promise<void> {
    await docs.show(file, bytes);
    docs.setDirty(file, histories.get(file)?.dirty ?? false);
  }

  // Whether a version of a document opens only with a password.
  const locked = new WeakMap<Uint8Array, Promise<boolean>>();
  function isLocked(history: EditHistory): Promise<boolean> {
    const bytes = history.current;
    let answer = locked.get(bytes);
    if (!answer) {
      answer = needsPassword(bytes);
      locked.set(bytes, answer);
    }
    return answer;
  }

  async function applyTool(
    which: StudioTool,
    values: StudioValues,
    files: Record<string, File | undefined> = {}
  ): Promise<void> {
    const file = docs.active();
    if (!file || busy) return;
    busy = true;
    message = null;
    const stopping = which.canStop ? new AbortController() : null;
    stopper = stopping;
    render();
    try {
      const history = await historyFor(file);
      if (!which.takesLocked && (await isLocked(history))) {
        throw new StudioInputError(ds('studioLocked'));
      }
      const result = await which.apply(history.current, values, {
        files,
        fileName: file.name,
        signal: stopping?.signal,
        progress: (text) => {
          if (stopping?.signal.aborted) return;
          message = { text, error: false };
          render();
        },
      });
      stopping?.signal.throwIfAborted();
      // Its tab was closed meanwhile: nowhere to show the result.
      if (histories.get(file) !== history) return;
      if (which.makesFile) {
        await saveNewFile(
          result.bytes,
          result.fileName ?? file.name,
          result.type
        );
        const made = ds('studioMadeFile', {
          name: result.fileName ?? file.name,
        });
        message = {
          text: result.note ? `${made}. ${result.note}` : made,
          error: false,
        };
        return;
      }
      history.push(result.label, result.bytes);
      await show(file, result.bytes);
      const applied = ds('studioApplied', { step: result.label });
      message = {
        text: result.note ? `${applied}. ${result.note}` : applied,
        error: false,
      };
    } catch (e) {
      if (stopping?.signal.aborted) {
        message = { text: ds('studioStopped'), error: false };
        return;
      }
      if (!(e instanceof StudioInputError)) console.error('[Studio]', e);
      message = {
        text:
          e instanceof StudioInputError ||
          // The user said no to the download: say that, not that it failed.
          (e instanceof Error && e.message === ds('moduleCancelled'))
            ? e.message
            : ds('studioFailed'),
        error: true,
      };
    } finally {
      stopper = null;
      busy = false;
      render();
    }
  }

  async function step(kind: 'undo' | 'redo' | 'revert'): Promise<void> {
    if (editing) return;
    const file = docs.active();
    const history = file ? histories.get(file) : undefined;
    if (!file || !history || busy) return;
    const bytes =
      kind === 'undo'
        ? history.undo()
        : kind === 'redo'
          ? history.redo()
          : history.revert(ds('studioRevert'));
    if (!bytes) return;
    busy = true;
    message = null;
    render();
    try {
      await show(file, bytes);
    } finally {
      busy = false;
      render();
    }
  }

  /** A file made from the document, offered in its folder under its name. */
  async function saveNewFile(
    bytes: Uint8Array,
    name: string,
    type = 'application/pdf'
  ): Promise<void> {
    const file = docs.active();
    const opened = options.currentFile();
    if (file && opened && opened.name === file.name) {
      await bridge!.setSaveTarget('saveAs', opened.path);
    }
    downloadFile(new Blob([bytes as BlobPart], { type }), name);
  }

  /** Saves the tab on screen; false when it has nothing Studio changed. */
  async function saveActive(asCopy: boolean): Promise<boolean> {
    // Saving from the editor keeps what was edited first.
    if (editing) await finishEditing(true);
    if (editing) return true;
    const file = docs.active();
    if (!file || busy) return false;
    // Save as works before any change too: a copy of the file as opened.
    const history = asCopy ? await historyFor(file) : histories.get(file);
    if (!history) return false;
    if (!asCopy && !history.dirty) return true;
    const opened = options.currentFile();
    const onDisk = opened && opened.name === file.name ? opened : null;
    let mode: SaveMode | null = asCopy ? 'saveAs' : onDisk ? 'overwrite' : null;
    if (mode === 'overwrite' && onDisk && !overwriteConfirmed()) {
      const answer = await confirmOverwrite(onDisk.name);
      if (answer === 'cancel') return true;
      mode = answer;
    }
    if (mode && onDisk) await bridge!.setSaveTarget(mode, onDisk.path);
    const bytes = history.current;
    pendingSave = { file, bytes };
    downloadFile(
      new Blob([bytes as BlobPart], { type: 'application/pdf' }),
      file.name
    );
    return true;
  }

  // A save reported by the main process clears the tab's "unsaved" mark.
  bridge.onDownloadSaved(() => {
    if (!pendingSave) return;
    const { file, bytes } = pendingSave;
    pendingSave = null;
    const history = histories.get(file);
    if (!history) return;
    history.markSaved(bytes);
    docs.setDirty(file, history.dirty);
    render();
  });

  function renderHistory(history: EditHistory | undefined): void {
    const heading = make('h3', 'studio-history-title', ds('studioHistory'));
    if (!history || (history.steps.length === 0 && !history.canRedo)) {
      historyBox.replaceChildren(
        heading,
        make('p', 'studio-empty', ds('studioHistoryEmpty'))
      );
      return;
    }
    const list = make('ol', 'studio-steps');
    const item = (text: string, state: 'done' | 'current' | 'undone') =>
      list.append(make('li', `studio-step ${state}`, text));
    const steps = history.steps;
    item(ds('studioOriginal'), steps.length === 0 ? 'current' : 'done');
    steps.forEach((label, i) =>
      item(label, i === steps.length - 1 ? 'current' : 'done')
    );
    history.undone.forEach((label) => item(label, 'undone'));
    const revert = make('button', 'studio-revert');
    revert.type = 'button';
    revert.append(
      icon('clock-counter-clockwise'),
      make('span', '', ds('studioRevert'))
    );
    revert.disabled = busy || history.current === history.original;
    revert.addEventListener('click', () => void step('revert'));
    historyBox.replaceChildren(heading, list, revert);
    list.lastElementChild?.scrollIntoView({ block: 'nearest' });
  }

  function render(): void {
    const file = docs.active();
    const history = activeHistory();
    // Always there for a document, so the row does not jump on a first change.
    cluster.classList.toggle('hidden', !file);
    const pages = file ? docs.pageCount(file) : null;
    const size = history?.current.length ?? (file ? openedFileSize(file) : 0);
    // The size is the first thing to go on a narrow window.
    info.replaceChildren(
      ...(pages === null
        ? []
        : [
            make('span', '', ds('studioInfoPages', { pages: String(pages) })),
            make('span', 'studio-info-size', ` · ${fileSize(size)}`),
          ])
    );
    folder.disabled = busy || !options.currentFile()?.path;
    print.disabled = busy || Boolean(editing) || pages === null;
    // While the editor is open, its own undo applies.
    undo.disabled = busy || Boolean(editing) || !history?.canUndo;
    redo.disabled = busy || Boolean(editing) || !history?.canRedo;
    const dirty = Boolean(history?.dirty) || Boolean(editing);
    unsaved.hidden = !dirty;
    save.disabled = busy || !dirty;
    saveAs.disabled = busy;
    const onDisk = options.currentFile();
    save.title =
      onDisk && file && onDisk.name === file.name
        ? ds('saveOverwriteHint', { name: onDisk.name })
        : ds('studioSaveHint');

    const apply = body.querySelector<HTMLButtonElement>('.studio-apply');
    if (apply) {
      apply.disabled = busy || !file;
      apply.textContent = ds(busy ? 'studioApplying' : 'studioApply');
    }
    const stop = body.querySelector<HTMLButtonElement>('.studio-stop');
    if (stop) {
      stop.hidden = !stopper;
      stop.disabled = Boolean(stopper?.signal.aborted);
    }
    const note = body.querySelector<HTMLElement>('.studio-message');
    if (note) {
      const text = message?.text ?? '';
      const changed = note.textContent !== text;
      note.textContent = text;
      note.classList.toggle('error', Boolean(message?.error));
      // A long result note can sit below the fold of the fields.
      if (changed && text) note.scrollIntoView({ block: 'nearest' });
    }
    drawer!.classList.toggle('busy', busy);
    renderHistory(history);
    // The ribbon shows which tool the drawer holds.
    for (const listener of listeners) listener();
  }

  // Tabs come and go: drop what closed tabs kept, follow the one on screen.
  document.addEventListener(VIEWER_TABS_EVENT, (event) => {
    const { files } = (event as CustomEvent<ViewerTabsDetail>).detail;
    for (const file of [...histories.keys()]) {
      if (!files.includes(file)) histories.delete(file);
    }
    if (pendingSave && !files.includes(pendingSave.file)) pendingSave = null;
    if (editing && !files.includes(editing.file)) {
      // Its tab was closed (the user chose to discard).
      editing.frame?.dispose();
      editing.host.remove();
      editing = null;
    } else if (editing && docs.active() !== editing.file) {
      // Another tab: keep what was edited, then show that tab.
      void finishEditing(true);
    }
    message = null;
    render();
  });

  setCloseGuard((file) => confirmDiscard(file.name));

  // Ctrl+Z / Ctrl+Y (Ctrl+Shift+Z) / Ctrl+S (Ctrl+Shift+S), in the page and
  // in the viewer frames. Typing in a field keeps its own undo.
  const onKey = (e: KeyboardEvent): boolean => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
    const key = e.key.toLowerCase();
    // Duck-typed: a key from a viewer frame has a target from another realm.
    const target = e.target as Element | null;
    const typing =
      typeof target?.closest === 'function' &&
      target.closest('input, textarea, select, [contenteditable]') !== null;
    if (key === 's') {
      if (!activeHistory() && !editing) return false;
      void saveActive(e.shiftKey);
      return true;
    }
    // In the editor, Ctrl+Z / Ctrl+Y are its own.
    if (typing || editing || !activeHistory()) return false;
    if (key === 'z' && !e.shiftKey) {
      void step('undo');
      return true;
    }
    if (key === 'y' || (key === 'z' && e.shiftKey)) {
      void step('redo');
      return true;
    }
    return false;
  };
  window.addEventListener(
    'keydown',
    (e) => {
      if (onKey(e)) e.preventDefault();
    },
    true
  );
  document.addEventListener(VIEWER_KEYDOWN_EVENT, (event) => {
    if (onKey((event as CustomEvent<KeyboardEvent>).detail)) {
      event.preventDefault();
    }
  });

  showList();
  setOpen(false);

  return {
    openTool(id, preset) {
      const found = toolById(id);
      if (found) openTool(found, preset);
    },
    closeDrawer: () => setOpen(false),
    shownTool: () => (drawer.hidden ? null : (tool?.id ?? null)),
    isEditing: () => Boolean(editing),
    editingTool: () => editing?.tool.id ?? null,
    isBusy: () => busy,
    async view() {
      const file = docs.active();
      if (!file) return null;
      const read = histories.has(file) ? null : readInParts(file);
      if (read) {
        return { file, version: file, size: openedFileSize(file), open: read };
      }
      const bytes = (await historyFor(file)).current;
      return {
        file,
        version: bytes,
        size: bytes.length,
        open: async () => readingOf(bytes),
      };
    },
    async current() {
      const file = docs.active();
      if (!file) return null;
      return { file, bytes: (await historyFor(file)).current };
    },
    async apply(label, change) {
      const file = docs.active();
      if (!file || busy || editing) {
        return { ok: false, error: new Error('Studio is busy') };
      }
      busy = true;
      message = null;
      render();
      try {
        const history = await historyFor(file);
        if (await isLocked(history)) {
          throw new StudioInputError(ds('studioLocked'));
        }
        const bytes = await change(history.current);
        history.push(label, bytes);
        await show(file, bytes);
        return { ok: true };
      } catch (error) {
        console.error('[Studio]', error);
        return { ok: false, error };
      } finally {
        busy = false;
        render();
      }
    },
    saveNewFile,
    onChange(listener) {
      listeners.push(listener);
    },
  };
}

/** A tool page open in a frame over the document (Edit text, Sign). */
interface EditorFrame {
  /** Asks the editor for the document with its edits. */
  save(): Promise<{ bytes: Uint8Array; changed: boolean }>;
  isDirty(): Promise<boolean>;
  dispose(): void;
}

/**
 * Loads a tool page in embedded mode in `area` and hands it the
 * document (see embedded-editor.ts for the messages).
 */
function openEditorFrame(
  area: HTMLElement,
  options: {
    /** The tool page's file name. */
    page: string;
    bytes: Uint8Array;
    name: string;
    /** Page of the document (1-based) to open on. */
    startPage: number;
    onOpened(): void;
    onFailed(): void;
    onSavedUnasked(bytes: Uint8Array, changed: boolean): void;
  }
): EditorFrame {
  const frame = document.createElement('iframe');
  frame.className = 'studio-edit-frame';
  frame.title = options.name;
  frame.src = `${import.meta.env.BASE_URL}${options.page}?embed=1`;
  // Shown once the document is open; "Opening the editor…" until then.
  // Not visibility: a hidden frame may never draw, and an editor can wait
  // for its first page.
  frame.style.opacity = '0';
  area.append(frame);

  let saving: {
    resolve(result: { bytes: Uint8Array; changed: boolean }): void;
    reject(error: Error): void;
  } | null = null;
  let asking: ((changed: boolean) => void) | null = null;
  let opened = false;
  let failed = false;

  const post = (message: EmbedMessage, transfer: Transferable[] = []) =>
    frame.contentWindow?.postMessage(message, window.location.origin, transfer);

  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow) return;
    if (event.origin !== window.location.origin) return;
    const message = event.data;
    if (!isEmbedMessage(message)) return;
    switch (message.kind) {
      case 'ready': {
        const copy = options.bytes.slice();
        post(
          {
            type: EMBED_MESSAGE,
            kind: 'open',
            bytes: copy.buffer,
            name: options.name,
            page: options.startPage,
          },
          [copy.buffer]
        );
        break;
      }
      case 'opened':
        opened = true;
        frame.style.opacity = '';
        options.onOpened();
        frame.contentWindow?.focus();
        break;
      case 'failed':
        if (saving) {
          saving.reject(new Error('The editor could not save'));
          saving = null;
          break;
        }
        failed = true;
        frame.style.opacity = '';
        options.onFailed();
        break;
      case 'saved': {
        const result = {
          bytes: new Uint8Array(message.bytes),
          changed: message.changed,
        };
        if (saving) {
          saving.resolve(result);
          saving = null;
        } else options.onSavedUnasked(result.bytes, result.changed);
        break;
      }
      case 'dirty':
        asking?.(message.changed);
        asking = null;
        break;
    }
  };
  window.addEventListener('message', onMessage);

  return {
    save() {
      if (!opened || failed) {
        return Promise.resolve({ bytes: options.bytes, changed: false });
      }
      return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
          saving = null;
          reject(new Error('The editor did not answer'));
        }, 120000);
        saving = {
          resolve: (result) => {
            window.clearTimeout(timer);
            resolve(result);
          },
          reject: (error) => {
            window.clearTimeout(timer);
            reject(error);
          },
        };
        post({ type: EMBED_MESSAGE, kind: 'save' });
      });
    },
    isDirty() {
      if (!opened || failed) return Promise.resolve(false);
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          asking = null;
          // No answer: assume there is something to lose.
          resolve(true);
        }, 5000);
        asking = (changed) => {
          window.clearTimeout(timer);
          resolve(changed);
        };
        post({ type: EMBED_MESSAGE, kind: 'dirty?' });
      });
    },
    dispose() {
      window.removeEventListener('message', onMessage);
      saving?.reject(new Error('Closed'));
      saving = null;
      frame.remove();
    },
  };
}
