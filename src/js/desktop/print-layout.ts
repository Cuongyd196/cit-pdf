/**
 * Which pages go where on the sheets of paper: one a sheet, several a
 * sheet, a booklet, or a page across several sheets. Only arithmetic, in
 * points (1/72 inch) from the sheet's lower-left corner; the print dialog's
 * preview and the PDF that is printed are both made from it.
 */
export interface PageSize {
  width: number;
  height: number;
}

export interface Rect extends PageSize {
  x: number;
  y: number;
}

export interface Placement extends Rect {
  /** 1-based page number. */
  page: number;
  /** Turned a quarter clockwise; width and height are as it lies. */
  turned: boolean;
  /** Only this part of the sheet shows it. */
  clip?: Rect;
  /** Draw a line round it. */
  border?: boolean;
}

export interface Sheet extends PageSize {
  placements: Placement[];
  /** Cut marks: x1, y1, x2, y2. */
  marks: Array<[number, number, number, number]>;
}

export type Handling = 'size' | 'multiple' | 'booklet' | 'poster';
export type Sizing = 'fit' | 'actual' | 'shrink' | 'custom';
export type SheetOrientation = 'auto' | 'portrait' | 'landscape';

export interface LayoutOptions {
  handling: Handling;
  /** Short side, long side. */
  paper: [number, number];
  orientation: SheetOrientation;
  sizing: Sizing;
  /** For the custom sizing and posters. */
  percent: number;
  perSheet: number;
  order: 'rows' | 'columns';
  border: boolean;
  binding: 'left' | 'right';
  overlap: number;
  cutMarks: boolean;
}

/** Posters and the like: more sheets than this is a slip of the hand. */
export const MAX_SHEETS = 5000;

const MARGIN = 14;
const GAP = 8;
const POSTER_MARGIN = 18;

const GRIDS: Record<number, [number, number]> = {
  2: [1, 2],
  4: [2, 2],
  6: [2, 3],
  9: [3, 3],
  16: [4, 4],
};

const isWide = ({ width, height }: PageSize) => width > height;

function sheetSize(options: LayoutOptions, landscape: boolean): PageSize {
  const [short, long] = options.paper;
  return landscape
    ? { width: long, height: short }
    : { width: short, height: long };
}

/** Puts the page in the middle of `cell`, turned when it lies better so. */
function place(
  page: number,
  size: PageSize,
  cell: Rect,
  scaleFor: (fit: number) => number
): Placement {
  const turned = size.width !== size.height && isWide(size) !== isWide(cell);
  const lies = turned ? { width: size.height, height: size.width } : size;
  const scale = scaleFor(
    Math.min(cell.width / lies.width, cell.height / lies.height)
  );
  const width = lies.width * scale;
  const height = lies.height * scale;
  return {
    page,
    turned,
    width,
    height,
    x: cell.x + (cell.width - width) / 2,
    y: cell.y + (cell.height - height) / 2,
  };
}

function oneByOne(
  pages: number[],
  sizeOf: (page: number) => PageSize,
  options: LayoutOptions
): Sheet[] {
  const landscape =
    options.orientation === 'auto'
      ? isWide(sizeOf(pages[0]))
      : options.orientation === 'landscape';
  const paper = sheetSize(options, landscape);
  const scaleFor = (fit: number): number => {
    if (options.sizing === 'fit') return fit;
    if (options.sizing === 'shrink') return Math.min(1, fit);
    return options.sizing === 'custom' ? options.percent / 100 : 1;
  };
  return pages.map((page) => ({
    ...paper,
    placements: [place(page, sizeOf(page), { x: 0, y: 0, ...paper }, scaleFor)],
    marks: [] as Sheet['marks'],
  }));
}

function several(
  pages: number[],
  sizeOf: (page: number) => PageSize,
  options: LayoutOptions
): Sheet[] {
  const [few, many] = GRIDS[options.perSheet] ?? GRIDS[2];
  const first = sizeOf(pages[0]);
  const choices: Array<{ landscape: boolean; cols: number; rows: number }> = [];
  for (const landscape of [false, true]) {
    if (options.orientation !== 'auto') {
      if (landscape !== (options.orientation === 'landscape')) continue;
    }
    choices.push({ landscape, cols: few, rows: many });
    if (few !== many) choices.push({ landscape, cols: many, rows: few });
  }
  const cellOf = ({ landscape, cols, rows }: (typeof choices)[number]) => {
    const paper = sheetSize(options, landscape);
    return {
      width: (paper.width - 2 * MARGIN - (cols - 1) * GAP) / cols,
      height: (paper.height - 2 * MARGIN - (rows - 1) * GAP) / rows,
    };
  };
  // The arrangement that shows the first page largest, upright.
  let best = choices[0];
  let bestScale = 0;
  for (const choice of choices) {
    const cell = cellOf(choice);
    const scale = Math.min(
      cell.width / first.width,
      cell.height / first.height
    );
    if (scale > bestScale + 1e-6) {
      best = choice;
      bestScale = scale;
    }
  }
  const { landscape, cols, rows } = best;
  const paper = sheetSize(options, landscape);
  const cell = cellOf(best);
  const perSheet = cols * rows;
  const sheets: Sheet[] = [];
  for (let at = 0; at < pages.length; at += perSheet) {
    sheets.push({
      ...paper,
      marks: [],
      placements: pages.slice(at, at + perSheet).map((page, i) => {
        const byRows = options.order === 'rows';
        const col = byRows ? i % cols : Math.floor(i / rows);
        const row = byRows ? Math.floor(i / cols) : i % rows;
        return {
          ...place(
            page,
            sizeOf(page),
            {
              ...cell,
              x: MARGIN + col * (cell.width + GAP),
              y:
                paper.height - MARGIN - cell.height - row * (cell.height + GAP),
            },
            (fit) => fit
          ),
          border: options.border,
        };
      }),
    });
  }
  return sheets;
}

