/**
 * Issue #57: tracks deleted or renamed on the server are found so a later step
 * can remove their old files. Detection only: nothing is deleted here.
 */
import { describe, it, expect } from 'vitest';
import { createTestSyncCore } from './sync-core';
import { createApiClient, createMockApiClient } from './sync-api';
import { createMockFileSystem, createMockConverter } from './sync-files';
import type { SyncedTrackRecord } from '../main/database';
import type { ItemType, TrackInfo } from './types';

const config = { serverUrl: 'http://jf', apiKey: 'a'.repeat(32), userId: 'b'.repeat(32) };
const DEST = '/dev';

const record = (
  trackId: string,
  serverPath: string,
  extra: Partial<SyncedTrackRecord> = {},
): SyncedTrackRecord =>
  ({
    trackId,
    itemId: 'al1',
    serverPath,
    destinationPath: `${DEST}/${serverPath.split('/').pop()}`,
    writtenSize: 3,
    ...extra,
  }) as SyncedTrackRecord;

const track = (id: string, path: string, parentItemId = 'al1'): TrackInfo => ({
  id,
  name: id,
  path,
  format: 'mp3',
  parentItemId,
});

interface Setup {
  records: SyncedTrackRecord[];
  tracks: TrackInfo[];
  failed?: string[];
  gone?: string[];
  files?: Record<string, string>;
  items?: [string, ItemType][];
  missing?: string[];
  unreadable?: string;
}

async function find(setup: Setup) {
  const fs = createMockFileSystem();
  for (const rec of setup.records) await fs.writeFile(rec.destinationPath, Buffer.from('abc'));
  for (const [path, body] of Object.entries(setup.files ?? {})) {
    await fs.writeFile(path, Buffer.from(body));
  }
  for (const path of setup.missing ?? []) await fs.unlink(path);
  if (setup.unreadable) {
    await fs.writeFile(setup.unreadable, Buffer.from('#EXTM3U'));
    const read = fs.readFile;
    fs.readFile = async (path) => {
      if (path === setup.unreadable) throw new Error('EIO');
      return read(path);
    };
  }
  const items = setup.items ?? [['al1', 'album']];
  const core = createTestSyncCore(config, {
    api: createMockApiClient({
      getTracksForItems: async () => ({
        tracks: setup.tracks,
        errors: (setup.failed ?? []).map((id) => `Failed to fetch ${id}`),
        failedItems: (setup.failed ?? []).map((itemId) => ({ itemId, error: 'boom' })),
      }),
      isItemGone: async (id: string) => (setup.gone ?? []).includes(id),
    }),
    fs,
    converter: createMockConverter(),
    db: { getSyncedTracksForDevice: () => setup.records },
  });
  const found = await core.findRemovedOnServer(
    items.map(([id]) => id),
    new Map(items),
    DEST,
  );
  return {
    gone: found.gone.map((r) => r.trackId),
    held: found.held.map((h) => [h.folder, h.records.map((r) => r.trackId)]),
  };
}

// t1 is renamed on the server: a new id (t9) in the same folder.
const renamed: Setup = {
  records: [record('t1', '/music/A/one.mp3'), record('t2', '/music/A/two.mp3')],
  tracks: [track('t9', '/music/A/uno.mp3'), track('t2', '/music/A/two.mp3')],
  gone: ['t1'],
};

describe('findRemovedOnServer', () => {
  it('finds the old id of a renamed track', async () => {
    expect(await find(renamed)).toEqual({ gone: ['t1'], held: [] });
  });

  it('gives no candidates for an item that failed to fetch', async () => {
    expect(await find({ ...renamed, failed: ['al1'] })).toEqual({ gone: [], held: [] });
  });

  it('gives nothing for an item with no tracks', async () => {
    expect(await find({ ...renamed, tracks: [] })).toEqual({ gone: [], held: [] });
  });

  it('ignores records of items that are not selected', async () => {
    const records = [record('t1', '/music/A/one.mp3', { itemId: 'other' }), renamed.records[1]];
    expect(await find({ ...renamed, records })).toEqual({ gone: [], held: [] });
  });

  // The record belongs to the playlist; the same track is still in the album.
  it('looks at the union of all items, before deduplication', async () => {
    const result = await find({
      records: [record('t1', '/music/A/one.mp3', { itemId: 'pl1' })],
      tracks: [track('t2', '/music/A/two.mp3', 'pl1'), track('t1', '/music/A/one.mp3', 'al1')],
      gone: ['t1'],
      items: [
        ['pl1', 'playlist'],
        ['al1', 'album'],
      ],
    });
    expect(result).toEqual({ gone: [], held: [] });
  });

  it('keeps a track that left an item but is still on the server', async () => {
    expect(await find({ ...renamed, gone: [] })).toEqual({ gone: [], held: [] });
  });

  it('holds a folder from which the fetch returns nothing', async () => {
    const result = await find({
      records: [record('t1', '/music/B/one.mp3'), record('t2', '/music/B/two.mp3')],
      tracks: [track('t3', '/music/A/three.mp3')],
      gone: ['t1', 't2'],
    });
    expect(result).toEqual({ gone: [], held: [['/music/B', ['t1', 't2']]] });
  });

  it('compares the folders of a Windows server', async () => {
    const result = await find({
      records: [record('t1', 'D:\\Music\\A\\one.mp3', { destinationPath: `${DEST}/one.mp3` })],
      tracks: [track('t9', 'D:\\Music\\A\\uno.mp3')],
      gone: ['t1'],
    });
    expect(result).toEqual({ gone: ['t1'], held: [] });
  });

  it.each([
    ['a modified file', { files: { '/dev/one.mp3': 'changed' } }],
    [
      'a record with no size',
      { records: [record('t1', '/music/A/one.mp3', { writtenSize: null }), renamed.records[1]] },
    ],
    [
      'a file that another record also points at',
      {
        records: [
          renamed.records[0],
          record('t2', '/music/A/two.mp3', { destinationPath: '/dev/ONE.mp3' }),
        ],
      },
    ],
    ['a path listed by a playlist', { files: { '/dev/mix.m3u8': '#EXTM3U\none.mp3\n' } }],
    ['a missing file', { missing: ['/dev/one.mp3'] }],
  ] as [string, Partial<Setup>][])('leaves out %s', async (_name, change) => {
    expect(await find({ ...renamed, ...change })).toEqual({ gone: [], held: [] });
  });

  it('gives nothing when a playlist on the device cannot be read', async () => {
    const result = await find({ ...renamed, unreadable: '/dev/mix.m3u8' });
    expect(result).toEqual({ gone: [], held: [] });
  });
});

describe('isItemGone', () => {
  const api = (status: number) => {
    const fetchFn = async () => new Response('{}', { status });
    return createApiClient({
      baseUrl: 'http://jf',
      apiKey: 'k',
      userId: config.userId,
      fetch: fetchFn as unknown as typeof fetch,
    });
  };

  it.each([
    [404, true],
    [200, false],
    [400, false],
    [401, false],
    [500, false],
  ])('status %i gives %s', async (status, gone) => {
    expect(await api(status).isItemGone('t1')).toBe(gone);
  });
});
