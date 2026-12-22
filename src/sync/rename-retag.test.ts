/**
 * A track the server renames and retags in the same sync ends as one file, at
 * the new path, with the new tags. Real SyncCore, real folder, real SQLite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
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
import { createTestSyncCore } from './sync-core';
import { createMockApiClient } from './sync-api';
import { createMockConverter, createNodeFileSystem } from './sync-files';
import type { ItemType, SyncConfig, TrackInfo } from './types';

const CONFIG: SyncConfig = {
  serverUrl: 'http://jellyfin.test',
  apiKey: 'k'.repeat(32),
  userId: 'a'.repeat(32),
  serverRootPath: '/media/music/',
};

const audio = (id: string) =>
  Buffer.concat([
    Buffer.from('ID3'),
    Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00]),
    Buffer.alloc(1024),
    Buffer.from(`[audio ${id}]`),
  ]);

let root: string;
let dest: string;
let downloads: string[];

const track = (id: string, file: string, title = file): TrackInfo => ({
  id,
  name: title,
  album: 'Album',
  albumArtist: 'Artist',
  artists: ['Artist'],
  albumId: 'album-1',
  parentItemId: 'album-1',
  path: `/media/music/Artist/Album/${file}.mp3`,
  format: 'mp3',
  size: audio(id).length,
});

function sync(tracks: TrackInfo[], fsOverrides = {}) {
  const converter = createMockConverter();
  // Tags are appended, so a file shows both whose audio it holds and its title
  converter.tagFile = async (input, output, meta) => {
    const from = readFileSync(input);
    const body = from.subarray(0, from.indexOf(']', from.indexOf('[audio ')) + 1);
    writeFileSync(output, Buffer.concat([body, Buffer.from(`[title ${meta.title}]`)]));
    return { success: true };
  };
  const api = createMockApiClient({
    getTracksForItems: async () => ({ tracks, errors: [] }),
    getItem: async (id) => ({ id, name: 'Album', type: 'MusicAlbum' }),
    downloadItemStream: async (id: string) => {
      downloads.push(id);
      const { Readable } = await import('node:stream');
      return Readable.from([audio(id)]);
    },
  });
  const fs = { ...createNodeFileSystem(), ...fsOverrides };
  return createTestSyncCore(CONFIG, { api, fs, converter }).sync({
    itemIds: ['album-1'],
    itemTypes: new Map<string, ItemType>([['album-1', 'album']]),
    destinationPath: dest,
    options: {
      convertToMp3: false,
      embedMetadata: false,
      preserveStructure: true,
      coverArtMode: 'off',
    },
  });
}

async function synced(tracks: TrackInfo[], fsOverrides = {}) {
  const result = await sync(tracks, fsOverrides);
  expect(result.errors, JSON.stringify(result.errors)).toEqual([]);
  downloads = [];
  return result;
}

const at = (file: string) => join(dest, 'Artist', 'Album', file);
const read = (file: string) => readFileSync(at(file), 'latin1');
const files = () => readdirSync(join(dest, 'Artist', 'Album')).sort();
const records = () =>
  Object.fromEntries(
    getSyncedTracksForDevice(dest).map((r) => [
      r.trackId,
      {
        file: relative(dest, r.destinationPath).split(sep).join('/'),
        current: statSync(r.destinationPath).size === r.writtenSize,
      },
    ]),
  );
const record = (file: string) => ({ file: `Artist/Album/${file}`, current: true });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jt-rename-'));
  dest = join(root, 'device');
  h.userData = join(root, 'userdata');
  downloads = [];
  mkdirSync(dest, { recursive: true });
  mkdirSync(h.userData, { recursive: true });
  initDatabase();
});

afterEach(() => {
  closeDatabase();
  const dir = root;
  rmSync(dir, { recursive: true, force: true });
});

describe('sync: a track renamed on the server', () => {
  it('and retagged leaves one file, at the new path, with the new tags', async () => {
    await synced([track('t1', 'Old')]);

    await synced([track('t1', 'New', 'New title')]);

    expect(files()).toEqual(['New.mp3']);
    expect(read('New.mp3')).toContain('[audio t1][title New title]');
    expect(records()).toEqual({ t1: record('New.mp3') });
    expect(downloads).toEqual([]);
  });

  it('takes its .lrc along', async () => {
    await synced([track('t1', 'Old')]);
    writeFileSync(at('Old.lrc'), 'words');

    await synced([track('t1', 'New', 'New title')]);

    expect(files()).toEqual(['New.lrc', 'New.mp3']);
  });

  it('leaves the old file alone when the user changed it', async () => {
    await synced([track('t1', 'Old')]);
    writeFileSync(at('Old.mp3'), 'the user put their own file here');

    await sync([track('t1', 'New', 'New title')]);

    expect(read('Old.mp3')).toBe('the user put their own file here');
  });

  it("leaves a user's file at the new path alone", async () => {
    await synced([track('t1', 'Old')]);
    writeFileSync(at('New.mp3'), 'theirs');

    await sync([track('t1', 'New', 'New title')]);

    expect(read('New.mp3')).toBe('theirs');
    expect(files()).toEqual(['New.mp3', 'Old.mp3']);
  });

  it('downloads it and removes the old file when it cannot be moved', async () => {
    await synced([track('t1', 'Old')]);
    const real = createNodeFileSystem();

    await sync([track('t1', 'New', 'New title')], {
      rename: async (from: string, to: string) => {
        if (from.endsWith('Old.mp3')) throw new Error('EXDEV');
        return real.rename(from, to);
      },
    });

    expect(downloads).toEqual(['t1']);
    expect(files()).toEqual(['New.mp3']);
    expect(records()).toEqual({ t1: record('New.mp3') });
  });

  it('keeps each track with its own audio when two swap names', async () => {
    await synced([track('t1', 'A'), track('t2', 'B')]);

    await synced([track('t1', 'B', 'One'), track('t2', 'A', 'Two')]);

    expect(files()).toEqual(['A.mp3', 'B.mp3']);
    expect(read('B.mp3')).toContain('[audio t1]');
    expect(read('A.mp3')).toContain('[audio t2]');
    expect(records()).toEqual({ t1: record('B.mp3'), t2: record('A.mp3') });
  });

  it.each([
    ['in order', false],
    ['the other way round', true],
  ])('keeps each audio when one takes the name another leaves (%s)', async (_label, reversed) => {
    await synced([track('t1', 'A'), track('t2', 'B')]);
    const next = [track('t1', 'C', 'One'), track('t2', 'A', 'Two')];

    await synced(reversed ? next.reverse() : next);

    expect(files()).toEqual(['A.mp3', 'C.mp3']);
    expect(read('C.mp3')).toContain('[audio t1]');
    expect(read('A.mp3')).toContain('[audio t2]');
    expect(records()).toEqual({ t1: record('C.mp3'), t2: record('A.mp3') });
  });

  it('keeps its own audio when it takes the name of a track that is gone', async () => {
    await synced([track('t1', 'A'), track('t2', 'B')]);

    await synced([track('t1', 'B', 'One')]);

    expect(read('B.mp3')).toContain('[audio t1]');
    expect(files()).toEqual(['B.mp3']);
  });

  it('writes it anew when its format changed too, and removes the old file', async () => {
    await synced([track('t1', 'Old')]);

    await sync([
      { ...track('t1', 'New'), path: '/media/music/Artist/Album/New.ogg', format: 'ogg' },
    ]);

    expect(downloads).toEqual(['t1']);
    expect(files()).toEqual(['New.ogg']);
  });
});
