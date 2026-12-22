/**
 * Issue #57: the sync removes the old files of tracks that the server no
 * longer has, only for the ids the user confirmed. Real SyncCore, real files
 * in a temporary folder, real SQLite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
      return (...args: A) => fn(...args);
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
import type { ItemType, TrackInfo } from './types';

const config = {
  serverUrl: 'http://jellyfin.test',
  apiKey: 'k'.repeat(32),
  userId: 'a'.repeat(32),
  serverRootPath: '/media/music/',
};
const MP3 = Buffer.concat([
  Buffer.from('ID3'),
  Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00]),
  Buffer.alloc(1024),
]);

let root: string;
let dest: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jt-removed-'));
  h.userData = root;
  dest = join(root, 'device').replace(/\\/g, '/');
  initDatabase();
});

afterEach(() => {
  closeDatabase();
  rmSync(root, { recursive: true, force: true });
});

const track = (id: string, file: string, parentItemId = 'al1'): TrackInfo => ({
  id,
  name: file,
  album: 'A',
  artists: ['Artist'],
  parentItemId,
  path: `/media/music/${file}.mp3`,
  format: 'mp3',
});

/** The server as the test changes it between syncs. */
let server: TrackInfo[] = [];
let failing = new Set<string>();
let onGoneCheck: () => void = () => {};

const core = () =>
  createTestSyncCore(config, {
    api: createMockApiClient({
      getTracksForItems: async () => ({ tracks: server.map((t) => ({ ...t })), errors: [] }),
      getPlaylistTracks: async () => server.filter((t) => t.parentItemId === 'pl1'),
      getItem: async (id) => ({ id, name: id === 'pl1' ? 'Mix' : 'A', type: 'x' }),
      isItemGone: async (id) => {
        onGoneCheck();
        return !server.some((t) => t.id === id);
      },
      downloadItemStream: async (id) => {
        if (failing.has(id)) throw new Error('boom');
        const { Readable } = await import('node:stream');
        return Readable.from([MP3]);
      },
    }),
    fs: createNodeFileSystem(),
    converter: createMockConverter(),
  });

const ITEMS: [string, ItemType][] = [['al1', 'album']];
const WITH_PLAYLIST: [string, ItemType][] = [...ITEMS, ['pl1', 'playlist']];

const sync = (confirmedRemovals?: string[], items = ITEMS) =>
  core().sync({
    itemIds: items.map(([id]) => id),
    itemTypes: new Map(items),
    destinationPath: dest,
    options: { coverArtMode: 'off', preserveStructure: true, embedMetadata: false },
    confirmedRemovals,
  });

const preview = async (items = ITEMS) => {
  const found = await core().findRemovedOnServer(
    items.map(([id]) => id),
    new Map(items),
    dest,
    { beforeSync: true },
  );
  return {
    gone: found.gone.map((r) => r.trackId),
    held: found.held.map((f) => f.records.map((r) => r.trackId)),
  };
};

const onDevice = (file: string) => existsSync(`${dest}/${file}.mp3`);
const recorded = () =>
  getSyncedTracksForDevice(dest)
    .map((r) => r.trackId)
    .sort();

describe('removing what the server no longer has', () => {
  beforeEach(() => {
    failing = new Set();
    onGoneCheck = () => {};
    server = [track('t1', 'A/one'), track('t2', 'A/two')];
  });

  const renameOne = () => {
    server = [track('t9', 'A/uno'), track('t2', 'A/two')];
  };

  it('removes the old copy of a renamed track once confirmed', async () => {
    await sync();
    expect(onDevice('A/one')).toBe(true);
    renameOne();

    expect(await preview()).toEqual({ gone: ['t1'], held: [] });
    const result = await sync(['t1']);

    expect(result.errors).toEqual([]);
    expect(result.tracksRemoved).toBe(1);
    expect([onDevice('A/one'), onDevice('A/uno'), onDevice('A/two')]).toEqual([false, true, true]);
    expect(recorded()).toEqual(['t2', 't9']);
  });

  it('removes nothing when cancelled while asking the server', async () => {
    await sync();
    renameOne();
    const engine = core();
    onGoneCheck = () => engine.cancel();

    const result = await engine.sync({
      itemIds: ['al1'],
      itemTypes: new Map(ITEMS),
      destinationPath: dest,
      options: { coverArtMode: 'off', preserveStructure: true, embedMetadata: false },
      confirmedRemovals: ['t1'],
    });

    expect(result.tracksRemoved).toBe(0);
    expect(onDevice('A/one')).toBe(true);
  });

  it('removes nothing that was not confirmed', async () => {
    await sync();
    renameOne();

    const result = await sync();

    expect(result.tracksRemoved).toBe(0);
    expect(onDevice('A/one')).toBe(true);
  });

  it('keeps a confirmed track that the server has again', async () => {
    await sync();

    const result = await sync(['t1']);

    expect(result.tracksRemoved).toBe(0);
    expect(onDevice('A/one')).toBe(true);
  });

  it('keeps a confirmed file that changed after the preview', async () => {
    await sync();
    renameOne();
    writeFileSync(`${dest}/A/one.mp3`, 'mine');

    await sync(['t1']);

    expect(readFileSync(`${dest}/A/one.mp3`, 'utf8')).toBe('mine');
  });

  it('removes a held folder only when its tracks are confirmed', async () => {
    server = [track('t1', 'A/one'), track('t2', 'B/two')];
    await sync();
    server = [track('t2', 'B/two')];

    expect(await preview()).toEqual({ gone: [], held: [['t1']] });
    await sync([]);
    expect(onDevice('A/one')).toBe(true);
    await sync(['t1']);

    expect(existsSync(`${dest}/A`)).toBe(false);
    expect(recorded()).toEqual(['t2']);
  });

  it('finds a renamed track of a synced playlist, and removes it after the rewrite', async () => {
    server = [track('t1', 'A/one', 'pl1'), track('t2', 'A/two')];
    await sync(undefined, WITH_PLAYLIST);
    server = [track('t9', 'A/uno', 'pl1'), track('t2', 'A/two')];

    expect(await preview(WITH_PLAYLIST)).toEqual({ gone: ['t1'], held: [] });
    await sync(['t1'], WITH_PLAYLIST);

    expect(onDevice('A/one')).toBe(false);
    expect(readFileSync(`${dest}/Mix.m3u8`, 'utf8')).toContain('A/uno.mp3');
  });

  it('keeps a file that a playlist of the user lists', async () => {
    await sync();
    writeFileSync(`${dest}/mine.m3u8`, '#EXTM3U\nA/one.mp3\n');
    renameOne();

    expect(await preview()).toEqual({ gone: [], held: [] });
    await sync(['t1']);

    expect(onDevice('A/one')).toBe(true);
  });

  it('keeps the old copy when a download in the same folder failed', async () => {
    await sync();
    renameOne();
    failing = new Set(['t9']);

    const result = await sync(['t1']);

    expect(result.tracksRemoved).toBe(0);
    expect(onDevice('A/one')).toBe(true);
  });
});
