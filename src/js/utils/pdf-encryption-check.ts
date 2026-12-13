import { getPDFDocument } from './helpers.js';

const ENCRYPT_KEY = [...'/Encrypt'].map((c) => c.charCodeAt(0));

/**
 * Whether the file mentions encryption at all. The trailer (or the
 * dictionary of the xref stream) is never compressed, so a file without the
 * word is not encrypted; one with it may be.
 */
export function mentionsEncryption(bytes: Uint8Array): boolean {
  let at = bytes.indexOf(ENCRYPT_KEY[0]);
  while (at >= 0) {
    if (ENCRYPT_KEY.every((code, i) => bytes[at + i] === code)) return true;
    at = bytes.indexOf(ENCRYPT_KEY[0], at + 1);
  }
  return false;
}

/** Whether the document opens only with a password. */
export async function needsPassword(bytes: Uint8Array): Promise<boolean> {
  if (!mentionsEncryption(bytes)) return false;
  const task = getPDFDocument({ data: bytes.slice() });
  try {
    return await new Promise<boolean>((resolve) => {
      task.onPassword = () => resolve(true);
      task.promise.then(
        () => resolve(false),
        () => resolve(false)
      );
    });
  } finally {
    void task.destroy().catch(() => {});
  }
}
