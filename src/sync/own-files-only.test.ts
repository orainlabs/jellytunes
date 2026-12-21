/**
 * JellyTunes only deletes or replaces files it wrote itself.
 *
 * Everything on the destination that JellyTunes did not write belongs to the
 * user. These tests run the real SyncCore against a real temporary folder and
 * a real SQLite database (node:sqlite behind a better-sqlite3 shim, so the
 * real database.ts and its migrations run). Each test seeds the destination
 * with the user's own files, runs one operation, and compares a snapshot of
 * every user file (path + SHA-256) taken before and after.
 *
 * Nothing here touches a real device or any real music: every path lives under
 * os.tmpdir().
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

import { closeDatabase, initDatabase, getSyncedTracksForDevice } from '../main/database';
import { createTestSyncCore, type SyncCore, type SyncDependencies } from './sync-core';
import { createMockApiClient } from './sync-api';
import { createMockConverter, createNodeFileSystem } from './sync-files';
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
): SyncCore {
  const converter = createMockConverter();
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
  }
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

function put(rel: string, content: string | Buffer): string {
  const full = join(dest, ...rel.split('/'));
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
  return rel;
}

/** Every user file in `before` must still exist, byte for byte, in `after`. */
function expectUserFilesUnchanged(before: Map<string, string>, userFiles: string[]) {
  const after = snapshot(dest);
  for (const rel of userFiles) {
    expect(after.get(rel), `user file ${rel} was changed or removed`).toBe(before.get(rel));
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jt-own-files-'));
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

describe('sync: replacing a track in another format', () => {
  it("keeps the user's own file in another format when converting a track", async () => {
    const userFlac = put('Artist/Album/01 Song 1.flac', 'the user ripped this themselves');
    const before = snapshot(dest);

    const result = await runSync(makeCore([track(1)]), { convertToMp3: true });

    expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
    expect(existsSync(join(dest, 'Artist/Album/01 Song 1.mp3'))).toBe(true);
    expectUserFilesUnchanged(before, [userFlac]);
  });

  it('keeps the previous file when the replacement download fails', async () => {
    // First sync copies the FLAC and records it as ours.
    await setupSync(makeCore([track(1)]));
    const flacPath = join(dest, 'Artist/Album/01 Song 1.flac');
    expect(existsSync(flacPath)).toBe(true);
    const before = snapshot(dest);

    const failing = makeCore([track(1)], {
      downloadItemStream: async () => {
        throw new Error('connection reset');
      },
    });
    const result = await runSync(failing, { convertToMp3: true });

    expect(result.success).toBe(false);
    expectUserFilesUnchanged(before, ['Artist/Album/01 Song 1.flac']);
  });

  it('still replaces the previous format of a file it wrote itself', async () => {
    await setupSync(makeCore([track(1)]));
    expect(existsSync(join(dest, 'Artist/Album/01 Song 1.flac'))).toBe(true);

    const result = await runSync(makeCore([track(1)]), { convertToMp3: true });

    expect(result.success).toBe(true);
    expect(existsSync(join(dest, 'Artist/Album/01 Song 1.mp3'))).toBe(true);
    expect(existsSync(join(dest, 'Artist/Album/01 Song 1.flac'))).toBe(false);
  });
});

describe('removeItems: only what a sync recorded', () => {
  const tracks = [track(1), track(2)];

  it('keeps a file the user copied to the same path, and its .lrc', async () => {
    const userAudio = put('Artist/Album/01 Song 1.flac', 'hand-copied');
    const userLrc = put('Artist/Album/01 Song 1.lrc', '[00:01.00] mine');
    const before = snapshot(dest);

    const result = await makeCore(tracks).removeItems(ITEMS.ids, ITEMS.types, dest);

    expect(result.removed).toBe(0);
    expectUserFilesUnchanged(before, [userAudio, userLrc]);
  });

  it('still removes the tracks a sync recorded', async () => {
    await setupSync(makeCore(tracks));
    expect(getSyncedTracksForDevice(dest)).toHaveLength(2);

    const result = await makeCore(tracks).removeItems(ITEMS.ids, ITEMS.types, dest);

    expect(result.removed).toBe(2);
    expect(existsSync(join(dest, 'Artist/Album/01 Song 1.flac'))).toBe(false);
    expect(existsSync(join(dest, 'Artist'))).toBe(false);
  });

  it.each([
    ['an .lrc whose audio file is not part of the sync', 'Artist/Album/Old Demo.lrc'],
    ['a cover.jpg', 'Artist/Album/cover.jpg'],
    ['a hidden file', 'Artist/Album/.my-notes'],
  ])("keeps %s of the user's in an album folder it empties", async (_label, rel) => {
    await setupSync(makeCore(tracks));
    const userFile = put(rel, 'belongs to the user');
    const before = snapshot(dest);

    await makeCore(tracks).removeItems(ITEMS.ids, ITEMS.types, dest);

    expectUserFilesUnchanged(before, [userFile]);
  });

  it('keeps a track another playlist lists, in a multi-disc album, and drops its record only when removed', async () => {
    const disc = (n: number): TrackInfo => ({
      ...track(n),
      path: `/media/music/Artist/Album/CD${n}/0${n} Song ${n}.flac`,
    });
    const multi = [disc(1), disc(2)];
    await setupSync(makeCore(multi));
    writeFileSync(join(dest, 'Mix.m3u8'), '#EXTM3U\nArtist/Album/CD1/01 Song 1.flac\n');
    // The removal core has no configured root, so it detects one from the
    // removed items alone (a deeper one than the sync used).
    const { serverRootPath: _unused, ...noRoot } = CONFIG;
    const result = await makeCore(multi, {}, true, noRoot as typeof CONFIG).removeItems(
      ITEMS.ids,
      ITEMS.types,
      dest,
    );

    expect(existsSync(join(dest, 'Artist/Album/CD1/01 Song 1.flac'))).toBe(true);
    expect(existsSync(join(dest, 'Artist/Album/CD2/02 Song 2.flac'))).toBe(false);
    expect(result.removedTrackIds).toEqual(['t2']);
  });

  it('reports the error and removes nothing when the server cannot be reached', async () => {
    await setupSync(makeCore(tracks));
    const before = snapshot(dest);
    const offline = makeCore(tracks, {
      getTracksForItems: async () => ({ tracks: [], errors: ['connect ECONNREFUSED'] }),
    });

    const result = await offline.removeItems(ITEMS.ids, ITEMS.types, dest);

    expect(result.errors).toHaveLength(1);
    expect(result.removedTrackIds).toEqual([]);
    expectUserFilesUnchanged(before, ['Artist/Album/01 Song 1.flac']);
  });

  it('removes what it can list and reports the item it could not', async () => {
    await setupSync(makeCore(tracks));
    const partial = makeCore(tracks, {
      getTracksForItems: async () => ({ tracks: [tracks[0]], errors: ['item b failed'] }),
    });

    const result = await partial.removeItems(ITEMS.ids, ITEMS.types, dest);

    expect(result.removedTrackIds).toEqual(['t1']);
    expect(result.errors).toHaveLength(1);
    expect(existsSync(join(dest, 'Artist/Album/02 Song 2.flac'))).toBe(true);
  });

  it('reports no removed track ids for files it kept', async () => {
    put('Artist/Album/01 Song 1.flac', 'hand-copied');
    const result = await makeCore(tracks).removeItems(ITEMS.ids, ITEMS.types, dest);
    expect(result.removedTrackIds).toEqual([]);
  });

  it('keeps every track when a playlist on the device cannot be read', async () => {
    await setupSync(makeCore(tracks));
    // A directory named like a playlist: readFile fails on every platform.
    mkdirSync(join(dest, 'Unreadable.m3u8'));
    const before = snapshot(dest);

    const result = await makeCore(tracks).removeItems(ITEMS.ids, ITEMS.types, dest);

    expect(result.removed).toBe(0);
    expectUserFilesUnchanged(before, [
      'Artist/Album/01 Song 1.flac',
      'Artist/Album/02 Song 2.flac',
    ]);
  });
});

describe('sync: switching lyrics to embedded', () => {
  it("keeps a same-named .lrc of the user's in another album", async () => {
    // Our own sync writes sidecar lyrics for the album we sync.
    const lrcCore = (lyrics: string) =>
      makeCore([track(1)], { fetchLyrics: async () => lyrics } as never);
    await setupSync(lrcCore('[00:01.00] ours'), { lyricsMode: 'lrc' });
    // The user has an unrelated album with a file of the same base name.
    const userLrc = put('Other Artist/Other Album/01 Song 1.lrc', '[00:01.00] not ours');
    const before = snapshot(dest);

    await setupSync(lrcCore('[00:01.00] ours'), { lyricsMode: 'embed' });

    expectUserFilesUnchanged(before, [userLrc]);
  });
});
