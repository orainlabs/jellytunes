/**
 * Safe write on the destination.
 *
 * A track is written under a temporary name next to its final path, checked,
 * and only then renamed. A cut write (full disk, failed converter, cancel,
 * unplugged drive) never leaves a partial file under the real name, and never
 * touches the user's own files. Real SyncCore, real temp folder, real SQLite;
 * nothing here touches a real device or real music.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

vi.setConfig({ testTimeout: 30_000 });

const h = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({ app: { getPath: () => h.userData } }));
vi.mock('electron-log', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: log, ...log };
});
// Real SQLite: Node's built-in engine behind the slice of the better-sqlite3
// API that database.ts uses. The native better-sqlite3 build targets Electron's
// ABI and cannot load under plain Node.
vi.mock('better-sqlite3', async () => {
  const { createRequire } = await import('node:module');
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  class Database {
    private inner: InstanceType<typeof DatabaseSync>;
    constructor(file: string) {
      this.inner = new DatabaseSync(file);
    }
    prepare(sql: string) {
      return this.inner.prepare(sql);
    }
    exec(sql: string) {
      this.inner.exec(sql);
    }
    pragma(text: string) {
      const stmt = this.inner.prepare(`PRAGMA ${text}`);
      return text.includes('=') ? [] : stmt.all();
    }
    transaction<A extends unknown[]>(fn: (...args: A) => void) {
      return (...args: A) => {
        this.inner.exec('BEGIN');
        try {
          fn(...args);
          this.inner.exec('COMMIT');
        } catch (error) {
          this.inner.exec('ROLLBACK');
          throw error;
        }
      };
    }
    close() {
      this.inner.close();
    }
  }
  return { default: Database };
});

import { closeDatabase, initDatabase, getSyncedTracksForDevice } from '../main/database';
import { createTestSyncCore, type SyncCore, type SyncDependencies } from './sync-core';
import { createMockApiClient } from './sync-api';
import { isPartFileName, partTempPath } from './part-name';
import { createMockConverter, createNodeFileSystem, moveFileSync } from './sync-files';
import type { ItemType, SyncConfig, TrackInfo } from './types';

const CONFIG: SyncConfig = {
  serverUrl: 'http://jellyfin.test',
  apiKey: 'k'.repeat(32),
  userId: 'a'.repeat(32),
  serverRootPath: '/media/music/',
};

const MP3_BYTES = Buffer.concat([
  Buffer.from('ID3'),
  Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00]),
  Buffer.alloc(1024),
]);

let root: string;
let dest: string;

function track(n: number, ext: 'flac' | 'mp3' = 'flac'): TrackInfo {
  return {
    id: `t${n}`,
    name: `Song ${n}`,
    album: 'Album',
    albumArtist: 'Artist',
    artists: ['Artist'],
    albumId: 'album-1',
    parentItemId: 'album-1',
    path: `/media/music/Artist/Album/0${n} Song ${n}.${ext}`,
    format: ext,
    size: 5000,
    trackNumber: n,
  };
}

function makeCore(
  tracks: TrackInfo[],
  overrides: Partial<SyncDependencies['api']> = {},
  converterCopies = true,
  config: typeof CONFIG = CONFIG,
  converterOverrides: Partial<ReturnType<typeof createMockConverter>> = {},
): SyncCore {
  const converter = { ...createMockConverter() };
  if (converterCopies) {
    // A converter that really produces the output file, so the sync writes to
    // the real destination.
    converter.convertStreamToMp3WithMeta = async (input, output) => {
      copyFileSync(input, output);
      return { success: true };
    };
    converter.convertStreamToMp3 = async (input, output) => {
      copyFileSync(input, output);
      return { success: true };
    };
    if (!converterOverrides.tagFile) {
      converter.tagFile = async (input, output) => {
        if (input !== output) copyFileSync(input, output);
        return { success: true };
      };
    }
  }
  Object.assign(converter, converterOverrides);
  const api = createMockApiClient({
    getTracksForItems: async () => ({ tracks, errors: [] }),
    getItem: async (id) => ({ id, name: 'Album', type: 'MusicAlbum' }),
    downloadItemStream: async () => {
      const { Readable } = await import('node:stream');
      return Readable.from([MP3_BYTES]);
    },
    ...overrides,
  });
  const deps: SyncDependencies = { api, fs: createNodeFileSystem(), converter };
  return createTestSyncCore(config, deps);
}

const ITEMS = { ids: ['album-1'], types: new Map<string, ItemType>([['album-1', 'album']]) };

/** Setup sync: must succeed, or the test says why before asserting anything else. */
async function setupSync(core: SyncCore, options: Record<string, unknown> = {}) {
  const result = await runSync(core, options);
  expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
  return result;
}

