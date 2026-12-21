/**
 * A Jellyfin server on Windows returns `D:\Music\Artist\Album\t.flac`. Earlier
 * releases wrote every such track at the destination root; the next sync has to
 * move those copies into their folders without touching anything of the user's.
 *
 * "Earlier release" here is the current engine fed the raw server paths, which
 * is what the API client used to hand it. Real temp folder, real database.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  copyFileSync,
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
// Node's SQLite behind the slice of the better-sqlite3 API database.ts uses.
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
    transaction(fn: () => unknown) {
      return () => {
        this.inner.exec('BEGIN');
        try {
          const result = fn();
          this.inner.exec('COMMIT');
          return result;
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

import {
  closeDatabase,
  initDatabase,
  getSyncedTracksForDevice,
  updateSyncedTrackSizes,
} from '../main/database';
import { createTestSyncCore, type SyncCore } from './sync-core';
import { createMockApiClient, detectServerRootPath, toPosixServerPath } from './sync-api';
import { createMockConverter, createNodeFileSystem } from './sync-files';
import type { ItemType, SyncConfig, TrackInfo } from './types';

const CONFIG: SyncConfig = {
  serverUrl: 'http://jellyfin.test',
  apiKey: 'k'.repeat(32),
  userId: 'a'.repeat(32),
};

let root: string;
let dest: string;

/** Two albums, each with a "01 - Intro" of its own size and content. */
const ALBUMS = ['One', 'Two'] as const;
const SIZES: Record<string, number> = { One: 2000, Two: 3000 };
const audioOf = (album: string): Buffer =>
  Buffer.concat([
    Buffer.from('ID3'),
    Buffer.from([0x03, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x00]),
    Buffer.alloc(SIZES[album] - 14, album),
  ]);

function tracks(ext: 'mp3' | 'flac', asSeenBy: 'old release' | 'this release'): TrackInfo[] {
  return ALBUMS.map((album) => {
    const raw = `D:\\Music\\Artist\\${album}\\01 - Intro.${ext}`;
    return {
      id: album,
      name: 'Intro',
      album,
      albumArtist: 'Artist',
      artists: ['Artist'],
      albumId: `album-${album}`,
      parentItemId: 'list-1',
      path: asSeenBy === 'old release' ? raw : toPosixServerPath(raw),
      format: ext,
      size: SIZES[album],
      trackNumber: 1,
    };
  });
}

const TYPES = new Map<string, ItemType>([['list-1', 'playlist']]);

/** Track ids whose download fails, to stop a sync half way. */
const broken = new Set<string>();

function makeCore(list: TrackInfo[]): SyncCore {
  const converter = createMockConverter();
  converter.convertStreamToMp3WithMeta = converter.convertStreamToMp3 = async (input, output) => {
    copyFileSync(input, output);
    return { success: true };
  };
  const api = createMockApiClient({
    getTracksForItems: async () => ({ tracks: list, errors: [] }),
    getPlaylistTracks: async () => list,
    getItem: async (id) => ({ id, name: 'Mix', type: 'Playlist' }),
    downloadItemStream: async (id) => {
      if (broken.has(id)) throw new Error('unplugged');
      const { Readable } = await import('node:stream');
      return Readable.from([audioOf(id)]);
    },
  });
  return createTestSyncCore(CONFIG, { api, fs: createNodeFileSystem(), converter });
}

const OPTIONS = { embedMetadata: false, preserveStructure: true, coverArtMode: 'off' as const };

async function sync(list: TrackInfo[], convertToMp3: boolean) {
  const result = await makeCore(list).sync({
    itemIds: ['list-1'],
    itemTypes: TYPES,
    destinationPath: dest,
    options: { ...OPTIONS, convertToMp3 },
  });
  expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
  return result;
}

function files(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(dest, full).split(sep).join('/'));
    }
  };
  walk(dest);
  return out.sort();
}

function put(rel: string, content: string): void {
  mkdirSync(join(dest, rel, '..'), { recursive: true });
  writeFileSync(join(dest, rel), content);
}

/**
 * Two syncs of the old state: the first writes one of the two names, the second
 * writes the other over it, and both tracks end with a record of the same file.
 */
async function oldReleaseSyncs(ext: 'mp3' | 'flac', convertToMp3: boolean): Promise<void> {
  await sync(tracks(ext, 'old release'), convertToMp3);
  await sync(tracks(ext, 'old release'), convertToMp3);
  expect(getSyncedTracksForDevice(dest).map((r) => r.destinationPath)).toEqual([
    `${dest}/01 - Intro.mp3`,
    `${dest}/01 - Intro.mp3`,
  ]);
}

