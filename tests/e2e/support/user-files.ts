import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ALPHA = 'music/Test Artist A/Album Alpha';
const BETA = 'music/Test Artist A/Album Beta';

/**
 * Files the user already had at the destination, by relative path. Some sit
 * exactly where a sync writes, which is what makes them worth seeding.
 */
const USER_FILES: Record<string, string> = {
  // The path a converted Alpha Two would take.
  [`${ALPHA}/02 - Alpha Two.mp3`]: "the user's own Alpha Two",
  // Same base name as a converted track, other format.
  [`${ALPHA}/01 - Alpha One.flac`]: "the user's original Alpha One",
  [`${ALPHA}/03 - Alpha Three.lrc`]: '[00:00.00] my own lyrics\n',
  [`${ALPHA}/.notes`]: 'hidden notes',
  [`${BETA}/cover.jpg`]: "the user's own cover",
  [`${BETA}/notes.txt`]: 'liner notes',
  'Test Playlist.m3u8': '#EXTM3U\nPersonal/mine.mp3\n',
  'Personal/mine.mp3': 'a recording of my own',
};

/** Relative paths of the seeded files, sorted like `listTree`. */
export const userFilePaths: string[] = Object.keys(USER_FILES).sort();

export function seedUserFiles(root: string): void {
  for (const [rel, content] of Object.entries(USER_FILES)) {
    const dir = dirname(join(root, rel));
    // The destination may be a drive root, which Windows refuses to mkdir.
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

/** sha256 of each path, keyed by relative path. A missing file throws. */
export function hashTree(root: string, paths: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    paths.map((rel) => [
      rel,
      createHash('sha256')
        .update(readFileSync(join(root, rel)))
        .digest('hex'),
    ]),
  );
}
