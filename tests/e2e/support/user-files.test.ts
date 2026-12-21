import type * as fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashTree, seedUserFiles, userFilePaths } from './user-files';

const drive = vi.hoisted(() => ({ root: '' }));

// Windows refuses mkdir on a drive root with EPERM, even with `recursive`.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof fs>();
  return {
    ...real,
    mkdirSync: (path: string, options?: fs.MakeDirectoryOptions) => {
      if (path === drive.root) {
        throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${path}'`), {
          code: 'EPERM',
        });
      }
      return real.mkdirSync(path, options);
    },
  };
});

describe('seedUserFiles', () => {
  afterEach(() => {
    if (drive.root) rmSync(drive.root, { recursive: true, force: true });
  });

  it('seeds a destination whose root cannot be passed to mkdir', () => {
    drive.root = mkdtempSync(join(tmpdir(), 'jt-user-files-'));

    seedUserFiles(drive.root);

    expect(Object.keys(hashTree(drive.root, userFilePaths))).toEqual(userFilePaths);
  });
});
