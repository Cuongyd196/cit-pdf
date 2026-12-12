import {
  concatTransformationMatrix,
  popGraphicsState,
  pushGraphicsState,
  type PDFPage,
} from 'pdf-lib';

/**
 * A page as a viewer shows it: its size, and the matrix from that view
 * (points, y upwards from its bottom left) to the page's own coordinates.
 */
export function shownPage(
  rotate: number,
  view: number[]
): {
  width: number;
  height: number;
  toPage: [number, number, number, number, number, number];
} {
  const [x0, y0, x1, y1] = view;
  const w = x1 - x0;
  const h = y1 - y0;
  switch (((rotate % 360) + 360) % 360) {
    case 90:
      return { width: h, height: w, toPage: [0, 1, -1, 0, x0 + w, y0] };
    case 180:
      return { width: w, height: h, toPage: [-1, 0, 0, -1, x0 + w, y0 + h] };
    case 270:
      return { width: h, height: w, toPage: [0, -1, 1, 0, x0, y0 + h] };
    default:
      return { width: w, height: h, toPage: [1, 0, 0, 1, x0, y0] };
  }
}

/**
 * Draws on a page as it is shown, so what is added stands upright on a page
 * with a /Rotate too. `draw` works from (0, 0), the bottom left corner the
 * reader sees, up to the width and height given.
 */
export function drawAsShown(
  page: PDFPage,
  draw: (width: number, height: number) => void
): void {
  const box = page.getCropBox();
  const { width, height, toPage } = shownPage(page.getRotation().angle, [
    box.x,
    box.y,
    box.x + box.width,
    box.y + box.height,
  ]);
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(...toPage)
  );
  draw(width, height);
  page.pushOperators(popGraphicsState());
}
