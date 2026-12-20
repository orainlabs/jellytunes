/**
 * GitHub #49: lyrics and ReplayGain are written into the OUTPUT file, so the
 * format given to the converter must be the format of that file, not the
 * format of the source track. A FLAC converted to MP3 was given "flac": FFmpeg
 * then wrote an MP3 stream into a temporary `.flac` and failed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestSyncCore } from './sync-core';
import { createMockApiClient } from './sync-api';
import { createMockConverter, createMockFileSystem, createFFmpegConverter } from './sync-files';
import { resolveFFmpegPath, resolveFFprobePath } from './ffmpeg-path';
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

const config: SyncConfig = {
  serverUrl: 'https://jellyfin.example.com',
  apiKey: '0123456789abcdef0123456789abcdef',
  userId: 'abcdef1234567890abcdef1234567890',
  serverRootPath: '/music/',
};

const BODIES: Record<string, Buffer> = {
  flac: Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(96)]),
  mp3: Buffer.concat([
    Buffer.from('ID3'),
    Buffer.from([3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0]),
    Buffer.alloc(86),
  ]),
};

async function runSync(format: 'flac' | 'mp3', convertToMp3: boolean) {
  const api = createMockApiClient();
  const track: TrackInfo = {
    id: 't1',
    name: 'Song',
    album: 'Album',
    artists: ['Artist'],
    path: `/music/Artist/Album/Song.${format}`,
    format,
    size: 100,
  };
  api.getItem = vi.fn().mockResolvedValue({ id: 'album', name: 'Album', type: 'MusicAlbum' });
  api.getTracksForItems = vi.fn().mockResolvedValue({ tracks: [track], errors: [] });
  api.fetchLyrics = vi.fn().mockResolvedValue('la la la');
  api.fetchReplayGain = vi.fn().mockResolvedValue({ trackGain: '-6.00 dB', trackPeak: '0.9' });
  api.downloadItemStream = vi.fn(async () => Readable.from(BODIES[format]));
  const converter = createMockConverter();
  const embedLyrics = vi.fn().mockResolvedValue({ success: true });
  const embedReplayGain = vi.fn().mockResolvedValue({ success: true });
  converter.embedLyrics = embedLyrics;
  converter.embedReplayGain = embedReplayGain;
  const core = createTestSyncCore(config, { api, fs: createMockFileSystem(), converter });
  await core.sync({
    itemIds: ['album'],
    itemTypes: new Map<string, ItemType>([['album', 'album']]),
    destinationPath: '/dest',
    options: { lyricsMode: 'embed', convertToMp3, embedMetadata: true, replayGain: true } as never,
  });
  return { embedLyrics, embedReplayGain };
}

describe('lyrics and ReplayGain get the format of the output file (#49)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('a FLAC converted to MP3 passes "mp3" for the lyrics', async () => {
    const { embedLyrics } = await runSync('flac', true);
    expect(embedLyrics).toHaveBeenCalledTimes(1);
    expect(embedLyrics.mock.calls[0][0]).toMatch(/\.mp3$/);
    expect(embedLyrics.mock.calls[0][3]).toBe('mp3');
  });

  it('a FLAC converted to MP3 passes "mp3" for ReplayGain', async () => {
    const { embedReplayGain } = await runSync('flac', true);
    expect(embedReplayGain).toHaveBeenCalledTimes(1);
    expect(embedReplayGain.mock.calls[0][3]).toBe('mp3');
  });

  it('an MP3 source keeps "mp3"', async () => {
    const { embedLyrics, embedReplayGain } = await runSync('mp3', true);
    expect(embedLyrics.mock.calls[0][3]).toBe('mp3');
    expect(embedReplayGain.mock.calls[0][3]).toBe('mp3');
  });

  it('a FLAC that is not converted keeps "flac"', async () => {
    const { embedLyrics, embedReplayGain } = await runSync('flac', false);
    expect(embedLyrics.mock.calls[0][0]).toMatch(/\.flac$/);
    expect(embedLyrics.mock.calls[0][3]).toBe('flac');
    expect(embedReplayGain.mock.calls[0][3]).toBe('flac');
  });
});

describe('with the bundled FFmpeg (#49)', () => {
  const ffmpeg = resolveFFmpegPath();
  const ffprobe = resolveFFprobePath();
  const can = (bin: string) =>
    spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 5000 }).status === 0;
  const run = can(ffmpeg) && can(ffprobe);

  it.skipIf(!run)(
    'lyrics written with the output format can be read back from the MP3',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'jt-lyr-'));
      try {
        const src = join(dir, 'src.mp3');
        const r = spawnSync(
          ffmpeg,
          [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'anullsrc=r=44100:cl=mono',
            '-t',
            '1',
            '-c:a',
            'libmp3lame',
            src,
          ],
          { stdio: 'ignore' },
        );
        expect(r.status).toBe(0);
        const target = join(dir, 'out.mp3');
        copyFileSync(src, target);
        const converter = createFFmpegConverter();
        const ok = await converter.embedLyrics!(target, target, 'hello lyrics', 'mp3');
        expect(ok.success).toBe(true);
        const meta = await converter.readFileMetadata!(target);
        const text = JSON.stringify(meta).toLowerCase();
        expect(text).toContain('hello lyrics');
        // The old call gave the MP3 the source format: FFmpeg cannot write an MP3
        // stream into a temporary .flac, so the lyrics were lost.
        const copy = join(dir, 'bad.mp3');
        copyFileSync(src, copy);
        const bad = await converter.embedLyrics!(copy, copy, 'hello lyrics', 'flac');
        expect(bad.success).toBe(false);
        // ReplayGain has the same fault with the wrong format, and works with the right one.
        const gain = { trackGain: '-6.00 dB', trackPeak: '0.9' };
        const badGain = await converter.embedReplayGain!(copy, copy, gain, 'flac');
        expect(badGain.success).toBe(false);
        const goodGain = await converter.embedReplayGain!(target, target, gain, 'mp3');
        expect(goodGain.success).toBe(true);
      } finally {
        const d = dir;
        rmSync(d, { recursive: true, force: true });
      }
    },
  );
});
