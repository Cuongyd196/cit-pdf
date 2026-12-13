/**
 * Every command of the viewer's ribbon, in one list: the tabs, their
 * toolbars and the "All tools" panel are all made from it. A command acts
 * on the document on screen, through Studio (a tool with options in the
 * drawer), the page grid, or the tool's own page (the document goes along).
 */
import type { DesktopStringKey } from '../strings.js';

export type RibbonTab = 'read' | 'pages' | 'edit' | 'convert' | 'secure';

/**
 * Ctrl+K / File > Find a tool…: dispatched (cancelable) on the document
 * before the shell's own search; the viewer's ribbon cancels it and opens
 * its All tools panel.
 */
export const FIND_TOOL_EVENT = 'cit:find-tool';

export type GridOp =
  | 'rotate-left'
  | 'rotate-right'
  | 'delete'
  | 'extract'
  | 'insert'
  | 'blank'
  | 'select-all'
  | 'clear';

export type CommandAction =
  /** Opens a Studio tool (tools.ts) by id. */
  | { kind: 'studio'; tool: string }
  | { kind: 'grid'; op: GridOp }
  /** Opens a tool's page by slug, with the document. */
  | { kind: 'page'; slug: string };

export interface RibbonCommand {
  id: string;
  tab: RibbonTab;
  /** Phosphor icon name without "ph-"; a page command takes the tool's. */
  icon?: string;
  /** A page command is named after its tool. */
  label?: DesktopStringKey;
  hint?: DesktopStringKey;
  action: CommandAction;
  /**
   * The tool pages this command does in place: the "All tools" panel opens
   * the command's tab for them instead of leaving (and, for a Studio tool,
   * its options; page-grid commands wait for pages to be selected).
   */
  standsFor?: string[];
  /** Caption shared by commands in the same group. */
  group: DesktopStringKey;
}

export const RIBBON_TABS: Array<{ id: RibbonTab; label: DesktopStringKey }> = [
  { id: 'read', label: 'ribbonRead' },
  { id: 'pages', label: 'ribbonPages' },
  { id: 'edit', label: 'ribbonEdit' },
  { id: 'convert', label: 'ribbonConvert' },
  { id: 'secure', label: 'ribbonSecure' },
];

const page = (
  slug: string,
  tab: RibbonTab,
  group: DesktopStringKey
): RibbonCommand => ({
  id: `page:${slug}`,
  tab,
  action: { kind: 'page', slug },
  group,
});