const read = (rel: string): Buffer => readFileSync(join(dest, rel));
const IN_FOLDERS = ALBUMS.map((a) => `Music/Artist/${a}/01 - Intro.mp3`);

beforeEach(() => {
  broken.clear();
  root = mkdtempSync(join(tmpdir(), 'jt-winpaths-'));
  dest = join(root, 'device');
  h.userData = join(root, 'userdata');
  mkdirSync(dest, { recursive: true });
  mkdirSync(h.userData, { recursive: true });
  initDatabase();
});

afterEach(() => {
  closeDatabase();
  const dir = root;
  rmSync(dir, { recursive: true, force: true });
});

describe('server on Windows: a clean device', () => {
  it('writes each track in its album folder and lists both in the playlist', async () => {
    await sync(tracks('mp3', 'this release'), false);

    expect(files()).toEqual(['Mix.m3u8', ...IN_FOLDERS]);
    for (const [i, album] of ALBUMS.entries()) {
      expect(read(IN_FOLDERS[i]).equals(audioOf(album))).toBe(true);
      expect(read('Mix.m3u8').toString()).toContain(IN_FOLDERS[i]);
    }
  });
});

describe('server on Windows: library at the drive or share root', () => {
  const rootOf = (...paths: string[]): string =>
    detectServerRootPath(
      paths.map((p, i) => ({ id: `${i}`, name: 'x', format: 'flac', path: toPosixServerPath(p) })),
    );

  it.each([
    ['a drive-root library', ['D:\\Artist\\Album\\t.flac'], 'D:/'],
    ['a share-root library', ['\\\\nas\\share\\Artist\\Album\\t.flac'], '//nas/share/'],
    ['a loose album on a share', ['\\\\nas\\share\\Album\\t.flac'], '//nas/share/'],
    // Mixed depths share the drive: D:/Music/A/B/t stays under Music/, D:/A/B/t under A/.
    ['mixed depths on one drive', ['D:\\Music\\A\\B\\t.flac', 'D:\\A\\B\\t.flac'], 'D:/'],
  ])('takes the drive or share as the root of %s', (_name, paths, expected) => {
    expect(rootOf(...paths)).toBe(expected);
  });

  it('still detects nothing for a shallow POSIX path', () => {
    expect(rootOf('/music/Album/t.flac')).toBe('');
  });
});

describe('server on Windows: a library at the drive root', () => {
  it('writes Artist/Album folders, not a "D_" folder', async () => {
    const atRoot = tracks('mp3', 'this release').map(
      (t) => ({ ...t, path: t.path.replace('D:/Music/', 'D:/') }) as TrackInfo,
    );

    await sync(atRoot, false);

    expect(files()).toEqual(['Artist/One/01 - Intro.mp3', 'Artist/Two/01 - Intro.mp3', 'Mix.m3u8']);
  });
});

describe('server on Windows: a flat copy of a single track', () => {
  it('is moved into its folder without a download', async () => {
    const [one] = tracks('mp3', 'old release');
    await sync([one], false);
    const [moved] = tracks('mp3', 'this release');

    const result = await sync([moved], false);

    expect(files()).toEqual(['Mix.m3u8', IN_FOLDERS[0]]);
    expect(result.tracksMoved).toBe(1);
  });
});

