/**
 * Tools Studio applies to the document on screen. Each takes the current
 * bytes and the values of its fields and returns the new bytes; the drawer
 * builds the fields and keeps the history.
 */
import { degrees } from 'pdf-lib';
import { loadPdfDocument } from '../../utils/load-pdf-document.js';
import {
  addPageNumbers,
  addTextWatermark,
  parseDeletePages,
  parsePageRange,
  splitPdf,
  type PageNumberFormat,
  type PageNumberPosition,
} from '../../utils/pdf-operations.js';
import { flattenAnnotations } from '../../utils/flatten-annotations.js';
import { hexToRgb } from '../../utils/helpers.js';
import type { PdfALevel } from '../../utils/ghostscript-loader.js';
import { ds, type DesktopStringKey } from '../strings.js';

export type StudioField =
  | {
      kind: 'select';
      id: string;
      label: DesktopStringKey;
      options: Array<[string, DesktopStringKey]>;
      value: string;
    }
  | {
      kind: 'number';
      id: string;
      label: DesktopStringKey;
      min: number;
      max: number;
      value: number;
      /** Shown only while another field has this value. */
      shownWhen?: { field: string; value: string };
    }
  | {
      kind: 'text';
      id: string;
      label: DesktopStringKey;
      placeholder?: DesktopStringKey;
      value: string;
    }
  | { kind: 'color'; id: string; label: DesktopStringKey; value: string }
  | { kind: 'password'; id: string; label: DesktopStringKey; value: '' }
  | { kind: 'file'; id: string; label: DesktopStringKey; value: '' };

export type StudioValues = Record<string, string>;

export interface StudioContext {
  /** Files picked in the tool's file fields, by field id. */
  files: Record<string, File | undefined>;
  /** Name of the document the tool works on. */
  fileName: string;
  /** Shows how a long piece of work is getting on, beside its fields. */
  progress?: (text: string) => void;
  /** Aborted when the user presses Stop (tools with canStop). */
  signal?: AbortSignal;
}

export interface StudioResult {
  bytes: Uint8Array;
  /** The step's name in the history. */
  label: string;
  /** For a tool that makes a new file: the name offered for it. */
  fileName?: string;
  /** Its media type, when it is not a PDF. */
  type?: string;
  /** Something the user should know about the result, shown with it. */
  note?: string;
}

export interface StudioTool {
  id: string;
  icon: string;
  name: DesktopStringKey;
  hint: DesktopStringKey;
  fields: StudioField[];
  /**
   * Opens an editor over the document instead of a form: the full editor
   * (EmbedPDF), or a tool page in a frame (see embedded-editor.ts). Such a
   * tool has no apply of its own.
   */
  opensEditor?: true | { page: string };
  /** May run for minutes: the drawer offers Stop meanwhile. */
  canStop?: true;
  /** Works on a document that needs a password; the others ask to unlock. */
  takesLocked?: true;
  /**
   * Makes a new file from the document (saved through "Save as") instead of
   * changing it; the document and its history stay as they are.
   */
  makesFile?: true;
  apply(
    bytes: Uint8Array,
    values: StudioValues,
    context: StudioContext
  ): Promise<StudioResult>;
}