export const RIBBON_COMMANDS: RibbonCommand[] = [
  // Trang: the page grid
  {
    id: 'rotate-left',
    group: 'ribbonArrange',
    tab: 'pages',
    icon: 'arrow-counter-clockwise',
    label: 'gridRotateLeft',
    action: { kind: 'grid', op: 'rotate-left' },
    standsFor: ['rotate-pdf'],
  },
  {
    id: 'rotate-right',
    group: 'ribbonArrange',
    tab: 'pages',
    icon: 'arrow-clockwise',
    label: 'gridRotateRight',
    action: { kind: 'grid', op: 'rotate-right' },
  },
  {
    id: 'delete',
    group: 'ribbonArrange',
    tab: 'pages',
    icon: 'trash',
    label: 'gridDelete',
    action: { kind: 'grid', op: 'delete' },
    standsFor: ['delete-pages', 'organize-pdf'],
  },
  {
    id: 'extract',
    group: 'ribbonInsertExtract',
    tab: 'pages',
    icon: 'export',
    label: 'gridExtract',
    hint: 'gridExtractHint',
    action: { kind: 'grid', op: 'extract' },
    standsFor: ['extract-pages'],
  },
  {
    id: 'insert',
    group: 'ribbonInsertExtract',
    tab: 'pages',
    icon: 'file-plus',
    label: 'gridInsert',
    hint: 'studioInsertHint',
    action: { kind: 'grid', op: 'insert' },
  },
  {
    id: 'blank',
    group: 'ribbonInsertExtract',
    tab: 'pages',
    icon: 'file',
    label: 'gridBlank',
    hint: 'gridBlankHint',
    action: { kind: 'grid', op: 'blank' },
    standsFor: ['add-blank-page'],
  },
  page('split-pdf', 'pages', 'ribbonFiles'),
  page('merge-pdf', 'pages', 'ribbonFiles'),
  {
    id: 'select-all',
    icon: 'selection-all',
    group: 'ribbonSelection',
    tab: 'pages',
    label: 'gridSelectAll',
    action: { kind: 'grid', op: 'select-all' },
  },
  {
    id: 'clear',
    icon: 'selection-slash',
    group: 'ribbonSelection',
    tab: 'pages',
    label: 'gridClear',
    action: { kind: 'grid', op: 'clear' },
  },

  // Sửa
  {
    id: 'edit-text',
    group: 'ribbonContent',
    tab: 'edit',
    icon: 'text-aa',
    label: 'studioEditText',
    hint: 'studioEditTextHint',
    action: { kind: 'studio', tool: 'edit-text' },
    standsFor: ['edit-pdf-text'],
  },
  {
    id: 'edit',
    group: 'ribbonContent',
    tab: 'edit',
    icon: 'pencil-simple-line',
    label: 'studioEdit',
    hint: 'studioEditHint',
    action: { kind: 'studio', tool: 'edit' },
    standsFor: ['edit-pdf'],
  },
  {
    id: 'sign',
    group: 'ribbonContent',
    tab: 'edit',
    icon: 'pen-nib',
    label: 'studioSign',
    hint: 'studioSignHint',
    action: { kind: 'studio', tool: 'sign' },
    standsFor: ['sign-pdf'],
  },
  {
    id: 'watermark',
    group: 'ribbonPageMarks',
    tab: 'edit',
    icon: 'drop-half',
    label: 'studioWatermark',
    hint: 'studioWatermarkHint',
    action: { kind: 'studio', tool: 'watermark' },
    standsFor: ['add-watermark'],
  },
  {
    id: 'page-numbers',
    group: 'ribbonPageMarks',
    tab: 'edit',
    icon: 'list-numbers',
    label: 'studioPageNumbers',
    hint: 'studioPageNumbersHint',
    action: { kind: 'studio', tool: 'page-numbers' },
    standsFor: ['page-numbers'],
  },
  {
    id: 'header-footer',
    group: 'ribbonPageMarks',
    tab: 'edit',
    icon: 'paragraph',
    label: 'studioHeaderFooter',
    hint: 'studioHeaderFooterHint',
    action: { kind: 'studio', tool: 'header-footer' },
    standsFor: ['header-footer'],
  },
  {
    id: 'flatten',
    group: 'ribbonPageMarks',
    tab: 'edit',
    icon: 'stack-simple',
    label: 'studioFlatten',
    hint: 'studioFlattenHint',
    action: { kind: 'studio', tool: 'flatten' },
    standsFor: ['flatten-pdf'],
  },

  // Chuyển đổi
  {
    id: 'to-word',
    group: 'ribbonExport',
    tab: 'convert',
    icon: 'microsoft-word-logo',
    label: 'studioToWord',
    hint: 'studioToWordHint',
    action: { kind: 'studio', tool: 'to-word' },
    standsFor: ['pdf-to-word'],
  },
  {
    id: 'to-text',
    group: 'ribbonExport',
    tab: 'convert',
    icon: 'text-t',
    label: 'studioToText',
    hint: 'studioToTextHint',
    action: { kind: 'studio', tool: 'to-text' },
    standsFor: ['pdf-to-text'],
  },
  {
    id: 'to-excel',
    group: 'ribbonExport',
    tab: 'convert',
    icon: 'microsoft-excel-logo',
    label: 'studioToExcel',
    hint: 'studioToExcelHint',
    action: { kind: 'studio', tool: 'to-excel' },
    standsFor: ['pdf-to-excel'],
  },
  {
    id: 'to-jpg',
    group: 'ribbonExport',
    tab: 'convert',
    icon: 'file-image',
    label: 'studioToJpg',
    hint: 'studioToJpgHint',
    action: { kind: 'studio', tool: 'to-jpg' },
    standsFor: ['pdf-to-jpg'],
  },
  {
    id: 'ocr',
    group: 'ribbonRecognize',
    tab: 'convert',
    icon: 'scan',
    label: 'studioOcr',
    hint: 'studioOcrHint',
    action: { kind: 'studio', tool: 'ocr' },
    standsFor: ['ocr-pdf'],
  },

  // Tối ưu & bảo mật
  {
    id: 'compress',
    group: 'groupOptimize',
    tab: 'secure',
    icon: 'arrows-in',
    label: 'studioCompress',
    hint: 'studioCompressHint',
    action: { kind: 'studio', tool: 'compress' },
    standsFor: ['compress-pdf'],
  },
  {
    id: 'protect',
    group: 'groupSecure',
    tab: 'secure',
    icon: 'lock',
    label: 'studioProtect',
    hint: 'studioProtectHint',
    action: { kind: 'studio', tool: 'protect' },
    standsFor: ['protect-pdf'],
  },
  {
    id: 'unlock',
    group: 'groupSecure',
    tab: 'secure',
    icon: 'lock-open',
    label: 'studioUnlock',
    hint: 'studioUnlockHint',
    action: { kind: 'studio', tool: 'unlock' },
    standsFor: ['unlock-pdf'],
  },
  // Any later change breaks its signature: made on a page of its own, as
  // the last thing done to a file.
  page('digital-sign-pdf', 'secure', 'groupSecure'),
  {
    id: 'to-pdfa',
    group: 'groupOptimize',
    tab: 'secure',
    icon: 'archive',
    label: 'studioToPdfa',
    hint: 'studioToPdfaHint',
    action: { kind: 'studio', tool: 'to-pdfa' },
    standsFor: ['pdf-to-pdfa'],
  },
  {
    id: 'repair',
    group: 'groupOptimize',
    tab: 'secure',
    icon: 'wrench',
    label: 'studioRepair',
    hint: 'studioRepairHint',
    action: { kind: 'studio', tool: 'repair' },
    standsFor: ['repair-pdf'],
  },
];

/** The command that does a tool page's job in place, if one does. */
export function commandStandingFor(slug: string): RibbonCommand | undefined {
  return RIBBON_COMMANDS.find((command) => command.standsFor?.includes(slug));
}
