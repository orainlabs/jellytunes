/**
 * JellyTunes never overwrites a file it did not write.
 *
 * A file already at a track's path, a .lrc or a cover.jpg that no sync wrote
 * (or that the user changed after a sync wrote it) is the user's: it is kept,
 * counted once in the result, and never recorded as ours.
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
  appendFileSync,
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

import {
  closeDatabase,
  initDatabase,
  getSyncedTracksForDevice,
  recordSyncCompleted,
} from '../main/database';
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
  converterOverrides: Partial<ReturnType<typeof createMockConverter>> = {},
): SyncCore {
  const converter = { ...createMockConverter(), ...converterOverrides };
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

const AUDIO = 'Artist/Album/01 Song 1.flac';
const sizeOf = (rel: string) => statSync(join(dest, ...rel.split('/'))).size;
const recordOf = (n: number) => getSyncedTracksForDevice(dest).find((r) => r.trackId === `t${n}`);
/** The same track after the server changed something that needs a re-download. */
const REBITRATE = { convertToMp3: true, bitrate: '320k' };

describe('sync: a file already at the track path', () => {
  it.each([
    ['a different size', 'the user ripped this themselves'],
    ['the size the server reports', 'x'.repeat(5000)],
  ])("keeps the user's file of %s and does not record it as ours", async (_label, content) => {
    put(AUDIO, content);
    const before = snapshot(dest);

    const result = await runSync(makeCore([track(1)]));

    expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
    expectUserFilesUnchanged(before, [AUDIO]);
    expect(getSyncedTracksForDevice(dest)).toHaveLength(0);
    expect(result.tracksKeptExisting).toBe(1);
  });

  it("keeps the user's file when the track would be converted to it", async () => {
    put('Artist/Album/01 Song 1.mp3', 'the user already has an mp3');
    const before = snapshot(dest);

    const result = await runSync(makeCore([track(1)]), { convertToMp3: true });

    expectUserFilesUnchanged(before, ['Artist/Album/01 Song 1.mp3']);
    expect(getSyncedTracksForDevice(dest)).toHaveLength(0);
    expect(result.tracksKeptExisting).toBe(1);
  });

  it('still rewrites a file it wrote itself when the track needs it', async () => {
    await setupSync(makeCore([track(1)]), { convertToMp3: true });
    expect(recordOf(1)?.writtenSize).toBe(sizeOf('Artist/Album/01 Song 1.mp3'));

    const result = await setupSync(makeCore([track(1)]), REBITRATE);

    expect(result.tracksKeptExisting ?? 0).toBe(0);
    expect(recordOf(1)?.encodedBitrate).toBe('320k');
  });

  it('keeps a file the user changed after a sync wrote it', async () => {
    await setupSync(makeCore([track(1)]), { convertToMp3: true });
    const mp3 = 'Artist/Album/01 Song 1.mp3';
    writeFileSync(join(dest, ...mp3.split('/')), 'the user replaced this with their own copy');
    const before = snapshot(dest);

    const result = await runSync(makeCore([track(1)]), REBITRATE);

    expectUserFilesUnchanged(before, [mp3]);
    expect(result.tracksKeptExisting).toBe(1);
  });

  it('does not retag a file the user changed after a sync wrote it', async () => {
    await setupSync(makeCore([track(1)]));
    writeFileSync(join(dest, ...AUDIO.split('/')), 'the user edited the tags themselves');
    const before = snapshot(dest);
    const retag = vi.fn(async () => ({ success: true }));

    const result = await runSync(
      makeCore([{ ...track(1), name: 'Renamed on the server' }], {}, true, CONFIG, {
        tagFile: retag,
      }),
    );

    expectUserFilesUnchanged(before, [AUDIO]);
    expect(retag).not.toHaveBeenCalled();
    expect(result.tracksKeptExisting).toBe(1);
  });

  it('knows its own file again when the server id of the track changed', async () => {
    await setupSync(makeCore([track(1)]), { convertToMp3: true });

    const result = await setupSync(makeCore([{ ...track(1), id: 't1-new' }]), REBITRATE);

    expect(result.tracksKeptExisting ?? 0).toBe(0);
    expect(getSyncedTracksForDevice(dest).some((r) => r.trackId === 't1-new')).toBe(true);
  });

  it('still treats its file as its own after embedding lyrics and ReplayGain on every sync', async () => {
    const append = (text: string) => async (_i: string, out: string) => {
      appendFileSync(out, text);
      return { success: true };
    };
    const world = () =>
      makeCore(
        [track(1)],
        {
          fetchLyrics: async () => '[00:01.00] words',
          fetchReplayGain: async () => ({ trackGain: '-6 dB', trackPeak: '1.0' }),
        },
        true,
        CONFIG,
        { embedLyrics: append('LYRICS') as never, embedReplayGain: append('RG') as never },
      );
    await setupSync(world(), { lyricsMode: 'embed' });
    expect(recordOf(1)?.writtenSize).toBe(sizeOf(AUDIO));

    // Nothing changed: the skip path edits the file in place again.
    await setupSync(world(), { lyricsMode: 'embed' });
    expect(recordOf(1)?.writtenSize).toBe(sizeOf(AUDIO));

    const third = await setupSync(world(), { lyricsMode: 'embed', ...REBITRATE });
    expect(third.tracksKeptExisting ?? 0).toBe(0);
  });
});