/** Sheet sides in the order they print, to fold in the middle. */
function booklet(
  pages: number[],
  sizeOf: (page: number) => PageSize,
  options: LayoutOptions
): Sheet[] {
  const paper = sheetSize(options, true);
  const half = paper.width / 2;
  const count = Math.ceil(pages.length / 4) * 4;
  const sheets: Sheet[] = [];
  for (let side = 0; side < count / 2; side++) {
    let pair = [count - 1 - side, side];
    if (side % 2 === 1) pair.reverse();
    if (options.binding === 'right') pair = [pair[1], pair[0]];
    sheets.push({
      ...paper,
      marks: [],
      placements: pair.flatMap((index, i) => {
        const page = pages[index];
        if (page === undefined) return [];
        const cell = {
          x: i * half + MARGIN,
          y: MARGIN,
          width: half - 2 * MARGIN,
          height: paper.height - 2 * MARGIN,
        };
        return [
          {
            ...place(page, sizeOf(page), cell, (fit) => fit),
            border: options.border,
          },
        ];
      }),
    });
  }
  return sheets;
}

function poster(
  pages: number[],
  sizeOf: (page: number) => PageSize,
  options: LayoutOptions
): Sheet[] {
  const sheets: Sheet[] = [];
  for (const page of pages) {
    const size = sizeOf(page);
    const scale = options.percent / 100;
    const width = size.width * scale;
    const height = size.height * scale;
    const grids = [false, true]
      .filter(
        (landscape) =>
          options.orientation === 'auto' ||
          landscape === (options.orientation === 'landscape')
      )
      .map((landscape) => {
        const paper = sheetSize(options, landscape);
        const tile = {
          width: paper.width - 2 * POSTER_MARGIN,
          height: paper.height - 2 * POSTER_MARGIN,
        };
        const overlap = Math.min(
          options.overlap,
          tile.width / 2,
          tile.height / 2
        );
        const along = (total: number, one: number) =>
          Math.max(1, Math.ceil((total - overlap - 0.01) / (one - overlap)));
        return {
          paper,
          tile,
          overlap,
          cols: along(width, tile.width),
          rows: along(height, tile.height),
        };
      });
    const { paper, tile, overlap, cols, rows } = grids.reduce((a, b) =>
      b.cols * b.rows < a.cols * a.rows ? b : a
    );
    if (sheets.length + cols * rows > MAX_SHEETS) return sheets;
    const clip = { x: POSTER_MARGIN, y: POSTER_MARGIN, ...tile };
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        sheets.push({
          ...paper,
          placements: [
            {
              page,
              turned: false,
              width,
              height,
              x: POSTER_MARGIN - col * (tile.width - overlap),
              y:
                paper.height -
                POSTER_MARGIN -
                height +
                row * (tile.height - overlap),
              clip,
            },
          ],
          marks: options.cutMarks ? cutMarks(clip) : [],
        });
      }
    }
  }
  return sheets;
}

function cutMarks({ x, y, width, height }: Rect): Sheet['marks'] {
  const marks: Sheet['marks'] = [];
  const long = 10;
  const off = 3;
  for (const [cx, dx] of [
    [x, -1],
    [x + width, 1],
  ]) {
    for (const [cy, dy] of [
      [y, -1],
      [y + height, 1],
    ]) {
      marks.push([cx + dx * off, cy, cx + dx * (off + long), cy]);
      marks.push([cx, cy + dy * off, cx, cy + dy * (off + long)]);
    }
  }
  return marks;
}

/** The sheets, in print order. `pages` are 1-based, in print order. */
export function planSheets(
  pages: number[],
  sizeOf: (page: number) => PageSize,
  options: LayoutOptions
): Sheet[] {
  if (pages.length === 0) return [];
  switch (options.handling) {
    case 'multiple':
      return several(pages, sizeOf, options);
    case 'booklet':
      return booklet(pages, sizeOf, options);
    case 'poster':
      return poster(pages, sizeOf, options);
    default:
      return oneByOne(pages, sizeOf, options);
  }
}

export type PageSubset = 'all' | 'odd' | 'even';

/** Odd or even pages only (by page number), and last to first. */
export function arrangePages(
  pages: number[],
  subset: PageSubset,
  reverse: boolean
): number[] {
  const kept = pages.filter(
    (page) => subset === 'all' || (page % 2 === 1) === (subset === 'odd')
  );
  return reverse ? kept.reverse() : kept;
}

/**
 * One side of each sheet for two-sided printing by hand. Null is an empty
 * back, so that as many sheets go through the second time as the first.
 */
export function sidesOf<T>(
  sides: T[],
  which: 'front' | 'back',
  reverse = false
): Array<T | null> {
  const out: Array<T | null> = [];
  for (let i = 0; i < sides.length; i += 2) {
    out.push(which === 'front' ? sides[i] : (sides[i + 1] ?? null));
  }
  return reverse ? out.reverse() : out;
}