/** Characters Windows does not allow in a file name. */
const fileNameSafe = (text: string) => text.replace(/[\\/:*?"<>|]/g, '-');

/** A problem with what the user asked for, shown beside the fields. */
export class StudioInputError extends Error {}

async function save(doc: Awaited<ReturnType<typeof loadPdfDocument>>) {
  return new Uint8Array(await doc.save());
}

function optionLabel(field: StudioField, value: string): string {
  if (field.kind !== 'select') return value;
  const option = field.options.find(([v]) => v === value);
  return option ? ds(option[1]) : value;
}

const rotateAngle: StudioField = {
  kind: 'select',
  id: 'angle',
  label: 'studioAngle',
  options: [
    ['90', 'studioRotateRight'],
    ['180', 'studioRotate180'],
    ['270', 'studioRotateLeft'],
  ],
  value: '90',
};

const pageNumberPosition: StudioField = {
  kind: 'select',
  id: 'position',
  label: 'studioPosition',
  options: [
    ['bottom-center', 'studioBottomCenter'],
    ['bottom-right', 'studioBottomRight'],
    ['bottom-left', 'studioBottomLeft'],
    ['top-center', 'studioTopCenter'],
    ['top-right', 'studioTopRight'],
    ['top-left', 'studioTopLeft'],
  ],
  value: 'bottom-center',
};

/** The 0-based pages asked for, or undefined for all of them. */
function pagesAsked(text: string, total: number): number[] | undefined {
  const asked = text.trim();
  if (!asked) return undefined;
  const pages = parsePageRange(asked, total);
  if (pages.length === 0) {
    throw new StudioInputError(ds('studioPagesInvalid', { n: total }));
  }
  return pages;
}

const pagesField: StudioField = {
  kind: 'text',
  id: 'pages',
  label: 'studioPages',
  placeholder: 'studioPagesAllHint',
  value: '',
};

const headerFooterField = (
  id: string,
  label: DesktopStringKey
): StudioField => ({
  kind: 'text',
  id,
  label,
  placeholder: 'studioHeaderFooterPlaceholder',
  value: '',
});

const asPdfFile = (bytes: Uint8Array, name: string) =>
  new File([bytes as BlobPart], name, { type: 'application/pdf' });

const stemOf = (fileName: string) => fileName.replace(/\.pdf$/i, '');

export const STUDIO_TOOLS: StudioTool[] = [
  {
    id: 'to-word',
    icon: 'microsoft-word-logo',
    name: 'studioToWord',
    hint: 'studioToWordHint',
    makesFile: true,
    fields: [
      {
        kind: 'select',
        id: 'scan',
        label: 'studioScanLabel',
        options: [
          ['ocr', 'studioScanOcr'],
          ['keep', 'studioScanKeep'],
        ],
        value: 'ocr',
      },
    ],
    async apply(bytes, values, { fileName, progress }) {
      progress?.(ds('studioConvertStarting'));
      // Heavy: PyMuPDF and OCR load only when used.
      const [{ loadPyMuPDF }, docx] = await Promise.all([
        import('../../utils/pymupdf-loader.js'),
        import('../../utils/pdf-to-docx.js'),
        import('../../utils/setup-pdf-worker.js'),
      ]);
      let source = new File([bytes as BlobPart], fileName, {
        type: 'application/pdf',
      });
      let recognized = false;
      if (values.scan === 'ocr') {
        const result = await docx.recognizeIfScanned(source, {
          onPage: (at, total) => progress?.(ds('studioOcrPage', { at, total })),
        });
        source = result.file;
        recognized = result.recognized;
      }
      const pymupdf = await loadPyMuPDF();
      const blob = await docx.convertToDocx(
        pymupdf,
        source,
        (writing, at, total) =>
          progress?.(
            ds(writing ? 'studioWordWriting' : 'studioWordReading', {
              at,
              total,
            })
          )
      );
      return {
        bytes: new Uint8Array(await blob.arrayBuffer()),
        label: ds('studioToWord'),
        fileName: `${stemOf(fileName)}.docx`,
        type: docx.DOCX_TYPE,
        note: recognized ? ds('studioOcrNote') : undefined,
      };
    },
  },
  {
    id: 'to-text',
    icon: 'text-t',
    name: 'studioToText',
    hint: 'studioToTextHint',
    makesFile: true,
    fields: [],
    async apply(bytes, _values, { fileName, progress }) {
      progress?.(ds('studioConvertStarting'));
      const { loadPyMuPDF } = await import('../../utils/pymupdf-loader.js');
      const pymupdf = await loadPyMuPDF();
      const text = await pymupdf.pdfToText(
        new Blob([bytes as BlobPart], { type: 'application/pdf' })
      );
      if (!text.trim()) throw new StudioInputError(ds('studioTextEmpty'));
      return {
        // With a BOM, Notepad and Word read Vietnamese as UTF-8.
        bytes: new TextEncoder().encode(`﻿${text}`),
        label: ds('studioToText'),
        fileName: `${stemOf(fileName)}.txt`,
        type: 'text/plain;charset=utf-8',
      };
    },
  },
  {
    id: 'to-excel',
    icon: 'microsoft-excel-logo',
    name: 'studioToExcel',
    hint: 'studioToExcelHint',
    makesFile: true,
    canStop: true,
    fields: [],
    async apply(bytes, _values, { fileName, progress, signal }) {
      progress?.(ds('studioConvertStarting'));
      const { pdfTablesToXlsx, XLSX_TYPE } =
        await import('../../utils/pdf-to-xlsx.js');
      const result = await pdfTablesToXlsx(
        asPdfFile(bytes, fileName),
        (at, total) => progress?.(ds('studioExcelPage', { at, total })),
        signal
      );
      if (!result) throw new StudioInputError(ds('studioExcelNoTables'));
      return {
        bytes: result.bytes,
        label: ds('studioToExcel'),
        fileName: `${stemOf(fileName)}.xlsx`,
        type: XLSX_TYPE,
        note: ds('studioExcelFound', { n: result.tables }),
      };
    },
  },
  {
    id: 'to-jpg',
    icon: 'file-image',
    name: 'studioToJpg',
    hint: 'studioToJpgHint',
    makesFile: true,
    canStop: true,
    fields: [
      pagesField,
      {
        kind: 'select',
        id: 'quality',
        label: 'studioJpgQuality',
        options: [
          ['0.92', 'studioJpgHigh'],
          ['0.8', 'studioJpgMedium'],
          ['0.6', 'studioJpgLow'],
        ],
        value: '0.92',
      },
    ],
    async apply(bytes, values, { fileName, progress, signal }) {
      const [{ pdfToJpgs }, { getPDFDocument }] = await Promise.all([
        import('../../utils/pdf-to-jpgs.js'),
        import('../../utils/helpers.js'),
        import('../../utils/setup-pdf-worker.js'),
      ]);
      const pdf = await getPDFDocument({ data: bytes.slice() }).promise;
      try {
        const { blob, zipped } = await pdfToJpgs(pdf, {
          quality: Number(values.quality) || 0.92,
          pageIndices: pagesAsked(values.pages, pdf.numPages),
          onPage: (at, total) => progress?.(ds('studioJpgPage', { at, total })),
          signal,
        });
        return {
          bytes: new Uint8Array(await blob.arrayBuffer()),
          label: ds('studioToJpg'),
          fileName: `${stemOf(fileName)}${zipped ? ' (JPG).zip' : '.jpg'}`,
          type: zipped ? 'application/zip' : 'image/jpeg',
        };
      } finally {
        void pdf.destroy();
      }
    },
  },
  {
    id: 'ocr',
    icon: 'scan',
    name: 'studioOcr',
    hint: 'studioOcrHint',
    canStop: true,
    fields: [
      {
        kind: 'select',
        id: 'language',
        label: 'studioOcrLanguage',
        options: [
          ['vie', 'studioOcrVie'],
          ['vie+eng', 'studioOcrVieEng'],
          ['eng', 'studioOcrEng'],
        ],
        // Read when the form is made: the app's language is known by then.
        get value() {
          return document.documentElement.lang === 'en' ? 'eng' : 'vie';
        },
      },
      {
        kind: 'select',
        id: 'quality',
        label: 'studioOcrQuality',
        options: [
          ['2', 'studioOcrFast'],
          ['3', 'studioOcrBalanced'],
          ['4', 'studioOcrSharp'],
        ],
        value: '3',
      },
      {
        kind: 'select',
        id: 'existing',
        label: 'studioOcrExisting',
        options: [
          ['skip', 'studioOcrSkip'],
          ['redo', 'studioOcrRedo'],
        ],
        value: 'skip',
      },
      pagesField,
    ],
    async apply(bytes, values, { progress, signal }) {
      progress?.(ds('studioOcrStarting'));
      const [{ performOcr }] = await Promise.all([
        import('../../utils/ocr.js'),
        import('../../utils/setup-pdf-worker.js'),
      ]);
      const pageIndices = values.pages.trim()
        ? pagesAsked(
            values.pages,
            (await loadPdfDocument(bytes)).getPageCount()
          )
        : undefined;
      const result = await performOcr(bytes.slice(), {
        language: values.language,
        resolution: Number(values.quality) || 3,
        binarize: false,
        whitelist: '',
        keepDocument: true,
        pageIndices,
        skipPagesWithText: values.existing !== 'redo',
        signal,
        onProgress: (status) => {
          // Page counts are worth showing; the engine's own states are noise.
          const page = /^Processing page (\d+) of (\d+)/.exec(status);
          if (page) {
            progress?.(ds('studioOcrPage', { at: page[1], total: page[2] }));
          }
        },
      });
      if (result.recognizedPages === 0) {
        throw new StudioInputError(ds('studioOcrNothing'));
      }
      const failed = new Set(
        result.warnings
          .filter((warning) => warning.kind !== 'draw-error')
          .map((warning) => warning.page)
      );
      if (failed.size >= result.recognizedPages) {
        throw new StudioInputError(ds('studioOcrFailed'));
      }
      if (!result.fullText.trim()) {
        throw new StudioInputError(ds('studioOcrNoText'));
      }
      return {
        bytes: result.pdfBytes,
        label: ds('studioOcrStep', { n: result.recognizedPages }),
        note: failed.size
          ? ds('studioOcrSomeFailed', { pages: [...failed].join(', ') })
          : ds('studioOcrDone'),
      };
    },
  },
  {
    id: 'edit',
    icon: 'pencil-simple-line',
    name: 'studioEdit',
    hint: 'studioEditHint',
    fields: [],
    opensEditor: true,
    apply() {
      return Promise.reject(new Error('Edits are made in the editor'));
    },
  },
  {
    id: 'edit-text',
    icon: 'text-aa',
    name: 'studioEditText',
    hint: 'studioEditTextHint',
    fields: [],
    opensEditor: { page: 'edit-pdf-text.html' },
    apply() {
      return Promise.reject(new Error('Edits are made in the text editor'));
    },
  },
  {
    id: 'sign',
    icon: 'pen-nib',
    name: 'studioSign',
    hint: 'studioSignHint',
    fields: [],
    opensEditor: { page: 'sign-pdf.html' },
    apply() {
      return Promise.reject(new Error('Signatures are made on the sign page'));
    },
  },
  {
    id: 'header-footer',
    icon: 'paragraph',
    name: 'studioHeaderFooter',
    hint: 'studioHeaderFooterHint',
    fields: [
      headerFooterField('headerLeft', 'studioTopLeft'),
      headerFooterField('headerCenter', 'studioTopCenter'),
      headerFooterField('headerRight', 'studioTopRight'),
      headerFooterField('footerLeft', 'studioBottomLeft'),
      headerFooterField('footerCenter', 'studioBottomCenter'),
      headerFooterField('footerRight', 'studioBottomRight'),
      {
        kind: 'number',
        id: 'size',
        label: 'studioFontSize',
        min: 6,
        max: 48,
        value: 10,
      },
      { kind: 'color', id: 'color', label: 'studioColor', value: '#000000' },
      pagesField,
    ],
    async apply(bytes, values) {
      const texts = {
        headerLeft: values.headerLeft.trim(),
        headerCenter: values.headerCenter.trim(),
        headerRight: values.headerRight.trim(),
        footerLeft: values.footerLeft.trim(),
        footerCenter: values.footerCenter.trim(),
        footerRight: values.footerRight.trim(),
      };
      if (!Object.values(texts).some(Boolean)) {
        throw new StudioInputError(ds('studioHeaderFooterEmpty'));
      }
      const pageIndices = values.pages.trim()
        ? pagesAsked(
            values.pages,
            (await loadPdfDocument(bytes)).getPageCount()
          )
        : undefined;
      const { addHeaderFooter } = await import('../../utils/header-footer.js');
      return {
        bytes: await addHeaderFooter(bytes, {
          texts,
          fontSize: Number(values.size) || 10,
          color: hexToRgb(values.color),
          pageIndices,
        }),
        label: ds('studioHeaderFooter'),
      };
    },
  },
  {
    id: 'protect',
    icon: 'lock',
    name: 'studioProtect',
    hint: 'studioProtectHint',
    makesFile: true,
    fields: [
      { kind: 'password', id: 'password', label: 'studioPassword', value: '' },
      {
        kind: 'password',
        id: 'again',
        label: 'studioPasswordAgain',
        value: '',
      },
      {
        kind: 'password',
        id: 'owner',
        label: 'studioPasswordOwner',
        value: '',
      },
    ],
    async apply(bytes, values, { fileName }) {
      if (!values.password) {
        throw new StudioInputError(ds('studioPasswordEmpty'));
      }
      if (values.password !== values.again) {
        throw new StudioInputError(ds('studioPasswordDiffers'));
      }
      if (values.owner === values.password) {
        throw new StudioInputError(ds('studioPasswordOwnerSame'));
      }
      const { encryptPdfBytes } = await import('../../utils/encrypt-pdf.js');
      return {
        bytes: await encryptPdfBytes(bytes, values.password, values.owner),
        label: ds('studioProtect'),
        fileName: `${ds('studioProtectName', { name: stemOf(fileName) })}.pdf`,
        note: ds('studioProtectNote'),
      };
    },
  },
  {
    id: 'unlock',
    icon: 'lock-open',
    name: 'studioUnlock',
    hint: 'studioUnlockHint',
    takesLocked: true,
    fields: [
      { kind: 'password', id: 'password', label: 'studioPassword', value: '' },
    ],
    async apply(bytes, values) {
      const { mentionsEncryption } =
        await import('../../utils/pdf-encryption-check.js');
      if (!mentionsEncryption(bytes)) {
        throw new StudioInputError(ds('studioUnlockNotLocked'));
      }
      if (!values.password) {
        throw new StudioInputError(ds('studioPasswordEmpty'));
      }
      const { decryptPdfBytes } = await import('../../utils/pdf-decrypt.js');
      try {
        const result = await decryptPdfBytes(bytes.slice(), values.password);
        return {
          bytes: result.bytes,
          label: ds('studioUnlock'),
          note: ds('studioUnlockNote'),
        };
      } catch (e) {
        console.warn('[Studio] Could not unlock the document:', e);
        throw new StudioInputError(ds('studioUnlockWrong'));
      }
    },
  },
  {
    id: 'to-pdfa',
    icon: 'archive',
    name: 'studioToPdfa',
    hint: 'studioToPdfaHint',
    makesFile: true,
    fields: [
      {
        kind: 'select',
        id: 'level',
        label: 'studioPdfaLevel',
        options: [
          ['PDF/A-2b', 'studioPdfa2'],
          ['PDF/A-1b', 'studioPdfa1'],
          ['PDF/A-3b', 'studioPdfa3'],
        ],
        value: 'PDF/A-2b',
      },
    ],
    async apply(bytes, values, { fileName, progress }) {
      progress?.(ds('studioConvertStarting'));
      const { convertFileToPdfA } =
        await import('../../utils/ghostscript-loader.js');
      const blob = await convertFileToPdfA(
        asPdfFile(bytes, fileName),
        values.level as PdfALevel
      );
      return {
        bytes: new Uint8Array(await blob.arrayBuffer()),
        label: ds('studioToPdfa'),
        fileName: `${stemOf(fileName)}_pdfa.pdf`,
      };
    },
  },
  {
    id: 'repair',
    icon: 'wrench',
    name: 'studioRepair',
    hint: 'studioRepairHint',
    fields: [],
    async apply(bytes, _values, { fileName }) {
      const { repairPdfFile } = await import('../../logic/repair-pdf.js');
      const repaired = await repairPdfFile(asPdfFile(bytes, fileName));
      if (!repaired?.length) throw new StudioInputError(ds('studioFailed'));
      return {
        bytes: new Uint8Array(repaired),
        label: ds('studioRepair'),
        note: ds('studioRepairNote'),
      };
    },
  },
  {
    id: 'rotate',
    icon: 'arrow-clockwise',
    name: 'studioRotate',
    hint: 'studioRotateHint',
    fields: [
      rotateAngle,
      {
        kind: 'text',
        id: 'pages',
        label: 'studioPages',
        placeholder: 'studioPagesAllHint',
        value: '',
      },
    ],
    async apply(bytes, values) {
      const doc = await loadPdfDocument(bytes);
      const total = doc.getPageCount();
      const pages = values.pages.trim()
        ? parsePageRange(values.pages, total)
        : doc.getPageIndices();
      if (pages.length === 0) {
        throw new StudioInputError(ds('studioPagesInvalid', { n: total }));
      }
      const angle = Number(values.angle);
      for (const index of pages) {
        const page = doc.getPage(index);
        page.setRotation(degrees((page.getRotation().angle + angle) % 360));
      }
      const where = values.pages.trim()
        ? ds('studioOnPages', { pages: values.pages.trim() })
        : '';
      return {
        bytes: await save(doc),
        label: `${ds('studioRotate')} ${optionLabel(rotateAngle, values.angle)}${where}`,
      };
    },
  },
  {
    id: 'delete-pages',
    icon: 'trash',
    name: 'studioDelete',
    hint: 'studioDeleteHint',
    fields: [
      {
        kind: 'text',
        id: 'pages',
        label: 'studioPages',
        placeholder: 'studioPagesHint',
        value: '',
      },
    ],
    async apply(bytes, values) {
      const doc = await loadPdfDocument(bytes);
      const total = doc.getPageCount();
      const pages = values.pages.trim()
        ? parseDeletePages(values.pages, total)
        : new Set<number>();
      if (pages.size === 0) {
        throw new StudioInputError(ds('studioPagesInvalid', { n: total }));
      }
      if (pages.size >= total) {
        throw new StudioInputError(ds('studioDeleteAll'));
      }
      for (const page of [...pages].sort((a, b) => b - a)) {
        doc.removePage(page - 1);
      }
      return {
        bytes: await save(doc),
        label: `${ds('studioDelete')} ${values.pages.trim()}`,
      };
    },
  },
  {
    id: 'insert',
    icon: 'file-plus',
    name: 'studioInsert',
    hint: 'studioInsertHint',
    fields: [
      { kind: 'file', id: 'source', label: 'studioInsertFile', value: '' },
      {
        kind: 'select',
        id: 'where',
        label: 'studioInsertWhere',
        options: [
          ['end', 'studioInsertEnd'],
          ['start', 'studioInsertStart'],
          ['after', 'studioInsertAfter'],
        ],
        value: 'end',
      },
      {
        kind: 'number',
        id: 'after',
        label: 'studioInsertAfterPage',
        min: 1,
        max: 9999,
        value: 1,
        shownWhen: { field: 'where', value: 'after' },
      },
    ],
    async apply(bytes, values, { files }) {
      const source = files.source;
      if (!source) throw new StudioInputError(ds('studioInsertNoFile'));
      let added: Awaited<ReturnType<typeof loadPdfDocument>>;
      try {
        added = await loadPdfDocument(
          new Uint8Array(await source.arrayBuffer())
        );
      } catch {
        throw new StudioInputError(
          ds('studioInsertBad', { name: source.name })
        );
      }
      const doc = await loadPdfDocument(bytes);
      const total = doc.getPageCount();
      const at =
        values.where === 'start'
          ? 0
          : values.where === 'after'
            ? Math.min(Math.max(Number(values.after) || 0, 0), total)
            : total;
      const pages = await doc.copyPages(added, added.getPageIndices());
      pages.forEach((page, i) => doc.insertPage(at + i, page));
      const where =
        values.where === 'start'
          ? ds('studioInsertStart')
          : values.where === 'after'
            ? ds('studioInsertAfterN', { n: at })
            : ds('studioInsertEnd');
      return {
        bytes: await save(doc),
        label: ds('studioInsertStep', {
          name: source.name,
          n: pages.length,
          where: where.toLowerCase(),
        }),
      };
    },
  },
  {
    id: 'extract',
    icon: 'export',
    name: 'studioExtract',
    hint: 'studioExtractHint',
    makesFile: true,
    fields: [
      {
        kind: 'text',
        id: 'pages',
        label: 'studioPages',
        placeholder: 'studioPagesHint',
        value: '',
      },
    ],
    async apply(bytes, values, { fileName }) {
      const doc = await loadPdfDocument(bytes);
      const total = doc.getPageCount();
      const asked = values.pages.trim();
      const pages = asked ? parsePageRange(asked, total) : [];
      if (pages.length === 0) {
        throw new StudioInputError(ds('studioPagesInvalid', { n: total }));
      }
      const stem = fileName.replace(/\.pdf$/i, '');
      return {
        bytes: await splitPdf(bytes, pages),
        label: ds('studioExtract'),
        fileName: `${ds('studioExtractName', {
          name: stem,
          pages: fileNameSafe(asked.replace(/\s+/g, '')),
        })}.pdf`,
      };
    },
  },
  {
    id: 'watermark',
    icon: 'drop-half',
    name: 'studioWatermark',
    hint: 'studioWatermarkHint',
    fields: [
      {
        kind: 'text',
        id: 'text',
        label: 'studioWatermarkText',
        placeholder: 'studioWatermarkPlaceholder',
        value: '',
      },
      {
        kind: 'select',
        id: 'layout',
        label: 'studioLayout',
        options: [
          ['center', 'studioLayoutCenter'],
          ['tile', 'studioLayoutTile'],
        ],
        value: 'center',
      },
      {
        kind: 'number',
        id: 'size',
        label: 'studioFontSize',
        min: 8,
        max: 200,
        value: 48,
      },
      {
        kind: 'number',
        id: 'opacity',
        label: 'studioOpacity',
        min: 5,
        max: 100,
        value: 30,
      },
      {
        kind: 'number',
        id: 'angle',
        label: 'studioWatermarkAngle',
        min: -90,
        max: 90,
        value: 45,
      },
      { kind: 'color', id: 'color', label: 'studioColor', value: '#6b7280' },
    ],
    async apply(bytes, values) {
      const text = values.text.trim();
      if (!text) throw new StudioInputError(ds('studioWatermarkEmpty'));
      const result = await addTextWatermark(bytes, {
        text,
        fontSize: Number(values.size) || 48,
        color: hexToRgb(values.color),
        opacity: (Number(values.opacity) || 30) / 100,
        angle: Number(values.angle) || 0,
        tile: values.layout === 'tile',
      });
      return { bytes: result, label: `${ds('studioWatermark')} "${text}"` };
    },
  },
  {
    id: 'page-numbers',
    icon: 'list-numbers',
    name: 'studioPageNumbers',
    hint: 'studioPageNumbersHint',
    fields: [
      pageNumberPosition,
      {
        kind: 'select',
        id: 'format',
        label: 'studioNumberFormat',
        options: [
          ['simple', 'studioFormatSimple'],
          ['page_x_of_y', 'studioFormatOfTotal'],
        ],
        value: 'simple',
      },
      {
        kind: 'number',
        id: 'size',
        label: 'studioFontSize',
        min: 6,
        max: 48,
        value: 11,
      },
      { kind: 'color', id: 'color', label: 'studioColor', value: '#000000' },
    ],
    async apply(bytes, values) {
      const result = await addPageNumbers(bytes, {
        position: values.position as PageNumberPosition,
        format: values.format as PageNumberFormat,
        fontSize: Number(values.size) || 11,
        color: hexToRgb(values.color),
      });
      return {
        bytes: result,
        label: `${ds('studioPageNumbers')} (${optionLabel(pageNumberPosition, values.position).toLowerCase()})`,
      };
    },
  },
  {
    id: 'flatten',
    icon: 'stack-simple',
    name: 'studioFlatten',
    hint: 'studioFlattenHint',
    fields: [],
    async apply(bytes) {
      const doc = await loadPdfDocument(bytes);
      try {
        doc.getForm().flatten();
      } catch (e) {
        console.warn('[Studio] Could not flatten the form:', e);
      }
      try {
        flattenAnnotations(doc);
      } catch (e) {
        console.warn('[Studio] Could not flatten annotations:', e);
      }
      return { bytes: await save(doc), label: ds('studioFlatten') };
    },
  },
  {
    id: 'compress',
    icon: 'arrows-in',
    name: 'studioCompress',
    hint: 'studioCompressHint',
    fields: [
      {
        kind: 'select',
        id: 'level',
        label: 'studioCompressLevel',
        options: [
          ['light', 'studioCompressLight'],
          ['balanced', 'studioCompressBalanced'],
          ['aggressive', 'studioCompressStrong'],
        ],
        value: 'balanced',
      },
      {
        kind: 'select',
        id: 'target',
        label: 'studioCompressTarget',
        options: [
          ['', 'studioTargetNone'],
          ['1', 'studioTarget1'],
          ['2', 'studioTarget2'],
          ['5', 'studioTarget5'],
          ['10', 'studioTarget10'],
          ['custom', 'studioTargetCustom'],
        ],
        value: '',
      },
      {
        kind: 'number',
        id: 'targetCustom',
        label: 'studioTargetCustomMb',
        min: 1,
        max: 500,
        value: 3,
        shownWhen: { field: 'target', value: 'custom' },
      },
      {
        kind: 'select',
        id: 'color',
        label: 'studioCompressColor',
        options: [
          ['keep', 'studioColorKeep'],
          ['gray', 'studioColorGray'],
        ],
        value: 'keep',
      },
      {
        kind: 'select',
        id: 'images',
        label: 'studioCompressText',
        options: [
          ['allow', 'studioTextAllow'],
          ['keep', 'studioTextKeep'],
        ],
        value: 'allow',
      },
    ],
    async apply(bytes, values) {
      const megabytes =
        values.target === 'custom'
          ? parseFloat(values.targetCustom)
          : parseFloat(values.target);
      // MB as file portals count them: 1 MB = 1,000,000 bytes.
      const targetBytes =
        megabytes > 0 ? Math.floor(megabytes * 1000 * 1000) : null;
      const limit = targetBytes === null ? '' : `${megabytes} MB`;
      if (targetBytes !== null && bytes.length <= targetBytes) {
        throw new StudioInputError(ds('studioCompressAlready', { limit }));
      }

      // PyMuPDF is a module downloaded on first use; load it only here.
      const [{ compressToTarget, formatMegabytes }, { getPDFDocument }] =
        await Promise.all([
          import('../../utils/compress-to-target.js'),
          import('../../utils/helpers.js'),
          import('../../utils/setup-pdf-worker.js'),
        ]);
      const result = await compressToTarget(
        new Blob([bytes as BlobPart], { type: 'application/pdf' }),
        {
          level: values.level,
          targetBytes,
          grayscale: values.color === 'gray',
          keepText: values.images === 'keep',
          loadPdf: () => getPDFDocument({ data: bytes.slice() }).promise,
        }
      );
      if (!result) throw new StudioInputError(ds('studioFailed'));
      const out = new Uint8Array(await result.blob.arrayBuffer());
      // Not worth a step when it saves next to nothing.
      if (out.length >= bytes.length * 0.97) {
        throw new StudioInputError(ds('studioCompressNoGain'));
      }
      const notes = [
        result.reachedTarget
          ? ''
          : ds('studioCompressOver', {
              limit,
              size: formatMegabytes(out.length),
            }),
        result.rasterized ? ds('studioCompressImages') : '',
      ].filter(Boolean);
      return {
        bytes: out,
        // In the same units as the limit, so "→ 2.07 MB" compares with it.
        label: `${ds('studioCompress')} ${formatMegabytes(bytes.length)} → ${formatMegabytes(out.length)}`,
        note: notes.join(' ') || undefined,
      };
    },
  },
];
