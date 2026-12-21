/**
 * Issue #78: an item the preview could not fetch must not report its synced
 * tracks as removed, and must be listed in itemErrors.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../main/database', () => ({
  getSyncedTracksForDevice: vi.fn(() => []),
  getSyncedTracksForItem: vi.fn(() => [{ trackId: 't1', destinationPath: '/dev/a.mp3' }]),
  getSyncedItems: vi.fn(() => []),
}));

import { createTestSyncCore } from './sync-core';
import { createApiClient } from './sync-api';
import { createMockFileSystem, createMockConverter } from './sync-files';
import type { ItemType, TrackInfo } from './types';

const config = { serverUrl: 'http://jf', apiKey: 'a'.repeat(32), userId: 'b'.repeat(32) };
const options = { coverArtMode: 'embed' as const, bitrate: '192k' as const, convertToMp3: false };
const items: [string, ItemType][] = [
  ['al1', 'album'],
  ['al2', 'album'],
  ['g1', 'genre'],
  ['aa1', 'albumArtist'],
];
const ids = items.map(([id]) => id);

const core = () =>
  createTestSyncCore(config, {
    api: createApiClient({ baseUrl: 'http://jf', apiKey: config.apiKey, userId: config.userId }),
    fs: createMockFileSystem(),
    converter: createMockConverter(),
  });

afterEach(() => vi.unstubAllGlobals());

describe('analyzeDiff with items that fail to fetch', () => {
  it('lists every failed item and reports none of its tracks as removed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 })),
    );

    const diff = await core().analyzeDiff(ids, new Map(items), '/dev', options);

    expect(diff.totals.removed).toBe(0);
    expect(diff.itemErrors?.map((e) => e.itemId).sort()).toEqual([...ids].sort());
  });

  it('does the same for failures of a fetch made by the caller', async () => {
    const loaded: TrackInfo = { id: 't1', name: 'One', path: '/music/a.mp3', format: 'mp3' };

    const diff = await core().analyzeDiff(
      ['al1', 'g1'],
      new Map(items),
      '/dev',
      options,
      new Map([['al1', [loaded]]]),
      undefined,
      [{ itemId: 'g1', error: 'Failed to fetch genre g1: boom' }],
    );

    expect(diff.totals.removed).toBe(0);
    expect(diff.itemErrors?.map((e) => e.itemId)).toEqual(['g1']);
  });

  // Jellyfin 12.4 answers 400 to the track query of an album that no longer exists.
  it('keeps the other albums when one selected album cannot be fetched', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('parentId=al2')) return new Response('gone', { status: 400 });
        const found = url.includes('parentId=al1');
        const Items = found
          ? [{ Id: 't1', Name: 'One', MediaSources: [{ Path: '/music/a.mp3' }] }]
          : [];
        return new Response(JSON.stringify({ Items }), { status: 200 });
      }),
    );
    const api = createApiClient({ baseUrl: 'http://jf', apiKey: 'k', userId: config.userId });

    const result = await api.getTracksForItems(['al1', 'al2'], new Map(items));

    expect(result.tracks.map((t) => [t.id, t.parentItemId])).toEqual([['t1', 'al1']]);
    expect(result.failedItems?.map((f) => f.itemId)).toEqual(['al2']);
  });
});
