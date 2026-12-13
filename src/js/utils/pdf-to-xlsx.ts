import { loadPyMuPDFMainThread } from './pymupdf-loader.js';

export const XLSX_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** The document's tables, one sheet each, or null when it has none. */
export async function pdfTablesToXlsx(
  file: File,
  onPage?: (at: number, total: number) => void,
  signal?: AbortSignal
): Promise<{ bytes: Uint8Array; tables: number } | null> {
  const [pymupdf, XLSX] = await Promise.all([
    loadPyMuPDFMainThread(),
    import('xlsx'),
  ]);
  const doc = await pymupdf.open(file);
  const tables: Array<{ page: number; rows: (string | null)[][] }> = [];
  try {
    for (let i = 0; i < doc.pageCount; i++) {
      onPage?.(i + 1, doc.pageCount);
      // The search holds the page up; let it draw the progress first.
      await new Promise((resolve) => setTimeout(resolve));
      signal?.throwIfAborted();
      for (const table of doc.getPage(i).findTables()) {
        tables.push({ page: i + 1, rows: table.rows });
      }
    }
  } finally {
    doc.close();
  }
  if (tables.length === 0) return null;

  const workbook = XLSX.utils.book_new();
  tables.forEach((table, i) => {
    const name =
      tables.length === 1 ? 'Table' : `Table ${i + 1} (Page ${table.page})`;
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet(table.rows),
      name.substring(0, 31)
    );
  });
  const data = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
  return { bytes: new Uint8Array(data), tables: tables.length };
}
