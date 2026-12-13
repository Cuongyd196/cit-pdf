import { initializeQpdf } from './helpers.js';

/**
 * Locks a PDF with AES-256. Without an owner password of its own the file
 * has no usage restrictions: whoever opens it may do anything with it.
 */
export async function encryptPdfBytes(
  bytes: Uint8Array,
  userPassword: string,
  ownerPassword = ''
): Promise<Uint8Array> {
  const qpdf = await initializeQpdf();
  const input = '/input.pdf';
  const output = '/output.pdf';
  const args = [
    input,
    '--encrypt',
    userPassword,
    ownerPassword || userPassword,
    '256',
  ];
  if (ownerPassword) {
    args.push(
      '--modify=none',
      '--extract=n',
      '--print=none',
      '--accessibility=n',
      '--annotate=n',
      '--assemble=n',
      '--form=n',
      '--modify-other=n'
    );
  }
  args.push('--', output);

  try {
    qpdf.FS.writeFile(input, bytes);
    try {
      qpdf.callMain(args);
    } catch (e) {
      throw new Error(
        `Encryption failed: ${e instanceof Error ? e.message : 'Unknown error'}`,
        { cause: e }
      );
    }
    const result = qpdf.FS.readFile(output, { encoding: 'binary' });
    if (!result || result.length === 0) {
      throw new Error('Encryption resulted in an empty file.');
    }
    return new Uint8Array(result);
  } finally {
    for (const path of [input, output]) {
      try {
        qpdf.FS.unlink(path);
      } catch {
        // Not written: nothing to clean up.
      }
    }
  }
}
