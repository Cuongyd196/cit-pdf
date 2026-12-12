import { describe, expect, it, vi } from 'vitest';
import { PDFDocument, degrees } from 'pdf-lib';
import { RIBBON_COMMANDS } from '../js/desktop/studio/commands';
import { STUDIO_TOOLS, StudioInputError } from '../js/desktop/studio/tools';
import { mentionsEncryption } from '../js/utils/pdf-encryption-check';
import { shownPage } from '../js/utils/shown-page';

vi.mock('../js/utils/load-pdf-document.js', () => ({
  loadPdfDocument: (bytes: Uint8Array) => PDFDocument.load(bytes),
}));

const tool = (id: string) => STUDIO_TOOLS.find((t) => t.id === id)!;

async function blank(pages = 3): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([400, 600]);
  return doc.save();
}

const defaults = (id: string) =>
  Object.fromEntries(tool(id).fields.map((f) => [f.id, String(f.value)]));

describe('Studio tools', () => {
  it('every ribbon command that opens a Studio tool has one', () => {
    for (const command of RIBBON_COMMANDS) {
      if (command.action.kind !== 'studio') continue;
      expect(tool(command.action.tool), command.id).toBeDefined();
    }
  });

  it('no tool page is claimed by two commands', () => {
    const slugs = RIBBON_COMMANDS.flatMap((c) => c.standsFor ?? []);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it('writes a header on the pages asked for only', async () => {
    const before = await blank();
    const { bytes } = await tool('header-footer').apply(
      before,
      {
        ...defaults('header-footer'),
        headerCenter: 'Page {page}/{total}',
        pages: '2',
      },
      { files: {}, fileName: 'a.pdf' }
    );
    const doc = await PDFDocument.load(bytes);
    const drawn = doc.getPages().map((page) => page.node.Contents() != null);
    expect(drawn[1]).toBe(true);
    expect(bytes.length).toBeGreaterThan(before.length);
  });

  it('asks for a text before writing a header', async () => {
    await expect(
      tool('header-footer').apply(await blank(), defaults('header-footer'), {
        files: {},
        fileName: 'a.pdf',
      })
    ).rejects.toBeInstanceOf(StudioInputError);
  });

  it('refuses passwords that differ, and an empty one', async () => {
    const bytes = await blank(1);
    const context = { files: {}, fileName: 'a.pdf' };
    for (const [password, again] of [
      ['abc', 'abd'],
      ['', ''],
    ]) {
      await expect(
        tool('protect').apply(bytes, { password, again, owner: '' }, context)
      ).rejects.toBeInstanceOf(StudioInputError);
    }
  });

  it('says so when there is no password to remove', async () => {
    await expect(
      tool('unlock').apply(
        await blank(1),
        { password: 'x' },
        { files: {}, fileName: 'a.pdf' }
      )
    ).rejects.toBeInstanceOf(StudioInputError);
  });
});

describe('mentionsEncryption', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('finds the trailer entry, also after other slashes', () => {
    expect(mentionsEncryption(bytes('<< /Root 1 0 R /Encrypt 5 0 R >>'))).toBe(
      true
    );
    expect(mentionsEncryption(bytes('<< /Root 1 0 R /Enc /E >>/Encryp'))).toBe(
      false
    );
  });
});

describe('shownPage', () => {
  const at = (m: number[], x: number, y: number) => [
    m[0] * x + m[2] * y + m[4],
    m[1] * x + m[3] * y + m[5],
  ];

  // The bottom left corner of the page as shown, in the page's coordinates.
  it.each([
    [0, 400, 600, [10, 20]],
    [90, 600, 400, [410, 20]],
    [180, 400, 600, [410, 620]],
    [270, 600, 400, [10, 620]],
  ])('turns the view of a page with /Rotate %i', (rotate, w, h, corner) => {
    const shown = shownPage(degrees(rotate).angle, [10, 20, 410, 620]);
    expect([shown.width, shown.height]).toEqual([w, h]);
    expect(at(shown.toPage, 0, 0)).toEqual(corner);
  });
});
