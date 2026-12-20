/**
 * Temporary names for files being written on the destination.
 *
 * A file is written under `.jtp-<5 chars><ext>` in its own folder and renamed
 * to the real name once it is whole. The name is deliberately short: it must
 * not push a path past the Windows limit that the real name fits under.
 * One helper builds it and one pattern recognises it, so the sweep of
 * leftovers can never match anything else.
 */
import * as path from 'path';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const PART_NAME_RE = /^\.jtp-[a-z0-9]{5}(\.[A-Za-z0-9]{1,8})?$/;

export function partTempPath(finalPath: string): string {
  let id = '';
  for (let i = 0; i < 5; i++) id += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return path.join(path.dirname(finalPath), `.jtp-${id}${path.extname(finalPath)}`);
}

/** True only for a file name this module could have produced. */
export function isPartFileName(name: string): boolean {
  return PART_NAME_RE.test(name);
}