describe('database written from before the size columns', () => {
  it('keeps old records readable and their files still count as ours', async () => {
    await setupSync(makeCore([track(1)]), { convertToMp3: true });
    closeDatabase();
    const { createRequire } = await import('node:module');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const raw = new DatabaseSync(join(h.userData, 'jellytunes.db'));
    for (const column of ['written_size', 'lrc_written_size', 'cover_written_size']) {
      raw.exec(`ALTER TABLE synced_tracks DROP COLUMN ${column}`);
    }
    raw.close();

    initDatabase();

    const old = recordOf(1);
    expect(old).toBeDefined();
    expect(old?.writtenSize).toBeNull();
    expect(old?.lrcWrittenSize).toBeNull();
    expect(old?.coverWrittenSize).toBeNull();

    const result = await setupSync(makeCore([track(1)]), REBITRATE);
    expect(result.tracksKeptExisting ?? 0).toBe(0);
    expect(recordOf(1)?.encodedBitrate).toBe('320k');
    expect(recordOf(1)?.writtenSize).toBe(sizeOf('Artist/Album/01 Song 1.mp3'));
  });
});

describe('lyrics sidecars (.lrc)', () => {
  const LRC = 'Artist/Album/01 Song 1.lrc';
  const withLyrics = (tracks = [track(1)]) =>
    makeCore(tracks, { fetchLyrics: async () => '[00:01.00] from the server' });

  it("does not overwrite a .lrc of the user's when the server has lyrics", async () => {
    put(LRC, '[00:01.00] my own timing');
    const before = snapshot(dest);

    await setupSync(withLyrics(), { lyricsMode: 'lrc' });

    expectUserFilesUnchanged(before, [LRC]);
    expect(recordOf(1)?.lrcWrittenSize).toBeNull();
  });

  it('writes a .lrc where there is none and records its size', async () => {
    await setupSync(withLyrics(), { lyricsMode: 'lrc' });

    expect(recordOf(1)?.lrcWrittenSize).toBe(sizeOf(LRC));
  });

  it('removes the .lrc it wrote when the track is removed, and only that', async () => {
    await setupSync(withLyrics(), { lyricsMode: 'lrc' });
    const other = put('Artist/Album/02 Other.lrc', 'the user has this one');
    const before = snapshot(dest);

    await withLyrics().removeItems(ITEMS.ids, ITEMS.types, dest);

    expect(existsSync(join(dest, ...LRC.split('/')))).toBe(false);
    expectUserFilesUnchanged(before, [other]);
  });

  it('keeps a .lrc the user edited after the sync wrote it', async () => {
    await setupSync(withLyrics(), { lyricsMode: 'lrc' });
    writeFileSync(join(dest, ...LRC.split('/')), '[00:01.00] edited by the user, longer text');
    const before = snapshot(dest);

    await withLyrics().removeItems(ITEMS.ids, ITEMS.types, dest);

    expectUserFilesUnchanged(before, [LRC]);
  });

  it('keeps a user .lrc when the track is removed and the server has no lyrics', async () => {
    await setupSync(makeCore([track(1)]), { lyricsMode: 'lrc' });
    expect(recordOf(1)?.lyricsMode).toBe('lrc');
    const mine = put(LRC, '[00:01.00] mine');
    const before = snapshot(dest);

    await makeCore([track(1)]).removeItems(ITEMS.ids, ITEMS.types, dest);

    expectUserFilesUnchanged(before, [mine]);
  });

  it('keeps a user .lrc when switching lyrics to embedded', async () => {
    await setupSync(makeCore([track(1)]), { lyricsMode: 'lrc' });
    const mine = put(LRC, '[00:01.00] mine');
    const before = snapshot(dest);

    await setupSync(makeCore([track(1)]), { lyricsMode: 'embed' });

    expectUserFilesUnchanged(before, [mine]);
  });

  it('does not move a .lrc over an existing one when a track is renamed', async () => {
    await setupSync(withLyrics(), { lyricsMode: 'lrc' });
    const moved = { ...track(1), path: '/media/music/Artist/Album/01 Renamed.flac' };
    const mine = put('Artist/Album/01 Renamed.lrc', 'already there, the user own');
    const before = snapshot(dest);

    await runSync(withLyrics([moved]), { lyricsMode: 'lrc' });

    expectUserFilesUnchanged(before, [mine]);
  });
});

