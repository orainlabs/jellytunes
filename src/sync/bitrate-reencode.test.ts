/**
 * #71: a change of MP3 bitrate (or of conversion on/off) writes the affected
 * tracks again from the server's source.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createMockConverter, createMockFileSystem } from './sync-files';
import { createSyncCore } from './sync-core';
import { createMockApiClient } from './sync-api';
import type { SyncConfig, TrackInfo } from './types';

// sync-core imports the database module at load time; mock it so these tests
// do not need a built better-sqlite3 binding. The mock persists records across
// a sync + analyzeDiff, which is what the false "out of sync" regression needs.
const dbState = vi.hoisted(() => ({
  records: [] as Array<Record<string, unknown>>,
}));

vi.mock('../main/database', () => ({
  initDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  upsertSyncedTrack: vi.fn((...args: unknown[]) => {
    const record: Record<string, unknown> = {
      id: dbState.records.length + 1,
      deviceId: 1,
      itemId: args[1],
      trackId: args[2],
      destinationPath: args[3],
      fileSize: args[4],
      metadataHash: args[5],
      coverArtMode: args[6],
      encodedBitrate: args[7],
      serverPath: args[8],
      serverRootPath: args[9],
      lyricsMode: args[10],
      writtenSize: args[11],
      id3TagVersion: args[12],
      syncedAt: new Date().toISOString(),
    };
    const index = dbState.records.findIndex((r) => r.trackId === record.trackId);
    if (index === -1) dbState.records.push(record);
    else dbState.records[index] = record;
  }),
  getSyncedTracksForDevice: vi.fn(() => dbState.records),
  getSyncedTracksForItem: vi.fn((_mountPoint: string, itemId: string) =>
    dbState.records.filter((r) => r.itemId === itemId),
  ),
  getSyncedItems: vi.fn(() => []),
  removeSyncedTracksForItem: vi.fn(),
  removeSyncedTrack: vi.fn(),
  updateSyncedTrackSizes: vi.fn((_mountPoint: string, trackId: string, sizes: object) => {
    const record = dbState.records.find((r) => r.trackId === trackId);
    if (record) Object.assign(record, sizes);
  }),
}));

const config: SyncConfig = {
  serverUrl: 'http://jellyfin.test',
  apiKey: '0123456789abcdef0123456789abcdef',
  userId: '0123456789abcdef0123456789abcdef',
};
const ITEM_ID = 'album-1';
const itemTypes = new Map([[ITEM_ID, 'album' as const]]);
const DEST = '/mnt/usb';
const SOURCE_SIZE = 5000;
const sizeFor = { '128k': 1280, '192k': 1920, '320k': 3200 };

type Bitrate = keyof typeof sizeFor;
interface Options {
  convertToMp3: boolean;
  bitrate: Bitrate;
}

const track = (over: Partial<TrackInfo> = {}): TrackInfo => ({
  id: 't1',
  name: 'Song',
  album: 'Album',
  artists: ['Artist'],
  path: '/music/Artist/Album/song.flac',
  format: 'flac',
  size: SOURCE_SIZE,
  ...over,
});

const mp3 = (bitrate: number) =>
  track({ path: '/music/Artist/Album/song.mp3', format: 'mp3', bitrate });

async function device(first: TrackInfo) {
  const state = { tracks: [first] };
  const fs = createMockFileSystem();
  fs.__setDirectory?.(DEST);
  const converter = createMockConverter();
  const convert = vi
    .spyOn(converter, 'convertStreamToMp3WithMeta')
    .mockImplementation(async (_in, out, bitrate) => {
      await fs.writeFile(out, Buffer.alloc(sizeFor[bitrate as Bitrate], 1));
      return { success: true };
    });
  const download = vi.fn();
  const api = createMockApiClient({
    getTracksForItems: async () => ({ tracks: state.tracks, errors: [] }),
  });
  const stream = api.downloadItemStream.bind(api);
  api.downloadItemStream = (...args) => {
    download(...args);
    return stream(...args);
  };
  const core = createSyncCore(config, { api, fs, converter });
  const run = (options: Options) =>
    core.sync({ itemIds: [ITEM_ID], itemTypes, destinationPath: DEST, options });
  const preview = async (options: Options) => {
    const diff = await core.analyzeDiff(
      [ITEM_ID],
      itemTypes,
      DEST,
      { ...options, coverArtMode: 'embed' },
      new Map([[ITEM_ID, state.tracks]]),
    );
    return diff.items.flatMap((i) => i.changes).map((c) => c.changeType);
  };
  const record = () => dbState.records.find((r) => r.trackId === 't1')!;
  const written = () => record().destinationPath as string;
  const size = async (p: string) => (await fs.stat(p)).size;
  const reset = () => {
    convert.mockClear();
    download.mockClear();
  };
  return { state, fs, run, preview, record, written, size, convert, download, reset };
}

const at = (bitrate: Bitrate): Options => ({ convertToMp3: true, bitrate });

beforeEach(() => {
  dbState.records.length = 0;
});

describe('#71: bitrate and conversion changes', () => {
  it('re-encodes a converted file and records the new size', async () => {
    const d = await device(track());
    await d.run(at('320k'));
    d.reset();

    expect(await d.preview(at('128k'))).toEqual(['bitrate_changed']);
    await d.run(at('128k'));

    expect(d.convert).toHaveBeenCalledTimes(1);
    expect(await d.size(d.written())).toBe(sizeFor['128k']);
    expect(d.record()).toMatchObject({ encodedBitrate: '128k', writtenSize: sizeFor['128k'] });
    expect(await d.preview(at('128k'))).toEqual(['unchanged']);
  });

  it('leaves a file the user changed alone', async () => {
    const d = await device(track());
    await d.run(at('320k'));
    d.reset();
    await d.fs.writeFile(d.written(), Buffer.alloc(99, 7));

    await d.run(at('128k'));

    expect(d.download).not.toHaveBeenCalled();
    expect(await d.size(d.written())).toBe(99);
    expect(d.record().encodedBitrate).toBe('320k');
  });

  it('converts an MP3 that was copied once the target drops below it', async () => {
    const d = await device(mp3(192_000));
    await d.run(at('192k'));
    expect(d.record().encodedBitrate).toBeNull();
    d.reset();

    await d.run(at('128k'));

    expect(d.convert).toHaveBeenCalledTimes(1);
    expect(await d.size(d.written())).toBe(sizeFor['128k']);
    expect(d.record().encodedBitrate).toBe('128k');
  });

  it('copies the original again once the target no longer needs conversion', async () => {
    const d = await device(mp3(192_000));
    await d.run(at('128k'));
    d.reset();

    expect(await d.preview(at('320k'))).toEqual(['bitrate_changed']);
    await d.run(at('320k'));

    expect(d.download).toHaveBeenCalled();
    expect(d.convert).not.toHaveBeenCalled();
    expect(d.record().encodedBitrate).toBeNull();
    expect(await d.size(d.written())).not.toBe(sizeFor['128k']);
  });

  it('replaces the MP3 with the original when conversion is turned off', async () => {
    const d = await device(track());
    await d.run(at('192k'));
    const old = d.written();
    d.reset();

    await d.run({ convertToMp3: false, bitrate: '192k' });

    expect(d.download).toHaveBeenCalled();
    expect(d.written()).toBe(old.replace(/mp3$/, 'flac'));
    expect(await d.fs.exists(d.written())).toBe(true);
    expect(await d.fs.exists(old)).toBe(false);
  });

  it('writes at the new path and removes the old file when both changed', async () => {
    const d = await device(track());
    await d.run(at('320k'));
    const old = d.written();
    d.state.tracks = [track({ path: '/music/Artist/Album/renamed.flac' })];
    d.reset();

    await d.run(at('128k'));

    expect(await d.size(d.written())).toBe(sizeFor['128k']);
    expect(d.written()).toBe(old.replace('song', 'renamed'));
    expect(await d.fs.exists(old)).toBe(false);
  });

  it.each([
    ['the one a sync wrote', 3, false],
    ['one the user changed', 9, true],
  ])('handles the old .lrc: %s', async (_case, bytes, kept) => {
    const d = await device(track());
    await d.run(at('320k'));
    const lrc = d.written().replace(/\.mp3$/, '.lrc');
    await d.fs.writeFile(lrc, Buffer.alloc(bytes, 1));
    Object.assign(d.record(), { lrcWrittenSize: 3 });
    d.state.tracks = [track({ path: '/music/Artist/Album/renamed.flac' })];

    await d.run(at('128k'));

    expect(await d.fs.exists(lrc)).toBe(kept);
  });

  it('keeps the old file when another record points at it', async () => {
    const d = await device(track());
    await d.run(at('320k'));
    const old = d.written();
    dbState.records.push({ ...d.record(), trackId: 't2' });
    d.state.tracks = [track({ path: '/music/Artist/Album/renamed.flac' })];

    await d.run(at('128k'));

    expect(await d.fs.exists(old)).toBe(true);
  });

  it('keeps the old file and its record when the conversion fails', async () => {
    const d = await device(track());
    await d.run(at('320k'));
    d.convert.mockImplementation(async () => ({ success: false, error: 'boom' }));

    await d.run(at('128k'));

    expect(await d.size(d.written())).toBe(sizeFor['320k']);
    expect(d.record().encodedBitrate).toBe('320k');
  });
});
