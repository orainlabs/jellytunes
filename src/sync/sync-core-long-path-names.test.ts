/**
 * GitHub #47: with a very long destination path the file name is shortened.
 * For short names the old shortener kept only the LAST characters
 * (`01 - Alpha One.mp3` became `ne.mp3`), dropped the track number and could
 * give two titles the same name. The start of the name (the track number) must
 * survive, names must stay distinct and the user must be told.
 *
 * Every call passes `platform` explicitly: CI runs on Linux and Windows.
 */
import { describe, it, expect, vi } from 'vitest';
import { Readable } from 'node:stream';
import {
  createTestSyncCore,
  resolveTrackDestinationPath,
  shrinkBasenameToMaxPath,
  WINDOWS_MAX_PATH,
} from './sync-core';
import { createMockApiClient } from './sync-api';
import { createMockConverter, createMockFileSystem } from './sync-files';
import type { ItemType, SyncConfig, TrackInfo } from './types';

vi.mock('../main/database', () => ({
  initDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  upsertSyncedTrack: vi.fn(),
  getSyncedTracksForDevice: vi.fn(() => []),
  getSyncedTracksForItem: vi.fn(() => []),
  removeSyncedTracksForItem: vi.fn(),
  removeSyncedTrack: vi.fn(),
}));

/** A directory (with trailing separator) of exactly `length` characters. */
function dirOfLength(length: number): string {
  return `W:/${'d'.repeat(length - 4)}/`;
}

const options = {
  convertToMp3: false,
  bitrate: '192k' as const,
  filesystemType: 'ntfs' as const,
  coverArtMode: 'embed' as const,
  lyricsMode: 'off' as const,
  embedMetadata: true,
  preserveStructure: true,
  platform: 'win32' as NodeJS.Platform,
  skipExisting: true,
};

function resolve(name: string, id: string, dirLength: number) {
  return resolveTrackDestinationPath({
    track: { id, name, path: `/music/Artist/Album/${name}`, format: 'mp3', trackNumber: 1 },
    outputDir: dirOfLength(dirLength).slice(0, -1),
    serverRootPath: '/music/',
    options,
    platform: 'win32',
    filesystemType: 'ntfs',
  });
}

describe('shrinkBasenameToMaxPath with short names (#47)', () => {
  // dir 245 chars + ".mp3" leaves 10 characters for the stem.
  const dir = dirOfLength(245);

  it('keeps the start of the name, not the end', () => {
    const out = shrinkBasenameToMaxPath('01 - Alpha One.mp3', dir);
    expect(out.startsWith('01')).toBe(true);
    expect(out.endsWith('.mp3')).toBe(true);
    expect(out).not.toBe('ne.mp3');
  });

  it('fits the path limit', () => {
    const out = shrinkBasenameToMaxPath('01 - Alpha One.mp3', dir);
    expect(dir.length + out.length).toBeLessThanOrEqual(WINDOWS_MAX_PATH);
  });

  it('never makes the stem longer than it was', () => {
    // 20 free characters, a 14 character stem: nothing to cut.
    const roomy = dirOfLength(259 - 4 - 20);
    expect(shrinkBasenameToMaxPath('01 - Alpha One.mp3', roomy)).toBe('01 - Alpha One.mp3');
  });

  it('gives two titles that share their first characters different names', () => {
    const a = shrinkBasenameToMaxPath('01 - Alpha One.mp3', dir);
    const b = shrinkBasenameToMaxPath('01 - Alpha Two.mp3', dir);
    expect(a).not.toBe(b);
    expect(dir.length + a.length).toBeLessThanOrEqual(WINDOWS_MAX_PATH);
    expect(dir.length + b.length).toBeLessThanOrEqual(WINDOWS_MAX_PATH);
  });

  it('gives different names to titles that end the same way (the old code kept only the end)', () => {
    const tight = dirOfLength(250);
    const a = shrinkBasenameToMaxPath('01 - Alpha One.mp3', tight);
    const b = shrinkBasenameToMaxPath('02 - Beta One.mp3', tight);
    expect(a).not.toBe(b);
    expect(tight.length + a.length).toBeLessThanOrEqual(WINDOWS_MAX_PATH);
  });

  it('gives the same name every time (the diff preview and the sync must agree)', () => {
    expect(shrinkBasenameToMaxPath('01 - Alpha One.mp3', dir)).toBe(
      shrinkBasenameToMaxPath('01 - Alpha One.mp3', dir),
    );
  });

  it('still produces a name when only a few characters are free', () => {
    const tight = dirOfLength(259 - 4 - 4);
    const out = shrinkBasenameToMaxPath('01 - Alpha One.mp3', tight);
    expect(out.endsWith('.mp3')).toBe(true);
    expect(tight.length + out.length).toBeLessThanOrEqual(WINDOWS_MAX_PATH);
    expect(out.length).toBeGreaterThan('.mp3'.length);
  });

  it('leaves a directory that is already too long to the caller', () => {
    const tooLong = dirOfLength(259);
    expect(shrinkBasenameToMaxPath('01 - Alpha One.mp3', tooLong)).toBe('01 - Alpha One.mp3');
  });
});