function runSync(core: SyncCore, options: Record<string, unknown> = {}) {
  return core.sync({
    itemIds: ITEMS.ids,
    itemTypes: ITEMS.types,
    destinationPath: dest,
    options: {
      convertToMp3: false,
      embedMetadata: false,
      preserveStructure: true,
      coverArtMode: 'off',
      ...options,
    } as never,
  });
}

/** path (relative, forward slashes) -> sha256 for every file under dir. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else {
        const rel = relative(dir, full).split(sep).join('/');
        out.set(rel, createHash('sha256').update(readFileSync(full)).digest('hex'));
      }
    }
  };
  walk(dir);
  return out;
}

function leftovers(dir: string): string[] {
  return [...snapshot(dir).keys()].filter((p) => /\.jtp-/i.test(p));
}

function seedUserFiles(): Map<string, string> {
  mkdirSync(join(dest, 'Other'), { recursive: true });
  writeFileSync(join(dest, 'Other', 'mine.flac'), 'my own recording');
  writeFileSync(join(dest, 'notes.txt'), 'notes');
  return snapshot(dest);
}

function expectUserFilesUnchanged(before: Map<string, string>) {
  const after = snapshot(dest);
  for (const [p, hash] of before) expect(after.get(p), p).toBe(hash);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jt-safewrite-'));
  dest = join(root, 'device');
  mkdirSync(dest, { recursive: true });
  h.userData = join(root, 'userdata');
  mkdirSync(h.userData, { recursive: true });
  initDatabase();
});

afterEach(() => {
  closeDatabase();
  rmSync(root, { recursive: true, force: true });
});

describe('safe write on the destination', () => {
  it('a successful write leaves only the final file, no temporary name behind', async () => {
    const before = seedUserFiles();
    await setupSync(makeCore([track(1, 'mp3')]), { embedMetadata: false });
    expect(existsSync(join(dest, 'Artist', 'Album', '01 Song 1.mp3'))).toBe(true);
    expect(leftovers(dest)).toEqual([]);
    expectUserFilesUnchanged(before);
  });

  it('a converter that cuts out midway leaves no file under the real name', async () => {
    const before = seedUserFiles();
    const core = makeCore([track(1, 'flac')], {}, true, CONFIG, {
      convertStreamToMp3WithMeta: async (_input, output) => {
        writeFileSync(output, MP3_BYTES.subarray(0, 100)); // partial write
        return { success: false, error: 'ffmpeg died' };
      },
    });
    const result = await runSync(core, { convertToMp3: true, embedMetadata: true });
    expect(result.tracksFailed.length).toBe(1);
    expect(existsSync(join(dest, 'Artist', 'Album', '01 Song 1.mp3'))).toBe(false);
    expect(leftovers(dest)).toEqual([]);
    expectUserFilesUnchanged(before);
  });

  it('a full disk while writing the file leaves no partial file and no record', async () => {
    const before = seedUserFiles();
    const nodeFs = createNodeFileSystem();
    const fs = {
      ...nodeFs,
      writeFile: async (p: string, data: Buffer) => {
        writeFileSync(p, data.subarray(0, 100));
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      },
    };
    const converter = createMockConverter();
    const api = createMockApiClient({
      getTracksForItems: async () => ({ tracks: [track(1, 'mp3')], errors: [] }),
      getItem: async (id) => ({ id, name: 'Album', type: 'MusicAlbum' }),
      downloadItemStream: async () => {
        const { Readable } = await import('node:stream');
        return Readable.from([MP3_BYTES]);
      },
    });
    const core = createTestSyncCore(CONFIG, { api, fs, converter });
    const result = await runSync(core, { embedMetadata: false });
    expect(result.tracksFailed.length).toBe(1);
    expect(existsSync(join(dest, 'Artist', 'Album', '01 Song 1.mp3'))).toBe(false);
    expect(leftovers(dest)).toEqual([]);
    expect(getSyncedTracksForDevice(dest)).toEqual([]);
    expectUserFilesUnchanged(before);
  });

  it('a converter that reports success but wrote nothing is a failure, not a file', async () => {
    const core = makeCore([track(1, 'flac')], {}, true, CONFIG, {
      convertStreamToMp3WithMeta: async (_input, output) => {
        writeFileSync(output, '');
        return { success: true };
      },
    });
    const result = await runSync(core, { convertToMp3: true, embedMetadata: true });
    expect(result.tracksFailed.length).toBe(1);
    expect(existsSync(join(dest, 'Artist', 'Album', '01 Song 1.mp3'))).toBe(false);
    expect(leftovers(dest)).toEqual([]);
  });

  it('cancelling during the write leaves no partial file under the real name', async () => {
    const before = seedUserFiles();
    const core: SyncCore = makeCore([track(1, 'flac')], {}, true, CONFIG, {
      convertStreamToMp3WithMeta: async (_input, output) => {
        writeFileSync(output, MP3_BYTES.subarray(0, 100));
        core.cancel();
        return { success: false, error: 'cancelled' };
      },
    });
    await runSync(core, { convertToMp3: true, embedMetadata: true });
    expect(existsSync(join(dest, 'Artist', 'Album', '01 Song 1.mp3'))).toBe(false);
    expect(leftovers(dest)).toEqual([]);
    expectUserFilesUnchanged(before);
  });

  it('a failed rewrite of a file we wrote keeps the earlier file intact', async () => {
    await setupSync(makeCore([track(1, 'mp3')]), { embedMetadata: false });
    const target = join(dest, 'Artist', 'Album', '01 Song 1.mp3');
    const good = readFileSync(target);
    // Changing the bitrate forces a rewrite; this one dies midway.
    const core = makeCore([track(1, 'mp3')], {}, true, CONFIG, {
      convertStreamToMp3WithMeta: async (_input, output) => {
        writeFileSync(output, MP3_BYTES.subarray(0, 100));
        return { success: false, error: 'ffmpeg died' };
      },
    });
    await runSync(core, { convertToMp3: true, embedMetadata: true, bitrate: '128k' });
    expect(readFileSync(target).equals(good)).toBe(true);
    expect(leftovers(dest)).toEqual([]);
  });
});

describe('moving a finished file onto another device', () => {
  // The temp folder and the device are on different devices in the app; here the
  // rename that crosses devices is simulated by making the first rename fail
  // with EXDEV.
  function crossDevice(): { restore: () => void } {
    const realFs = require('fs');
    const real = realFs.renameSync;
    let first = true;
    realFs.renameSync = (a: string, b: string) => {
      if (first) {
        first = false;
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      }
      return real(a, b);
    };
    return { restore: () => (realFs.renameSync = real) };
  }

  it('a copy cut by a full disk leaves the existing file untouched and no partial file', () => {
    const src = join(root, 'src.mp3');
    const target = join(dest, 'song.mp3');
    writeFileSync(src, MP3_BYTES);
    writeFileSync(target, 'earlier good file');

    const realFs = require('fs');
    const realCopy = realFs.copyFileSync;
    const x = crossDevice();
    realFs.copyFileSync = (_from: string, to: string) => {
      writeFileSync(to, MP3_BYTES.subarray(0, 100));
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    };
    try {
      expect(() => moveFileSync(src, target)).toThrow(/ENOSPC/);
    } finally {
      realFs.copyFileSync = realCopy;
      x.restore();
    }
    expect(readFileSync(target, 'utf8')).toBe('earlier good file');
    expect(leftovers(dest)).toEqual([]);
    expect(existsSync(src)).toBe(true);
  });

  it('a whole copy replaces the file and removes the source', () => {
    const src = join(root, 'src.mp3');
    const target = join(dest, 'song.mp3');
    writeFileSync(src, MP3_BYTES);
    writeFileSync(target, 'earlier file');
    const x = crossDevice();
    try {
      moveFileSync(src, target);
    } finally {
      x.restore();
    }
    expect(readFileSync(target).equals(MP3_BYTES)).toBe(true);
    expect(leftovers(dest)).toEqual([]);
    expect(existsSync(src)).toBe(false);
  });
});

describe('temporary names', () => {
  it('stay short: never longer than the real name needs, within the Windows limit', () => {
    const dir = 'C:\\' + 'd'.repeat(230);
    const final = `${dir}\\${'t'.repeat(259 - dir.length - 1 - 4)}.mp3`;
    expect(final.length).toBeLessThanOrEqual(259);
    const temp = partTempPath(final.replace(/\\/g, '/'));
    expect(temp.length).toBeLessThanOrEqual(final.length);
    expect(isPartFileName(temp.split(/[\\/]/).pop()!)).toBe(true);
  });

  it('are recognised only by the exact pattern', () => {
    expect(isPartFileName('.jtp-ab12z.mp3')).toBe(true);
    expect(isPartFileName('.jtp-ab12z.m3u8')).toBe(true);
    expect(isPartFileName('.jtp-ab12.mp3')).toBe(false);
    expect(isPartFileName('.jtp-ab12zz.mp3')).toBe(false);
    expect(isPartFileName('my.jtp-ab12z.mp3')).toBe(false);
    expect(isPartFileName('jtp-ab12z.mp3')).toBe(false);
    expect(isPartFileName('01 Song.mp3')).toBe(false);
  });
});

describe('leftovers of an interrupted run', () => {
  it('are removed before the first write in a folder; similar names of the user are kept', async () => {
    const album = join(dest, 'Artist', 'Album');
    mkdirSync(album, { recursive: true });
    writeFileSync(join(album, '.jtp-ab12z.mp3'), 'cut by an unplugged drive');
    const mine = [
      join(album, '.jtp-ab12.mp3'),
      join(album, 'my.jtp-ab12z.mp3'),
      join(album, '.jtp-notours-at-all.mp3'),
      join(album, 'cover-old.jpg'),
    ];
    for (const f of mine) writeFileSync(f, 'user file ' + f);
    const hashes = mine.map((f) => readFileSync(f, 'utf8'));

    await setupSync(makeCore([track(1, 'mp3')]), { embedMetadata: false });

    expect(existsSync(join(album, '.jtp-ab12z.mp3'))).toBe(false);
    mine.forEach((f, i) => expect(readFileSync(f, 'utf8')).toBe(hashes[i]));
    expect(existsSync(join(album, '01 Song 1.mp3'))).toBe(true);
  });
});

describe('the tagger and the playlist writer', () => {
  it('a tagFile that fails midway leaves no partial file under the real name', async () => {
    const before = seedUserFiles();
    const core = makeCore([track(1, 'flac')], {}, true, CONFIG, {
      tagFile: async (_input, output) => {
        writeFileSync(output, MP3_BYTES.subarray(0, 100));
        return { success: false, error: 'tagger died' };
      },
    });
    const result = await runSync(core, { embedMetadata: true });
    expect(result.tracksFailed.length).toBe(1);
    expect(existsSync(join(dest, 'Artist', 'Album', '01 Song 1.flac'))).toBe(false);
    expect(leftovers(dest)).toEqual([]);
    expectUserFilesUnchanged(before);
  });

  it('a cut rewrite of a playlist we wrote keeps the earlier playlist and leaves no partial file', async () => {
    const PLAYLIST = { ids: ['pl-1'], types: new Map<string, ItemType>([['pl-1', 'playlist']]) };
    const run = (cut: boolean) => {
      const nodeFs = createNodeFileSystem();
      const fs = cut
        ? {
            ...nodeFs,
            writeFile: async (p: string, data: Buffer) => {
              if (p.endsWith('.m3u8')) {
                writeFileSync(p, data.subarray(0, 5));
                throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
              }
              return nodeFs.writeFile(p, data);
            },
          }
        : nodeFs;
      const api = createMockApiClient({
        getTracksForItems: async () => ({ tracks: [track(1, 'mp3')], errors: [] }),
        getItem: async (id) => ({ id, name: 'Mix', type: 'Playlist' }),
        downloadItemStream: async () => {
          const { Readable } = await import('node:stream');
          return Readable.from([MP3_BYTES]);
        },
      });
      return createTestSyncCore(CONFIG, { api, fs, converter: createMockConverter() }).sync({
        itemIds: PLAYLIST.ids,
        itemTypes: PLAYLIST.types,
        destinationPath: dest,
        options: { convertToMp3: false, embedMetadata: false, preserveStructure: true } as never,
      });
    };
    await run(false);
    const playlist = join(dest, 'Mix.m3u8');
    const good = readFileSync(playlist);
    await run(true);
    expect(readFileSync(playlist).equals(good)).toBe(true);
    expect(leftovers(dest)).toEqual([]);
  });
});

describe('two tracks that convert to the same file name in one folder', () => {
  const flac = { ...track(1, 'flac'), id: 'a1' };
  const mp3 = {
    ...track(1, 'mp3'),
    id: 'b1',
    bitrate: 320_000, // above the target, so it is re-encoded too
    path: '/media/music/Artist/Album/01 Song 1.mp3',
  };
  const opts = { convertToMp3: true, embedMetadata: true, bitrate: '128k' };

  // A converter slow enough that both tracks are in flight together.
  let running = 0;
  let maxRunning = 0;
  let calls = 0;
  const slow = {
    convertStreamToMp3WithMeta: async (input: string, output: string) => {
      running++;
      calls++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 100));
      copyFileSync(input, output);
      running--;
      return { success: true };
    },
  };
  beforeEach(() => {
    running = 0;
    maxRunning = 0;
    calls = 0;
  });

  for (const [label, tracks] of [
    ['FLAC first', [flac, mp3]],
    ['MP3 first', [mp3, flac]],
  ] as const) {
    it(`${label}: one file results, written whole, no failure, nothing reported as the user's`, async () => {
      const first = await runSync(makeCore([...tracks], {}, true, CONFIG, slow), opts);
      // The two tracks never convert at the same time.
      expect(maxRunning).toBe(1);
      // The path was written once; the other track left it alone.
      expect(calls).toBe(1);
      expect(first.errors, JSON.stringify(first.errors)).toEqual([]);
      expect(first.tracksFailed).toEqual([]);
      expect(first.tracksKeptExisting ?? 0).toBe(0);
      expect(leftovers(dest)).toEqual([]);
      const album = join(dest, 'Artist', 'Album');
      expect([...snapshot(album).keys()]).toEqual(['01 Song 1.mp3']);
      const after = snapshot(dest);

      // A second sync changes nothing and fails nothing.
      const second = await runSync(makeCore([...tracks], {}, true, CONFIG, slow), opts);
      expect(second.tracksFailed).toEqual([]);
      expect(second.errors).toEqual([]);
      expect(snapshot(dest)).toEqual(after);
    });
  }
});

describe('the sweep and concurrent writers in one folder', () => {
  function slowCore(tracks: TrackInfo[]): SyncCore {
    const nodeFs = createNodeFileSystem();
    const fs = {
      ...nodeFs,
      readdir: async (p: string) => {
        await new Promise((r) => setTimeout(r, 100));
        return nodeFs.readdir(p);
      },
    };
    const converter = createMockConverter();
    converter.convertStreamToMp3WithMeta = async (input, output) => {
      copyFileSync(input, output); // the temporary file exists from here on
      await new Promise((r) => setTimeout(r, 200));
      return { success: true };
    };
    const api = createMockApiClient({
      getTracksForItems: async () => ({ tracks, errors: [] }),
      getItem: async (id) => ({ id, name: 'Album', type: 'MusicAlbum' }),
      downloadItemStream: async () => {
        const { Readable } = await import('node:stream');
        return Readable.from([MP3_BYTES]);
      },
    });
    return createTestSyncCore(CONFIG, { api, fs, converter });
  }

  it('a track never has its temporary file removed by the sweep of its own run', async () => {
    const tracks = [1, 2, 3, 4, 5, 6].map((n) => track(n, 'flac'));
    const result = await runSync(slowCore(tracks), { convertToMp3: true, embedMetadata: true });
    expect(result.tracksFailed).toEqual([]);
    expect(readdirSync(join(dest, 'Artist', 'Album')).length).toBe(6);
    expect(leftovers(dest)).toEqual([]);
  });
});
