/**
 * Desktop print dialog. Electron has no print preview and the Windows system
 * dialog cannot show one for it, so the app brings its own: settings on the
 * left, a preview of each sheet on the right, and a silent print through the
 * main process.
 *
 * Paths (in order):
 * 1. Hand the PDF to Chromium's PDF viewer (or, for the system dialog, the
 *    OS) — text and lines stay vectors.
 * 2. If that is unavailable, rasterise pages into a print-only container and
 *    print the window (print CSS hides everything else).
 *
 * "System dialog" prepares the selected pages as a PDF first, then opens the
 * OS dialog so Properties / advanced settings apply to this job.
 */
import { getStoredItem, setStoredItem } from '../utils/safe-storage.js';
import {
  getBridge,
  type PrintDuplexMode,
  type PrintPaperSize,
  type PrinterCapabilities,
  type PrintRequest,
  type PrinterInfo,
} from './bridge.js';
import { parsePageRanges } from './print-ranges.js';
import {
  arrangePages,
  planSheets,
  sidesOf,
  type Handling,
  type LayoutOptions,
  type PageSubset,
  type Sheet,
  type Sizing,
} from './print-layout.js';
import type { PrintContent, PrintJob } from './print-pdf.js';
import { ds, type DesktopStringKey } from './strings.js';

interface PdfViewport {
  width: number;
  height: number;
}

interface PdfPage {
  /** Rotation stored in the PDF, in degrees. */
  rotate: number;
  getViewport(params: { scale: number; rotation?: number }): PdfViewport;
  render(params: {
    canvasContext: CanvasRenderingContext2D;
    viewport: PdfViewport;
    intent?: string;
  }): { promise: Promise<void> };
}

interface PdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
  /** The file as loaded. */
  getData?(): Promise<Uint8Array>;
  /** The file with form values and drawings the user added in the viewer. */
  saveDocument?(): Promise<Uint8Array>;
  annotationStorage?: { size: number };
}

export interface PrintSource {
  pdfDocument: PdfDocument;
  /**
   * The document that loaded the PDF. Its embedded fonts are registered
   * there, so pages must be drawn on a canvas of that document; drawn
   * anywhere else, text comes out as empty boxes.
   */
  fontDocument: Document;
  currentPage: number;
  /** The file on disk, when the document shown is exactly that. */
  filePath?: string;
  /** Last-resort escape: the viewer's own window.print. */
  systemPrint: () => void;
}

type Orientation = 'auto' | 'portrait' | 'landscape';
/** 'manual': two-sided, the paper turned by hand. */
type Sides = PrintDuplexMode | 'manual';
type PageMode = 'all' | 'current' | 'custom';

/** What is remembered for each printer. */
interface PrinterSettings {
  paper?: string;
  duplex?: Sides;
  color?: boolean;
  scale?: Sizing;
  percent?: number;
  collate?: boolean;
  reverse?: boolean;
  backsReversed?: boolean;
}

/** The settings beside `printers` are those of earlier versions. */
interface SavedSettings extends PrinterSettings {
  printer?: string;
  printers?: Record<string, PrinterSettings>;
}

const SETTINGS_KEY = 'cit:print-settings';
const LAYOUT_FAILED = 'layout-failed';
const DIALOG_ID = 'desktop-print-dialog';
const PRINT_ROOT_ID = 'cit-print-root';
const PRINT_STYLE_ID = 'cit-print-style';

// Paper sizes in PDF points (1/72 inch), portrait.
const PAPER_POINTS: Record<PrintPaperSize, [number, number]> = {
  A3: [841.89, 1190.55],
  A4: [595.28, 841.89],
  A5: [419.53, 595.28],
  Letter: [612, 792],
  Legal: [612, 1008],
};

// Pages printed as pictures (see rasterDpi). 600 is close to a vector print
// for short documents; long ones drop toward MIN within the pixel budget.
const MAX_PRINT_DPI = 600;
const MIN_PRINT_DPI = 300;
const PRINT_PIXEL_BUDGET = 200e6;
const MAX_CANVAS_SIDE = 5000;

const FIELD_CLASS =
  'w-full rounded-md border border-gray-600 bg-gray-900 px-3 py-2 text-sm text-white outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent';
const LABEL_CLASS = 'mb-1 block text-xs font-medium text-gray-400';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = ''
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function loadSettings(): SavedSettings {
  try {
    const parsed = JSON.parse(getStoredItem(SETTINGS_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Closest named paper to a page's media box (points). */
function guessPaper(width: number, height: number): PrintPaperSize {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  let best: PrintPaperSize = 'A4';
  let bestDist = Infinity;
  for (const name of Object.keys(PAPER_POINTS) as PrintPaperSize[]) {
    const [w, h] = PAPER_POINTS[name];
    const dist = Math.hypot(short - w, long - h);
    if (dist < bestDist) {
      bestDist = dist;
      best = name;
    }
  }
  return best;
}

function localizePrintError(message: string): string {
  const key =
    message === 'Unknown printer'
      ? 'printUnknownPrinter'
      : message === 'Printer did not answer'
        ? 'printNoAnswer'
        : message === LAYOUT_FAILED
          ? 'printLayoutFailed'
          : message === 'Print job failed' || message === 'Print job canceled'
            ? 'printJobFailed'
            : null;
  return key ? ds(key) : message;
}

async function renderPage(
  fontDocument: Document,
  page: PdfPage,
  scale: number,
  quarterTurn: boolean
): Promise<HTMLCanvasElement> {
  const base = page.getViewport({ scale: 1 });
  const longest = Math.max(base.width, base.height) * scale;
  const viewport = page.getViewport({
    scale:
      longest > MAX_CANVAS_SIDE ? (scale * MAX_CANVAS_SIDE) / longest : scale,
    rotation: (page.rotate + (quarterTurn ? 90 : 0)) % 360,
  });
  const canvas = fontDocument.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is not available');
  // PDFs assume white paper; transparent pixels would print as black.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: context, viewport, intent: 'print' })
    .promise;
  return canvas;
}

function canvasToUrl(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(URL.createObjectURL(blob));
      else reject(new Error('Could not encode the page'));
    }, 'image/png');
  });
}