describe('companion cover (cover.jpg)', () => {
  const COVER = 'Artist/Album/cover.jpg';
  const withCover = () =>
    makeCore([track(1)], {
      getCoverArt: async () =>
        Buffer.concat([
          Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
          Buffer.from('COVER FROM THE SERVER'),
        ]),
    });

  it("does not overwrite a cover.jpg of the user's", async () => {
    put(COVER, 'the user scanned this');
    const before = snapshot(dest);

    await setupSync(withCover(), { coverArtMode: 'companion', embedMetadata: true });

    expectUserFilesUnchanged(before, [COVER]);
    expect(recordOf(1)?.coverWrittenSize).toBeNull();
  });

  it('writes a cover.jpg where there is none, records it and removes it with the album', async () => {
    await setupSync(withCover(), { coverArtMode: 'companion', embedMetadata: true });
    expect(recordOf(1)?.coverWrittenSize).toBe(sizeOf(COVER));

    const removal = await withCover().removeItems(ITEMS.ids, ITEMS.types, dest);
    expect(removal.errors).toEqual([]);

    expect(existsSync(join(dest, ...COVER.split('/')))).toBe(false);
  });

  it('keeps a cover.jpg the user replaced after the sync wrote it', async () => {
    await setupSync(withCover(), { coverArtMode: 'companion', embedMetadata: true });
    writeFileSync(join(dest, ...COVER.split('/')), 'the user picked another cover, bigger');
    const before = snapshot(dest);

    await withCover().removeItems(ITEMS.ids, ITEMS.types, dest);

    expectUserFilesUnchanged(before, [COVER]);
  });

  it('keeps a user cover.jpg when switching away from companion covers', async () => {
    await setupSync(makeCore([track(1)]), { coverArtMode: 'companion', embedMetadata: true });
    const mine = put(COVER, 'the user scanned this');
    const before = snapshot(dest);

    await setupSync(makeCore([track(1)]), { coverArtMode: 'embed' });

    expectUserFilesUnchanged(before, [mine]);
  });
});