describe.each([
  ['copied as they are', 'mp3' as const, false],
  ['converted to MP3', 'flac' as const, true],
])('server on Windows: flat copies from an older release, %s', (_name, ext, convert) => {
  it('ends with both same-named tracks in their folders and user files unchanged', async () => {
    await oldReleaseSyncs(ext, convert);
    expect(files()).toContain('01 - Intro.mp3');
    put('mine.mp3', 'my own file');

    await sync(tracks(ext, 'this release'), convert);

    for (const [i, album] of ALBUMS.entries()) {
      expect(read(IN_FOLDERS[i]).equals(audioOf(album)), `audio of ${album}`).toBe(true);
    }
    expect(read('mine.mp3').toString()).toBe('my own file');

    // Nothing left to do afterwards.
    const again = await sync(tracks(ext, 'this release'), convert);
    expect(again.tracksCopied).toBe(0);
    expect(
      getSyncedTracksForDevice(dest)
        .map((r) => r.destinationPath)
        .sort(),
    ).toEqual(IN_FOLDERS.map((rel) => `${dest}/${rel}`));
  });

  it("keeps the user's file that sits where a track would move to", async () => {
    await oldReleaseSyncs(ext, convert);
    put(IN_FOLDERS[0], 'my own intro');
    put(IN_FOLDERS[1], 'my other intro');

    const result = await sync(tracks(ext, 'this release'), convert);

    expect(read(IN_FOLDERS[0]).toString()).toBe('my own intro');
    expect(read(IN_FOLDERS[1]).toString()).toBe('my other intro');
    expect(result.tracksKeptExisting).toBe(2);
  });

  it('leaves no stray copy or .lrc of its own at the root', async () => {
    await oldReleaseSyncs(ext, convert);
    const lrc = '[00:01.00] written by a sync';
    put('01 - Intro.lrc', lrc);
    for (const id of ALBUMS) {
      updateSyncedTrackSizes(dest, id, { lrcWrittenSize: Buffer.byteLength(lrc) });
    }

    await sync(tracks(ext, 'this release'), convert);

    expect(files()).toEqual(['Mix.m3u8', ...IN_FOLDERS]);
  });

  it("keeps the user's own file and .lrc under the flat name", async () => {
    await oldReleaseSyncs(ext, convert);
    put('01 - Intro.mp3', 'the user replaced it with their own');
    put('01 - Intro.lrc', 'their own lyrics');

    await sync(tracks(ext, 'this release'), convert);

    expect(read('01 - Intro.mp3').toString()).toBe('the user replaced it with their own');
    expect(read('01 - Intro.lrc').toString()).toBe('their own lyrics');
    expect(files()).toEqual(['01 - Intro.lrc', '01 - Intro.mp3', 'Mix.m3u8', ...IN_FOLDERS]);
  });

  it('removes its flat copy but keeps lyrics the user put beside it', async () => {
    await oldReleaseSyncs(ext, convert);
    put('01 - Intro.lrc', 'their own lyrics');

    await sync(tracks(ext, 'this release'), convert);

    expect(files()).toEqual(['01 - Intro.lrc', 'Mix.m3u8', ...IN_FOLDERS]);
  });

  it('keeps the flat file while a track still could not move', async () => {
    await oldReleaseSyncs(ext, convert);
    put(IN_FOLDERS[0], 'my own intro');
    put(IN_FOLDERS[1], 'my other intro');

    await sync(tracks(ext, 'this release'), convert);

    expect(files()).toContain('01 - Intro.mp3');
  });

  it('keeps the flat file a playlist of the user names', async () => {
    await oldReleaseSyncs(ext, convert);
    put('Mine.m3u8', '#EXTM3U\n01 - Intro.mp3\n');
    for (const id of ALBUMS) updateSyncedTrackSizes(dest, id, { writtenSize: null });

    await sync(tracks(ext, 'this release'), convert);

    expect(files()).toContain('01 - Intro.mp3');
  });

  it.each([
    ['with written sizes', false],
    ['without written sizes (0.7.2)', true],
  ])('gives each folder its own audio after an interrupted sync, %s', async (_name, noSizes) => {
    await oldReleaseSyncs(ext, convert);
    if (noSizes) {
      for (const id of ALBUMS) updateSyncedTrackSizes(dest, id, { writtenSize: null });
    }
    const list = tracks(ext, 'this release');
    // The first track reaches its folder; the second never does.
    broken.add('Two');
    await makeCore(list).sync({
      itemIds: ['list-1'],
      itemTypes: TYPES,
      destinationPath: dest,
      options: { ...OPTIONS, convertToMp3: convert },
    });
    expect(files()).toContain(IN_FOLDERS[0]);
    broken.clear();

    await sync(list, convert);

    for (const [i, album] of ALBUMS.entries()) {
      expect(read(IN_FOLDERS[i]).equals(audioOf(album)), `audio of ${album}`).toBe(true);
    }
    expect(files()).toEqual(['Mix.m3u8', ...IN_FOLDERS]);
  });

  it('does the same when the records have no written sizes (0.7.2)', async () => {
    await oldReleaseSyncs(ext, convert);
    for (const id of ALBUMS) updateSyncedTrackSizes(dest, id, { writtenSize: null });

    await sync(tracks(ext, 'this release'), convert);

    for (const [i, album] of ALBUMS.entries()) {
      expect(read(IN_FOLDERS[i]).equals(audioOf(album)), `audio of ${album}`).toBe(true);
    }
    expect(files()).toEqual(['Mix.m3u8', ...IN_FOLDERS]);
  });

  it('shows the moves in the preview', async () => {
    await oldReleaseSyncs(ext, convert);

    const diff = await makeCore(tracks(ext, 'this release')).analyzeDiff(
      ['list-1'],
      TYPES,
      dest,
      { convertToMp3: convert, bitrate: '192k', coverArtMode: 'off' },
      undefined,
      createNodeFileSystem(),
    );

    expect(diff.totals.pathChanged).toBe(2);
  });
});