function removePrintRoot(): void {
  const root = document.getElementById(PRINT_ROOT_ID);
  root?.querySelectorAll('img').forEach((img) => URL.revokeObjectURL(img.src));
  root?.remove();
  document.getElementById(PRINT_STYLE_ID)?.remove();
}

function select<T extends string>(
  options: Array<[T, string]>,
  value: T
): HTMLSelectElement {
  const node = el('select', FIELD_CLASS);
  for (const [optionValue, label] of options) {
    const option = el('option', '', label);
    option.value = optionValue;
    node.append(option);
  }
  node.value = value;
  return node;
}

function field(labelKey: DesktopStringKey, control: HTMLElement): HTMLElement {
  const wrapper = el('label', 'block');
  wrapper.append(el('span', LABEL_CLASS, ds(labelKey)), control);
  return wrapper;
}

function check(
  labelKey: DesktopStringKey,
  checked = false
): { row: HTMLElement; input: HTMLInputElement } {
  const row = el(
    'label',
    'flex cursor-pointer items-center gap-2 text-sm text-gray-300'
  );
  const input = el('input', 'h-4 w-4 flex-shrink-0');
  input.type = 'checkbox';
  input.checked = checked;
  input.style.accentColor = 'var(--color-indigo-600)';
  row.append(input, el('span', '', ds(labelKey)));
  return { row, input };
}

/** An "i" beside an option that opens an explanation under it. */
function withHelp(
  option: HTMLElement,
  labelKey: DesktopStringKey,
  helpKey: DesktopStringKey
): HTMLElement {
  // Beside the option, not in it: a label passes its clicks to the first
  // control inside, which must stay the option's own.
  const wrapper = el('div', 'relative');
  const button = el(
    'button',
    'absolute right-0 -top-1 flex h-5 w-5 items-center justify-center rounded-full border border-gray-500 text-xs font-semibold text-gray-300 hover:border-indigo-500 hover:text-indigo-400',
    'i'
  );
  button.type = 'button';
  const label = ds('printHelp', { name: ds(labelKey) });
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-expanded', 'false');
  const help = el(
    'div',
    'mt-2 hidden space-y-1 rounded-md bg-gray-900 px-3 py-2 text-xs text-gray-300'
  );
  help.id = `desktop-${helpKey}`;
  help.append(
    ...ds(helpKey)
      .split('\n')
      .map((line) => el('p', '', line))
  );
  button.setAttribute('aria-controls', help.id);
  button.addEventListener('click', () => {
    const hidden = help.classList.toggle('hidden');
    button.setAttribute('aria-expanded', String(!hidden));
  });
  wrapper.append(option, button, help);
  return wrapper;
}

function fillPrinterSelect(
  node: HTMLSelectElement,
  printers: PrinterInfo[],
  preferredName: string
): void {
  node.replaceChildren();
  for (const printer of printers) {
    const option = el(
      'option',
      '',
      printer.isDefault
        ? `${printer.displayName} (${ds('printDefault')})`
        : printer.displayName
    );
    option.value = printer.name;
    node.append(option);
  }
  const preferred =
    printers.find((p) => p.name === preferredName) ??
    printers.find((p) => p.isDefault) ??
    printers[0];
  if (preferred) node.value = preferred.name;
}