describe('resolveTrackDestinationPath with a very long destination (#47)', () => {
  it('shortens a short name, keeps the track number and reports it', () => {
    const r = resolve('01 - Alpha One.mp3', 't1', 245);
    expect(r.shortened).toBe(true);
    expect(r.outputFilename.startsWith('01')).toBe(true);
    expect(r.outputPath.length).toBeLessThanOrEqual(WINDOWS_MAX_PATH);
  });

  it('gives different files to titles that would have collided', () => {
    const a = resolve('01 - Alpha One.mp3', 't1', 245);
    const b = resolve('01 - Alpha Two.mp3', 't2', 245);
    expect(a.outputPath).not.toBe(b.outputPath);
  });

  it('gives different files to two tracks whose names end the same way', () => {
    const a = resolve('01 - Alpha One.mp3', 't1', 250);
    const b = resolve('02 - Beta One.mp3', 't2', 250);
    expect(a.outputPath).not.toBe(b.outputPath);
    expect(a.outputFilename.startsWith('01')).toBe(true);
    expect(b.outputFilename.startsWith('02')).toBe(true);
  });

  it('does not report a name that was not shortened', () => {
    expect(resolve('01 - Alpha One.mp3', 't1', 100).shortened).toBe(false);
  });
});

describe('the sync result says how many names were shortened (#47)', () => {
  const config: SyncConfig = {
    serverUrl: 'https://jellyfin.example.com',
    apiKey: '0123456789abcdef0123456789abcdef',
    userId: 'abcdef1234567890abcdef1234567890',
    serverRootPath: '/media/music/',
  };

  function track(id: string, file: string): TrackInfo {
    return {
      id,
      name: file,
      album: 'Album',
      artists: ['Artist'],
      path: `/media/music/Artist/Album/${file}`,
      format: 'mp3',
      size: 64,
      trackNumber: 1,
    };
  }

  // The folders Artist/Album/ add 14 characters to the destination path.
  async function run(destinationPath: string) {
    const api = createMockApiClient();
    const tracks = [track('t1', '01 - Alpha One.mp3'), track('t2', '02 - Beta One.mp3')];
    api.getItem = vi.fn().mockResolvedValue({ id: 'album', name: 'Album', type: 'MusicAlbum' });
    api.getTracksForItems = vi.fn().mockResolvedValue({ tracks, errors: [] });
    api.downloadItemStream = vi.fn(async () => {
      const head = Buffer.concat([
        Buffer.from('ID3'),
        Buffer.from([3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0]),
      ]);
      return Readable.from(Buffer.concat([head, Buffer.alloc(64 - head.length)]));
    });
    const core = createTestSyncCore(config, {
      api,
      fs: createMockFileSystem(),
      converter: createMockConverter(),
    });
    return core.sync({
      itemIds: ['album'],
      itemTypes: new Map<string, ItemType>([['album', 'album']]),
      destinationPath,
      options: {
        convertToMp3: false,
        preserveStructure: false,
        embedMetadata: false,
        filesystemType: 'ntfs',
      },
    });
  }

  it('counts the tracks whose file name was shortened', async () => {
    const result = await run(`/dest/${'d'.repeat(225)}`);
    expect(result.tracksCopied).toBe(2);
    expect(result.tracksShortened).toBe(2);
  });

  it('counts nothing when the path is short', async () => {
    const result = await run('/dest');
    expect(result.tracksCopied).toBe(2);
    expect(result.tracksShortened ?? 0).toBe(0);
  });
});