describe('playlists (.m3u8)', () => {
  const PLAYLIST = { ids: ['pl-1'], types: new Map<string, ItemType>([['pl-1', 'playlist']]) };
  const playlistCore = () =>
    makeCore([track(1)], { getItem: async (id) => ({ id, name: 'Mix', type: 'Playlist' }) });
  const syncPlaylist = () =>
    playlistCore().sync({
      itemIds: PLAYLIST.ids,
      itemTypes: PLAYLIST.types,
      destinationPath: dest,
      options: { convertToMp3: false, embedMetadata: false, preserveStructure: true } as never,
    });

  it("does not replace a playlist of the user's with the same name", async () => {
    const mine = put('Mix.m3u8', '#EXTM3U\nmy own list.flac\n');
    const before = snapshot(dest);

    await syncPlaylist();

    expectUserFilesUnchanged(before, [mine]);
  });

  it('marks the playlists it writes on the second line and replaces them next time', async () => {
    await syncPlaylist();
    const text = readFileSync(join(dest, 'Mix.m3u8'), 'utf8').split('\n');
    expect(text[0]).toBe('#EXTM3U');
    expect(text[1]).toMatch(/^#JELLYTUNES/);

    writeFileSync(join(dest, 'Mix.m3u8'), text.join('\n') + '#EXTINF:-1,stale\nstale.flac\n');
    await syncPlaylist();

    expect(readFileSync(join(dest, 'Mix.m3u8'), 'utf8')).not.toContain('stale.flac');
  });

  it('still updates a playlist written before the marker existed', async () => {
    // A database from before the marker: the item is recorded, the column is not there.
    recordSyncCompleted(dest, 0, 0, 'success', [{ id: 'pl-1', name: 'Mix', type: 'playlist' }]);
    closeDatabase();
    const { createRequire } = await import('node:module');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const raw = new DatabaseSync(join(h.userData, 'jellytunes.db'));
    raw.exec('ALTER TABLE synced_files DROP COLUMN predates_marker');
    raw.close();
    initDatabase();
    put('Mix.m3u8', '#EXTM3U\n#EXTINF:-1,old\nold.flac\n');

    await syncPlaylist();

    expect(readFileSync(join(dest, 'Mix.m3u8'), 'utf8')).not.toContain('old.flac');
  });

  it("keeps a playlist of the user's on every later sync, once the app has recorded the item", async () => {
    const mine = put('Mix.m3u8', '#EXTM3U\nmy own list.flac\n');
    const before = snapshot(dest);

    await syncPlaylist();
    // What the app does after each sync.
    recordSyncCompleted(dest, 0, 0, 'success', [{ id: 'pl-1', name: 'Mix', type: 'playlist' }]);
    await syncPlaylist();

    expectUserFilesUnchanged(before, [mine]);
  });

  it("keeps a playlist of the user's when the item is removed after the app recorded it", async () => {
    const mine = put('Mix.m3u8', '#EXTM3U\nmy own list.flac\n');
    const before = snapshot(dest);

    await syncPlaylist();
    recordSyncCompleted(dest, 0, 0, 'success', [{ id: 'pl-1', name: 'Mix', type: 'playlist' }]);
    await playlistCore().removeItems(PLAYLIST.ids, PLAYLIST.types, dest);

    expectUserFilesUnchanged(before, [mine]);
  });

  it("does not delete a playlist of the user's when removing an item with the same name", async () => {
    const mine = put('Mix.m3u8', '#EXTM3U\nmy own list.flac\n');
    const before = snapshot(dest);

    await playlistCore().removeItems(PLAYLIST.ids, PLAYLIST.types, dest);

    expectUserFilesUnchanged(before, [mine]);
  });
});

describe('cover art mode across an app restart', () => {
  const restart = () => {
    closeDatabase();
    initDatabase();
  };
  const changes = async (coverArtMode: 'off' | 'embed') => {
    const diff = await makeCore([track(1)]).analyzeDiff(ITEMS.ids, ITEMS.types, dest, {
      coverArtMode,
      bitrate: '192k',
      convertToMp3: false,
    });
    return diff.items.flatMap((item) => item.changes).filter((c) => c.changeType !== 'unchanged');
  };

  it('keeps "off", so the preview reports no cover change', async () => {
    await setupSync(makeCore([track(1)]));
    expect(recordOf(1)?.coverArtMode).toBe('off');

    restart();

    expect(recordOf(1)?.coverArtMode).toBe('off');
    expect(await changes('off')).toEqual([]);
  });

  it('keeps "embed"', async () => {
    await setupSync(makeCore([track(1)]), { coverArtMode: 'embed' });

    restart();

    expect(recordOf(1)?.coverArtMode).toBe('embed');
    expect(await changes('embed')).toEqual([]);
  });

  it('leaves the records the same however many times it starts', async () => {
    await setupSync(makeCore([track(1)]));
    const before = getSyncedTracksForDevice(dest);

    restart();
    restart();

    expect(getSyncedTracksForDevice(dest)).toEqual(before);
  });

  // What an install that was already flipped to "embed" goes through.
  it('retags a record left as "embed" once when the setting is "off"', async () => {
    await setupSync(makeCore([track(1)]), { coverArtMode: 'embed' });
    restart();
    const retag = vi.fn(async () => ({ success: true }));
    const core = () => makeCore([track(1)], {}, true, CONFIG, { tagFile: retag });

    await setupSync(core());
    expect(retag).toHaveBeenCalledTimes(1);
    expect(recordOf(1)?.coverArtMode).toBe('off');

    restart();
    await setupSync(core());
    expect(retag).toHaveBeenCalledTimes(1);
    expect(await changes('off')).toEqual([]);
  });
});

describe('a track whose file the server renamed', () => {
  const NEW_AUDIO = 'Artist/Album/01 Renamed.flac';
  // Only the file name changes: same title and tags.
  const moved: TrackInfo = { ...track(1), path: '/media/music/Artist/Album/01 Renamed.flac' };

  it('is moved, and the old name is gone', async () => {
    await setupSync(makeCore([track(1)]));

    await setupSync(makeCore([moved]));

    expect(existsSync(join(dest, ...AUDIO.split('/')))).toBe(false);
    expect(existsSync(join(dest, ...NEW_AUDIO.split('/')))).toBe(true);
  });

  it.each([
    ['moved', moved],
    ['downloaded again after a retitle', { ...moved, name: 'Renamed' }],
  ])("is never %s over a file of the user's at the new name", async (_label, after) => {
    await setupSync(makeCore([track(1)]));
    const userFile = put(NEW_AUDIO, 'a file of the user with the new name');
    const before = snapshot(dest);

    await runSync(makeCore([after]));

    // Our file under the old name is not deleted either: nothing replaced it.
    expectUserFilesUnchanged(before, [userFile, AUDIO]);
  });
});

describe('folders emptied by a removal', () => {
  const remove = () => makeCore([track(1)]).removeItems(ITEMS.ids, ITEMS.types, dest);

  it('go away together with the files the OS left in them', async () => {
    await setupSync(makeCore([track(1)]));
    put('Artist/Album/.DS_Store', 'finder');
    put('Artist/Album/Thumbs.db', 'explorer');
    put('Artist/desktop.ini', 'explorer');

    await remove();

    expect(existsSync(join(dest, 'Artist'))).toBe(false);
    expect(existsSync(dest)).toBe(true);
  });

  it("stay when they hold a file of the user's, OS files included", async () => {
    await setupSync(makeCore([track(1)]));
    const userFiles = [put('Artist/Album/notes.txt', 'mine'), put('Artist/Album/.DS_Store', 'x')];
    const before = snapshot(dest);

    await remove();

    expect(existsSync(join(dest, ...AUDIO.split('/')))).toBe(false);
    expectUserFilesUnchanged(before, userFiles);
  });
});

describe("a file of the user's that differs from a track only in letter case", () => {
  // One file on Windows and macOS, two on Linux: the user's content must
  // survive a sync and a removal on both kinds of file system.
  it('keeps its content through a sync and a removal', async () => {
    const userFile = put('Artist/Album/01 SONG 1.flac', 'the user wrote this one');
    const before = snapshot(dest);

    await runSync(makeCore([track(1)]));
    expectUserFilesUnchanged(before, [userFile]);

    await makeCore([track(1)]).removeItems(ITEMS.ids, ITEMS.types, dest);
    expectUserFilesUnchanged(before, [userFile]);
  });
});