export async function openPrintDialog(source: PrintSource): Promise<void> {
  const bridge = getBridge();
  if (!bridge || document.getElementById(DIALOG_ID)) return;

  const { pdfDocument } = source;
  const total = pdfDocument.numPages;
  const saved = loadSettings();

  let printers: PrinterInfo[] = [];
  try {
    printers = await bridge.listPrinters();
  } catch (e) {
    console.error('[Desktop] Could not list printers:', e);
  }

  const savedFor = (printer: string): PrinterSettings =>
    saved.printers?.[printer] ?? (saved.printers ? {} : saved);

  let defaultPaper: PrintPaperSize = 'A4';
  try {
    const first = await pdfDocument.getPage(1);
    const box = first.getViewport({ scale: 1 });
    defaultPaper = guessPaper(box.width, box.height);
  } catch {
    /* keep A4 */
  }

  const overlay = el(
    'div',
    'fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4'
  );
  overlay.id = DIALOG_ID;
  const dialog = el(
    'div',
    'flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-gray-700 bg-gray-800 shadow-2xl'
  );
  overlay.append(dialog);

  // Header
  const header = el(
    'div',
    'flex items-center justify-between border-b border-gray-700 px-6 py-4'
  );
  const title = el(
    'h3',
    'flex items-center gap-2 text-lg font-semibold text-white'
  );
  title.append(
    el('i', 'ph ph-printer text-xl text-indigo-400'),
    ds('printTitle')
  );
  const closeButton = el(
    'button',
    'rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-700 hover:text-white'
  );
  closeButton.type = 'button';
  closeButton.append(el('i', 'ph ph-x text-xl'));
  header.append(title, closeButton);

  // Settings column
  const printerSelect = el('select', FIELD_CLASS);
  fillPrinterSelect(printerSelect, printers, saved.printer || '');

  const refreshPrintersButton = el(
    'button',
    'rounded-md p-2 text-gray-400 transition-colors hover:bg-gray-700 hover:text-white disabled:opacity-40'
  );
  refreshPrintersButton.type = 'button';
  refreshPrintersButton.title = ds('printRefreshPrinters');
  refreshPrintersButton.append(el('i', 'ph ph-arrow-clockwise text-base'));

  const printerRow = el('div', 'flex items-end gap-2');
  const printerField = field('printPrinter', printerSelect);
  printerField.classList.add('min-w-0', 'flex-1');
  printerRow.append(printerField, refreshPrintersButton);

  const advancedButton = el(
    'button',
    'mt-2 flex w-full items-center justify-center gap-2 rounded-md border border-gray-600 px-3 py-2 text-sm text-gray-300 transition-colors hover:bg-gray-700 hover:text-white disabled:cursor-not-allowed disabled:opacity-40'
  );
  advancedButton.type = 'button';
  advancedButton.title = ds('printAdvancedHint');
  advancedButton.append(
    el('i', 'ph ph-sliders-horizontal text-base'),
    ds('printAdvanced')
  );
  const canOpenAdvanced =
    typeof bridge.openPrinterPreferences === 'function' &&
    (bridge.platform === 'win32' || bridge.platform === 'darwin');
  advancedButton.disabled = !canOpenAdvanced || printers.length === 0;

  const copiesInput = el('input', FIELD_CLASS);
  copiesInput.type = 'number';
  copiesInput.min = '1';
  copiesInput.max = '999';
  copiesInput.value = '1';

  const pagesSelect = select<PageMode>(
    [
      ['all', ds('printPagesAll', { n: total })],
      ['current', ds('printPagesCurrent', { n: source.currentPage })],
      ['custom', ds('printPagesCustom')],
    ],
    'all'
  );
  const rangeInput = el('input', `${FIELD_CLASS} mt-2 hidden`);
  rangeInput.type = 'text';
  rangeInput.placeholder = ds('printPagesHint');
  const rangeError = el('p', 'mt-1 hidden text-xs text-red-500');
  rangeError.textContent = ds('printPagesInvalid', { n: total });
  const pagesField = field('printPages', pagesSelect);
  pagesField.append(rangeInput, rangeError);
  const subsetSelect = select<PageSubset>(
    [
      ['all', ds('printSubsetAll')],
      ['odd', ds('printSubsetOdd')],
      ['even', ds('printSubsetEven')],
    ],
    'all'
  );
  const reverse = check('printReverse');
  const collate = check('printCollate', true);

  const paperSelect = select<string>(
    (Object.keys(PAPER_POINTS) as PrintPaperSize[]).map((name) => [name, name]),
    defaultPaper
  );
  const orientationSelect = select<Orientation>(
    [
      ['auto', ds('printAuto')],
      ['portrait', ds('printPortrait')],
      ['landscape', ds('printLandscape')],
    ],
    'auto'
  );
  const scaleSelect = select<Sizing>(
    [
      ['fit', ds('printFit')],
      ['actual', ds('printActual')],
      ['shrink', ds('printShrink')],
      ['custom', ds('printCustomScale')],
    ],
    'fit'
  );
  const numberInput = (value: number, min: number, max: number) => {
    const input = el('input', FIELD_CLASS);
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.value = String(value);
    return input;
  };
  const numberOf = (input: HTMLInputElement): number =>
    Math.min(
      Number(input.max),
      Math.max(Number(input.min), Number(input.value) || Number(input.min))
    );
  const percentInput = numberInput(100, 10, 400);
  const handlingSelect = select<Handling>(
    [
      ['size', ds('printHandlingSize')],
      ['multiple', ds('printHandlingMultiple')],
      ['booklet', ds('printHandlingBooklet')],
      ['poster', ds('printHandlingPoster')],
    ],
    'size'
  );
  const perSheetSelect = select(
    ['2', '4', '6', '9', '16'].map((n): [string, string] => [n, n]),
    '2'
  );
  const orderSelect = select<LayoutOptions['order']>(
    [
      ['rows', ds('printOrderRows')],
      ['columns', ds('printOrderColumns')],
    ],
    'rows'
  );
  const border = check('printBorder');
  const bindingSelect = select<LayoutOptions['binding']>(
    [
      ['left', ds('printBindingLeft')],
      ['right', ds('printBindingRight')],
    ],
    'left'
  );
  const posterPercentInput = numberInput(200, 100, 1000);
  const overlapInput = numberInput(10, 0, 50);
  const cutMarks = check('printCutMarks', true);
  const contentSelect = select<PrintContent>(
    [
      ['all', ds('printContentAll')],
      ['document', ds('printContentDocument')],
      ['stamps', ds('printContentStamps')],
      ['forms', ds('printContentForms')],
    ],
    'all'
  );
  const duplexSelect = select<Sides>(
    [
      ['simplex', ds('printSimplex')],
      ['longEdge', ds('printLongEdge')],
      ['shortEdge', ds('printShortEdge')],
      ['manual', ds('printManual')],
    ],
    'simplex'
  );
  const duplexNote = el('p', 'mt-1 hidden text-xs text-gray-400');
  const colorSelect = select<'color' | 'mono'>(
    [
      ['color', ds('printColorOn')],
      ['mono', ds('printColorOff')],
    ],
    'color'
  );

  const settings = el(
    'div',
    'w-80 flex-shrink-0 space-y-4 overflow-y-auto border-r border-gray-700 p-6'
  );
  const noPrintersMsg = el(
    'p',
    'rounded-md bg-gray-900 px-3 py-2 text-sm text-gray-300',
    ds('printNoPrinters')
  );
  if (printers.length > 0) {
    settings.append(printerRow);
    if (canOpenAdvanced) settings.append(advancedButton);
  } else {
    settings.append(noPrintersMsg, refreshPrintersButton);
  }
  const twoColumns = (a: HTMLElement, b: HTMLElement) => {
    const row = el('div', 'grid grid-cols-2 gap-3');
    row.append(a, b);
    return row;
  };
  const percentField = field('printPercent', percentInput);
  const sizeOptions = el('div', 'space-y-4');
  sizeOptions.append(
    withHelp(field('printScale', scaleSelect), 'printScale', 'printScaleHelp'),
    percentField
  );
  const multipleOptions = el('div', 'space-y-4');
  multipleOptions.append(
    twoColumns(
      field('printPerSheet', perSheetSelect),
      field('printOrder', orderSelect)
    ),
    border.row
  );
  const bookletOptions = field('printBinding', bindingSelect);
  const posterOptions = el('div', 'space-y-4');
  posterOptions.append(
    twoColumns(
      field('printPercent', posterPercentInput),
      field('printOverlap', overlapInput)
    ),
    cutMarks.row
  );
  const sidesField = field('printSides', duplexSelect);
  sidesField.append(duplexNote);
  for (const { row } of [collate, reverse]) row.style.paddingRight = '1.75rem';
  const collateField = withHelp(
    collate.row,
    'printCollate',
    'printCollateHelp'
  );
  // One copy has no sets to keep together.
  const syncCollate = () =>
    collateField.classList.toggle('hidden', !(Number(copiesInput.value) >= 2));
  copiesInput.addEventListener('input', syncCollate);
  syncCollate();

  settings.append(
    twoColumns(
      field('printCopies', copiesInput),
      field('printPaper', paperSelect)
    ),
    collateField,
    pagesField,
    field('printSubset', subsetSelect),
    withHelp(reverse.row, 'printReverse', 'printReverseHelp'),
    twoColumns(
      field('printOrientation', orientationSelect),
      field('printColor', colorSelect)
    ),
    withHelp(
      field('printHandling', handlingSelect),
      'printHandling',
      'printHandlingHelp'
    ),
    sizeOptions,
    multipleOptions,
    bookletOptions,
    posterOptions,
    withHelp(sidesField, 'printSides', 'printSidesHelp'),
    withHelp(
      field('printContent', contentSelect),
      'printContent',
      'printContentHelp'
    )
  );

  // Preview column
  const preview = el('div', 'flex min-w-0 flex-1 flex-col bg-gray-900');
  const stage = el(
    'div',
    'flex min-h-0 flex-1 items-center justify-center overflow-hidden p-6'
  );
  const paper = el(
    'div',
    'relative flex items-center justify-center overflow-hidden shadow-lg'
  );
  paper.style.background = '#ffffff';
  paper.style.border = '1px solid rgba(0, 0, 0, 0.15)';
  stage.append(paper);
  const pager = el(
    'div',
    'flex items-center justify-center gap-3 border-t border-gray-700 px-4 py-2 text-sm text-gray-300'
  );
  const pagerButton = (icon: string, labelKey: DesktopStringKey) => {
    const button = el(
      'button',
      'rounded-md p-1.5 transition-colors hover:bg-gray-700 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent'
    );
    button.type = 'button';
    button.title = ds(labelKey);
    button.append(el('i', `ph ${icon} text-base`));
    return button;
  };
  const prevButton = pagerButton('ph-caret-left', 'printPrev');
  const nextButton = pagerButton('ph-caret-right', 'printNext');
  const pagerLabel = el('span', 'min-w-28 text-center');
  pager.append(prevButton, pagerLabel, nextButton);
  preview.append(stage, pager);

  const body = el('div', 'flex min-h-0 flex-1');
  body.append(settings, preview);

  // Footer
  const footer = el(
    'div',
    'flex items-center justify-between gap-4 border-t border-gray-700 px-6 py-3'
  );
  const systemButton = el(
    'button',
    'text-sm text-gray-400 underline-offset-2 transition-colors hover:text-white hover:underline',
    ds('printSystem')
  );
  systemButton.type = 'button';
  systemButton.title = ds('printSystemHint');
  const status = el(
    'span',
    'min-w-0 flex-1 truncate text-right text-sm text-gray-400'
  );
  const cancelButton = el(
    'button',
    'rounded-md border border-gray-600 px-4 py-2 text-sm font-medium text-gray-300 transition-colors hover:bg-gray-700 hover:text-white',
    ds('cancel')
  );
  cancelButton.type = 'button';
  const printButton = el(
    'button',
    'flex items-center gap-2 rounded-md bg-indigo-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50'
  );
  printButton.type = 'button';
  printButton.append(el('i', 'ph ph-printer text-base'), ds('printDo'));
  const actions = el('div', 'flex flex-shrink-0 items-center gap-2');
  actions.append(cancelButton, printButton);
  footer.append(systemButton, status, actions);

  dialog.append(header, body, footer);

  // ------------------------------------------------------------- state
  let previewIndex = 0;
  let previewToken = 0;
  let busy = false;
  let cancelled = false;
  const pageSizes = new Map<number, PdfViewport>();

  const pageSize = async (pageNumber: number): Promise<PdfViewport> => {
    let size = pageSizes.get(pageNumber);
    if (!size) {
      const page = await pdfDocument.getPage(pageNumber);
      size = page.getViewport({ scale: 1 });
      pageSizes.set(pageNumber, size);
    }
    return size;
  };

  const selectedPages = (): number[] | null => {
    let pages: number[] | null;
    if (pagesSelect.value === 'current') pages = [source.currentPage];
    else if (pagesSelect.value === 'custom') {
      pages = parsePageRanges(rangeInput.value, total);
    } else {
      pages = Array.from({ length: total }, (_, i) => i + 1);
    }
    return pages
      ? arrangePages(
          pages,
          subsetSelect.value as PageSubset,
          handlingSelect.value === 'size' && reverse.input.checked
        )
      : null;
  };

  const layoutOptions = (): LayoutOptions => ({
    handling: handlingSelect.value as Handling,
    paper: paperSize(),
    orientation: orientationSelect.value as Orientation,
    sizing: scaleSelect.value as Sizing,
    percent: numberOf(
      handlingSelect.value === 'poster' ? posterPercentInput : percentInput
    ),
    perSheet: Number(perSheetSelect.value),
    order: orderSelect.value as LayoutOptions['order'],
    border: border.input.checked,
    binding: bindingSelect.value as LayoutOptions['binding'],
    overlap: (numberOf(overlapInput) / 25.4) * 72,
    cutMarks: cutMarks.input.checked,
  });

  /** Whether the sheets are more than the pages, fitted to the paper. */
  const hasLayout = (): boolean =>
    handlingSelect.value !== 'size' || scaleSelect.value !== 'fit';

  const planned = async (pages: number[]): Promise<Sheet[]> => {
    await Promise.all(pages.map(pageSize));
    const options = layoutOptions();
    const sheets = planSheets(pages, (page) => pageSizes.get(page)!, options);
    // Pages are placed in order, then the sheets come out last to first.
    const { handling } = options;
    return reverse.input.checked &&
      (handling === 'multiple' || handling === 'poster')
      ? sheets.reverse()
      : sheets;
  };

  const isLandscape = async (pages: number[]): Promise<boolean> => {
    if (orientationSelect.value !== 'auto') {
      return orientationSelect.value === 'landscape';
    }
    const first = await pageSize(pages[0]);
    return first.width > first.height;
  };

  const placement = async (
    pageNumber: number,
    landscape: boolean
  ): Promise<{ width: number; height: number; quarterTurn: boolean }> => {
    const { width, height } = await pageSize(pageNumber);
    const quarterTurn = width !== height && width > height !== landscape;
    return quarterTurn
      ? { width: height, height: width, quarterTurn }
      : { width, height, quarterTurn };
  };

  /** Short and long side of the paper, in points. */
  function paperSize(): [number, number] {
    const named = PAPER_POINTS[paperSelect.value as PrintPaperSize];
    if (named) return named;
    const [, width, height] = paperSelect.value.split(':').map(Number);
    return [Math.min(width, height), Math.max(width, height)];
  }

  const copies = (): number =>
    Math.min(999, Math.max(1, Math.floor(Number(copiesInput.value)) || 1));

  const syncPrinterUi = (): void => {
    const has = printers.length > 0;
    noPrintersMsg.classList.toggle('hidden', has);
    advancedButton.disabled = !canOpenAdvanced || !has || busy;
    refreshPrintersButton.disabled = busy;
    printButton.disabled = busy || !has || !selectedPages()?.length;
  };

  async function updatePreview(): Promise<void> {
    const token = ++previewToken;
    const pages = selectedPages();
    const valid = Boolean(pages && pages.length > 0);
    const parsed =
      pagesSelect.value !== 'custom' ||
      parsePageRanges(rangeInput.value, total) !== null;
    rangeError.classList.toggle(
      'hidden',
      parsed || pagesSelect.value !== 'custom' || rangeInput.value.trim() === ''
    );
    printButton.disabled = busy || !valid || printers.length === 0;

    if (!pages || pages.length === 0) {
      paper.replaceChildren();
      pagerLabel.textContent = parsed ? ds('printNothing') : '';
      prevButton.disabled = nextButton.disabled = true;
      return;
    }

    const sheets = await planned(pages);
    if (token !== previewToken) return;
    previewIndex = Math.min(Math.max(previewIndex, 0), sheets.length - 1);
    const sheet = sheets[previewIndex];
    if (!sheet) return;
    pagerLabel.textContent = ds(
      handlingSelect.value === 'size' ? 'printSheet' : 'printSide',
      { n: previewIndex + 1, m: sheets.length }
    );
    prevButton.disabled = previewIndex === 0;
    nextButton.disabled = previewIndex === sheets.length - 1;

    const available = stage.getBoundingClientRect();
    const zoom = Math.min(
      (available.width - 48) / sheet.width,
      (available.height - 48) / sheet.height
    );
    const inPixels = (
      node: HTMLElement,
      box: { x: number; y: number; width: number; height: number },
      within: { x: number; top: number }
    ) => {
      node.style.position = 'absolute';
      node.style.left = `${(box.x - within.x) * zoom}px`;
      node.style.top = `${(within.top - box.y - box.height) * zoom}px`;
      node.style.width = `${box.width * zoom}px`;
      node.style.height = `${box.height * zoom}px`;
    };
    const whole = { x: 0, top: sheet.height };
    const drawn: HTMLElement[] = [];
    for (const at of sheet.placements) {
      const page = await pdfDocument.getPage(at.page);
      const size = await pageSize(at.page);
      const scale =
        ((at.width * zoom) / (at.turned ? size.height : size.width)) *
        Math.max(1, window.devicePixelRatio || 1);
      const rendered = await renderPage(
        source.fontDocument,
        page,
        scale,
        at.turned
      );
      if (token !== previewToken) return;
      const canvas = el('canvas');
      canvas.width = rendered.width;
      canvas.height = rendered.height;
      canvas.getContext('2d')?.drawImage(rendered, 0, 0);
      canvas.style.maxWidth = 'none';
      canvas.style.filter = colorSelect.value === 'mono' ? 'grayscale(1)' : '';
      if (at.border) canvas.style.outline = '1px solid #666';
      const { clip } = at;
      if (clip) {
        const frame = el('div');
        frame.style.overflow = 'hidden';
        inPixels(frame, clip, whole);
        inPixels(canvas, at, { x: clip.x, top: clip.y + clip.height });
        frame.append(canvas);
        drawn.push(frame);
      } else {
        inPixels(canvas, at, whole);
        drawn.push(canvas);
      }
    }
    for (const [x1, y1, x2, y2] of sheet.marks) {
      const line = el('div');
      line.style.background = '#000';
      inPixels(
        line,
        {
          x: Math.min(x1, x2),
          y: Math.min(y1, y2),
          width: Math.max(Math.abs(x2 - x1), 1 / zoom),
          height: Math.max(Math.abs(y2 - y1), 1 / zoom),
        },
        whole
      );
      drawn.push(line);
    }
    paper.style.boxSizing = 'content-box';
    paper.style.flexShrink = '0';
    paper.style.width = `${sheet.width * zoom}px`;
    paper.style.height = `${sheet.height * zoom}px`;
    paper.replaceChildren(...drawn);
  }

  function close(): void {
    cancelled = true;
    previewToken++;
    answerBacks?.(false);
    window.removeEventListener('keydown', onKeydown, true);
    overlay.remove();
    removePrintRoot();
  }

  function setBusy(value: boolean, message = ''): void {
    busy = value;
    status.textContent = message;
    status.classList.remove('text-red-500');
    for (const control of [
      printerSelect,
      copiesInput,
      pagesSelect,
      rangeInput,
      paperSelect,
      orientationSelect,
      scaleSelect,
      duplexSelect,
      colorSelect,
      subsetSelect,
      reverse.input,
      collate.input,
      handlingSelect,
      percentInput,
      perSheetSelect,
      orderSelect,
      border.input,
      bindingSelect,
      posterPercentInput,
      overlapInput,
      cutMarks.input,
      contentSelect,
      systemButton,
      advancedButton,
      refreshPrintersButton,
    ]) {
      control.disabled = value;
    }
    if (!value) {
      advancedButton.disabled = !canOpenAdvanced || printers.length === 0;
      refreshPrintersButton.disabled = false;
    }
    // Keep Cancel enabled while busy so the user can abort preparation.
    cancelButton.disabled = false;
    printButton.disabled = value;
    closeButton.disabled = value;
  }

  let wholeFile: Promise<Uint8Array | null> | null = null;

  /** The document as a file, what was typed into its form included. */
  async function readWhole(): Promise<Uint8Array | null> {
    const edited = (pdfDocument.annotationStorage?.size ?? 0) > 0;
    if (!edited && source.filePath) {
      return bridge!.readOpenedFile(source.filePath);
    }
    const whole =
      edited && pdfDocument.saveDocument
        ? await pdfDocument.saveDocument()
        : pdfDocument.getData
          ? await pdfDocument.getData()
          : null;
    // Copy out of the viewer frame's realm for IPC / pdf-lib.
    return whole ? new Uint8Array(whole) : null;
  }

  /** The PDF for one job; null when it cannot be made. */
  async function pdfBytes(job: PrintJob | null): Promise<Uint8Array | null> {
    try {
      wholeFile ??= readWhole();
      const whole = await wholeFile;
      if (!whole || !job) return whole;
      const { makePrintPdf } = await import('./print-pdf.js');
      return await makePrintPdf(whole, job, (page) => pageSizes.get(page)!);
    } catch (e) {
      wholeFile = null;
      console.warn('[Desktop] Print: could not prepare the PDF itself:', e);
      return null;
    }
  }

  async function rasterDpi(pages: number[]): Promise<number> {
    let squareInches = 0;
    for (const n of pages) {
      const v = (await pdfDocument.getPage(n)).getViewport({ scale: 1 });
      squareInches += (v.width / 72) * (v.height / 72);
    }
    if (!(squareInches > 0)) return MIN_PRINT_DPI;
    const fits = Math.sqrt(PRINT_PIXEL_BUDGET / squareInches);
    return Math.max(MIN_PRINT_DPI, Math.min(MAX_PRINT_DPI, Math.floor(fits)));
  }

  function paperRequest(): Pick<PrintRequest, 'paperSize' | 'customPaper'> {
    const paper = paperSelect.value;
    if (paper in PAPER_POINTS) return { paperSize: paper as PrintPaperSize };
    const [width, height] = paperSize();
    return { paperSize: 'A4', customPaper: { width, height } };
  }

  function buildRequest(
    landscape: boolean,
    extras: Partial<PrintRequest> = {}
  ): PrintRequest {
    return {
      deviceName: printerSelect.value,
      copies: copies(),
      ...paperRequest(),
      landscape,
      duplexMode:
        duplexSelect.value === 'manual'
          ? 'simplex'
          : (duplexSelect.value as PrintDuplexMode),
      color: colorSelect.value === 'color',
      // A layout has margins of its own.
      printableArea: !hasLayout() && scaleSelect.value === 'fit',
      collate: collate.input.checked,
      ...extras,
    };
  }

  function remember(): void {
    const printer = printerSelect.value;
    saved.printers = {
      ...(saved.printers ?? {}),
      [printer]: {
        paper: paperSelect.value,
        // A booklet chooses this for itself.
        duplex:
          handlingSelect.value === 'booklet'
            ? savedFor(printer).duplex
            : (duplexSelect.value as Sides),
        color: colorSelect.value === 'color',
        scale: scaleSelect.value as Sizing,
        percent: numberOf(percentInput),
        collate: collate.input.checked,
        reverse: reverse.input.checked,
        backsReversed: backsReverse.input.checked,
      },
    };
    const next: SavedSettings = { printer, printers: saved.printers };
    setStoredItem(SETTINGS_KEY, JSON.stringify(next));
  }

  // Two-sided by hand: asked between the fronts and the backs.
  const backsReverse = check('printManualReverse');
  let answerBacks: ((goOn: boolean) => void) | null = null;

  function askForBacks(): Promise<boolean> {
    const panel = el(
      'div',
      'fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4'
    );
    const card = el(
      'div',
      'w-full max-w-md space-y-4 rounded-xl border border-gray-700 bg-gray-800 p-6 shadow-2xl'
    );
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-modal', 'true');
    const stop = el(
      'button',
      'rounded-md border border-gray-600 px-4 py-2 text-sm font-medium text-gray-300 hover:bg-gray-700',
      ds('cancel')
    );
    const goOn = el(
      'button',
      'rounded-md bg-indigo-600 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-700',
      ds('printManualContinue')
    );
    stop.type = goOn.type = 'button';
    const row = el('div', 'flex justify-end gap-2');
    row.append(stop, goOn);
    card.append(
      el('h4', 'text-lg font-semibold text-white', ds('printManualTitle')),
      el('p', 'text-sm text-gray-300', ds('printManualBody')),
      backsReverse.row,
      row
    );
    panel.append(card);
    overlay.append(panel);
    goOn.focus();
    return new Promise((resolve) => {
      answerBacks = (yes) => {
        answerBacks = null;
        panel.remove();
        resolve(yes);
      };
      stop.addEventListener('click', () => answerBacks?.(false));
      goOn.addEventListener('click', () => answerBacks?.(true));
    });
  }

  async function runPrint(systemDialog: boolean): Promise<void> {
    const pages = selectedPages();
    if (busy || !pages || pages.length === 0) return;
    if (!systemDialog && printers.length === 0) return;

    cancelled = false;
    setBusy(true);
    try {
      let sheets = hasLayout() ? await planned(pages) : null;
      // Pages the size of the paper, as large as life, are the sheets.
      if (
        handlingSelect.value === 'size' &&
        sheets?.every(
          ({ width, height, placements: [at] }) =>
            Math.abs(at.width - width) < 3 &&
            Math.abs(at.height - height) < 3 &&
            !at.turned
        )
      ) {
        sheets = null;
      }
      if (sheets && sheets.length === 0) throw new Error(LAYOUT_FAILED);
      await Promise.all(pages.map(pageSize));
      const landscape = sheets
        ? sheets[0].width > sheets[0].height
        : await isLandscape(pages);
      const fit = scaleSelect.value === 'fit';
      const request = buildRequest(landscape, { systemDialog });
      const content = contentSelect.value as PrintContent;
      const manual = duplexSelect.value === 'manual' && !systemDialog;
      const asItIs =
        !sheets &&
        content === 'all' &&
        pages.length === total &&
        pages.every((p, i) => p === i + 1);

      /** Sends one job; false when it could not be made into a PDF. */
      const send = async (job: PrintJob | null): Promise<boolean> => {
        // The whole file, untouched: the main process prints it from disk.
        const pdfPath =
          !job && source.filePath && !pdfDocument.annotationStorage?.size
            ? source.filePath
            : undefined;
        const pdf = pdfPath ? null : await pdfBytes(job);
        if (cancelled) throw new Error('cancelled');
        if (!pdf && !pdfPath) return false;
        status.textContent = systemDialog
          ? ds('printOpeningSystem')
          : ds('printSending');
        const vector = await bridge!.print({
          ...request,
          ...(pdfPath ? { pdfPath } : { pdf: pdf! }),
        });
        if (vector.success) return true;
        // A job that may still come out must not be printed twice.
        if (
          vector.error === 'Unknown printer' ||
          vector.error === 'Printer did not answer'
        ) {
          throw new Error(vector.error);
        }
        if (systemDialog) {
          // Cancel is not a failure and must not print the pages again.
          if (vector.error === 'Print job canceled')
            throw new Error('cancelled');
          throw new Error(vector.error || 'Print job failed');
        }
        if (cancelled) throw new Error('cancelled');
        console.warn('[Desktop] Vector print unavailable:', vector.error);
        return false;
      };

      const part = (side: 'front' | 'back', turned = false): PrintJob =>
        sheets
          ? { sheets: sidesOf(sheets, side, turned), content }
          : { pages: sidesOf(pages, side, turned), content };

      let sent = false;
      if (manual) {
        if (!(await send(part('front')))) throw new Error(LAYOUT_FAILED);
        remember();
        // A single side has no back to print.
        if ((sheets ?? pages).length > 1) {
          status.textContent = '';
          if (await askForBacks()) {
            const backs = part('back', backsReverse.input.checked);
            if (!(await send(backs))) throw new Error(LAYOUT_FAILED);
          }
        }
        sent = true;
      } else {
        sent = await send(
          asItIs ? null : sheets ? { sheets, content } : { pages, content }
        );
      }
      if (sent) {
        remember();
        close();
        return;
      }
      // Pictures of the pages are only the pages, one a sheet, as they are.
      if (sheets || content !== 'all') throw new Error(LAYOUT_FAILED);
      if (systemDialog) {
        // No PDF bytes: fall back to the viewer's own print of the open tab.
        close();
        source.systemPrint();
        return;
      }

      const dpi = await rasterDpi(pages);
      removePrintRoot();
      const style = el('style');
      style.id = PRINT_STYLE_ID;
      style.textContent = `
        #${PRINT_ROOT_ID} { display: none; }
        @media print {
          @page { margin: 0; }
          html, body {
            margin: 0 !important;
            padding: 0 !important;
            height: auto !important;
            background: #fff !important;
          }
          body > *:not(#${PRINT_ROOT_ID}) { display: none !important; }
          #${PRINT_ROOT_ID} { display: block; }
          .cit-print-page {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 100vw;
            height: 100vh;
            overflow: hidden;
            break-after: page;
            break-inside: avoid;
          }
          .cit-print-page:last-child { break-after: auto; }
          .cit-print-page img { display: block; flex-shrink: 0; }
          .cit-print-page img.cit-print-fit {
            width: 100%;
            height: 100%;
            object-fit: contain;
          }
        }`;
      const root = el('div');
      root.id = PRINT_ROOT_ID;

      for (let i = 0; i < pages.length; i++) {
        if (cancelled) throw new Error('cancelled');
        status.textContent = ds('printPreparing', {
          n: i + 1,
          m: pages.length,
        });
        const page = await pdfDocument.getPage(pages[i]);
        const size = await placement(pages[i], landscape);
        const image = el('img');
        image.src = await canvasToUrl(
          await renderPage(
            source.fontDocument,
            page,
            dpi / 72,
            size.quarterTurn
          )
        );
        if (fit) {
          image.className = 'cit-print-fit';
        } else {
          image.style.width = `${size.width}pt`;
          image.style.height = `${size.height}pt`;
        }
        await image.decode();
        const sheet = el('div', 'cit-print-page');
        sheet.append(image);
        root.append(sheet);
      }
      if (cancelled) throw new Error('cancelled');
      document.head.append(style);
      document.body.append(root);

      status.textContent = ds('printSending');
      const result = await bridge!.print(request);
      if (!result.success) throw new Error(result.error || '');
      remember();
      close();
    } catch (e) {
      if (e instanceof Error && e.message === 'cancelled') {
        setBusy(false, ds('printCancelled'));
        syncOptions();
        void updatePreview();
        return;
      }
      console.error('[Desktop] Print failed:', e);
      const raw = e instanceof Error && e.message ? e.message : '';
      const reason = raw ? `: ${localizePrintError(raw)}` : '';
      setBusy(false, `${ds('printFailed')}${reason}`);
      syncOptions();
      status.classList.add('text-red-500');
      void updatePreview();
    } finally {
      removePrintRoot();
    }
  }

  function onKeydown(e: KeyboardEvent): void {
    if (answerBacks) {
      if (e.key === 'Escape') {
        e.preventDefault();
        answerBacks(false);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (busy) {
        cancelled = true;
        status.textContent = ds('printCancelled');
      } else {
        close();
      }
    } else if (e.key === 'Enter' && e.target instanceof HTMLButtonElement) {
      // A button does its own thing: Cancel must not print.
      return;
    } else if (e.key === 'Enter' && !printButton.disabled && !busy) {
      e.preventDefault();
      void runPrint(false);
    }
  }

  // ------------------------------------------------------------ wiring
  const refresh = (): void => {
    void updatePreview();
  };
  pagesSelect.addEventListener('change', () => {
    rangeInput.classList.toggle('hidden', pagesSelect.value !== 'custom');
    if (pagesSelect.value === 'custom') rangeInput.focus();
    previewIndex = 0;
    refresh();
  });
  rangeInput.addEventListener('input', () => {
    previewIndex = 0;
    refresh();
  });
  let capabilities: PrinterCapabilities | null = null;

  function syncOptions(): void {
    const handling = handlingSelect.value;
    sizeOptions.classList.toggle('hidden', handling !== 'size');
    percentField.classList.toggle('hidden', scaleSelect.value !== 'custom');
    multipleOptions.classList.toggle('hidden', handling !== 'multiple');
    bookletOptions.classList.toggle('hidden', handling !== 'booklet');
    posterOptions.classList.toggle('hidden', handling !== 'poster');
    // A folded sheet has one way up.
    orientationSelect.disabled = busy || handling === 'booklet';
    reverse.input.disabled = busy || handling === 'booklet';
    const sides = duplexSelect.value as Sides;
    const unable =
      sides !== 'manual' &&
      sides !== 'simplex' &&
      capabilities?.duplex === false;
    duplexNote.textContent =
      sides === 'manual'
        ? ds('printManualHint')
        : unable
          ? ds('printNoDuplex')
          : '';
    duplexNote.classList.toggle('hidden', !duplexNote.textContent);
  }

  const hasPaper = (value: string): boolean =>
    [...paperSelect.options].some((option) => option.value === value);

  /** The printer's remembered settings, then what its driver offers. */
  async function usePrinter(): Promise<void> {
    const printer = printerSelect.value;
    const mine = savedFor(printer);
    capabilities = null;
    for (const option of [...paperSelect.options]) {
      if (!(option.value in PAPER_POINTS)) option.remove();
    }
    paperSelect.value =
      mine.paper && hasPaper(mine.paper) ? mine.paper : defaultPaper;
    if (handlingSelect.value !== 'booklet') {
      duplexSelect.value = mine.duplex ?? 'simplex';
    }
    colorSelect.value = mine.color === false ? 'mono' : 'color';
    scaleSelect.value = mine.scale ?? 'fit';
    percentInput.value = String(mine.percent ?? 100);
    collate.input.checked = mine.collate ?? true;
    reverse.input.checked = mine.reverse ?? false;
    backsReverse.input.checked = mine.backsReversed ?? false;
    syncOptions();
    refresh();
    if (!printer || !bridge!.printerCapabilities) return;
    const read = await bridge!.printerCapabilities(printer).catch((e): null => {
      console.warn('[Desktop] Could not ask the printer:', e);
      return null;
    });
    if (!read || printerSelect.value !== printer || !overlay.isConnected) {
      return;
    }
    capabilities = read;
    const named = Object.values(PAPER_POINTS);
    const millimetres = (points: number) => Math.round((points / 72) * 25.4);
    for (const { name, width, height } of read.papers) {
      const short = Math.min(width, height);
      const long = Math.max(width, height);
      const known = named.some(
        ([w, h]) => Math.abs(w - short) < 5 && Math.abs(h - long) < 5
      );
      const value = `p:${short.toFixed(1)}:${long.toFixed(1)}`;
      // Not the ones listed by name, nor sizes main.ts would turn down.
      if (known || hasPaper(value) || short < 72 || long > 5000) continue;
      const option = el(
        'option',
        '',
        `${name} (${millimetres(short)} × ${millimetres(long)} mm)`
      );
      option.value = value;
      paperSelect.append(option);
    }
    if (mine.paper && !busy && hasPaper(mine.paper)) {
      paperSelect.value = mine.paper;
      refresh();
    }
    syncOptions();
  }

  handlingSelect.addEventListener('change', () => {
    // A booklet is folded along its short side.
    if (handlingSelect.value === 'booklet' && duplexSelect.value !== 'manual') {
      duplexSelect.value =
        capabilities?.duplex === false ? 'manual' : 'shortEdge';
    }
  });
  for (const control of [
    subsetSelect,
    reverse.input,
    handlingSelect,
    percentInput,
    perSheetSelect,
    orderSelect,
    border.input,
    bindingSelect,
    posterPercentInput,
    overlapInput,
    cutMarks.input,
    paperSelect,
    orientationSelect,
    scaleSelect,
    colorSelect,
    duplexSelect,
  ]) {
    control.addEventListener('change', () => {
      syncOptions();
      refresh();
    });
  }
  printerSelect.addEventListener('change', () => void usePrinter());
  prevButton.addEventListener('click', () => {
    previewIndex--;
    refresh();
  });
  nextButton.addEventListener('click', () => {
    previewIndex++;
    refresh();
  });
  closeButton.addEventListener('click', () => {
    if (busy) cancelled = true;
    else close();
  });
  cancelButton.addEventListener('click', () => {
    if (busy) {
      cancelled = true;
      status.textContent = ds('printCancelled');
    } else {
      close();
    }
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && !busy) close();
  });
  printButton.addEventListener('click', () => void runPrint(false));
  systemButton.addEventListener('click', () => void runPrint(true));
  refreshPrintersButton.addEventListener('click', () => {
    if (busy) return;
    void (async () => {
      refreshPrintersButton.disabled = true;
      try {
        printers = await bridge!.listPrinters();
        fillPrinterSelect(printerSelect, printers, printerSelect.value);
        if (printers.length > 0 && !settings.contains(printerRow)) {
          noPrintersMsg.replaceWith(printerRow);
          if (canOpenAdvanced) printerRow.after(advancedButton);
        }
        syncPrinterUi();
        void usePrinter();
      } catch (e) {
        console.error('[Desktop] Refresh printers failed:', e);
      } finally {
        refreshPrintersButton.disabled = false;
      }
    })();
  });
  advancedButton.addEventListener('click', () => {
    if (busy || !canOpenAdvanced || !printerSelect.value) return;
    status.classList.remove('text-red-500');
    void bridge!.openPrinterPreferences!(printerSelect.value)
      .then((ok) => {
        if (!ok) {
          status.textContent = ds('printAdvancedFailed');
          status.classList.add('text-red-500');
        }
      })
      .catch((e) => {
        console.error('[Desktop] Open printer preferences failed:', e);
        status.textContent = ds('printAdvancedFailed');
        status.classList.add('text-red-500');
      });
  });
  window.addEventListener('keydown', onKeydown, true);

  document.body.append(overlay);
  syncPrinterUi();
  await usePrinter();
}
