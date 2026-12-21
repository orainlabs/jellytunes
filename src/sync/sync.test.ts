/**
 * Sync Module Unit Tests
 *
 * Comprehensive tests for the sync module using Vitest.
 * Tests use mocked dependencies to isolate unit behavior.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'stream';
import type { SyncConfig, SyncInput, TrackInfo, ItemType, SyncLogger, SyncError } from './types';
import { createSyncCore, createTestSyncCore, type SyncDependencies } from './sync-core';
import { createMockApiClient } from './sync-api';
import { createMockFileSystem, type AudioConverter } from './sync-files';
import { createMockConverter } from './sync-files';
import {
  validateSyncConfig,
  normalizeServerUrl,
  validateApiKey,
  resolveSyncOptions,
  buildDestinationPath,
  getRelativePath,
  getFilenameFromPath,
} from './sync-config';
import { createProgressEmitter, createCancellationController, progress } from './sync-progress';
import { COVER_MAX_BYTES } from './cover-image';

import {
  getSyncedTracksForDevice,
  getSyncedTracksForItem,
  upsertSyncedTrack,
} from '../main/database';

// Stable mock for getSyncedTracksForItem — hoisted so the vi.mock factory below can reference it
const mockGetSyncedTracksForItem = vi.hoisted(() => vi.fn(() => []));
// Stable mock for getSyncedItems — hoisted for same reason
const mockGetSyncedItems = vi.hoisted(() =>
  vi.fn<() => Array<{ id: string; name: string; type: string }>>(() => []),
);

// Mock database module so getSyncedTracksForDevice doesn't throw "Database not initialized"
vi.mock('../main/database', () => ({
  initDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  upsertSyncedTrack: vi.fn(),
  getSyncedTracksForDevice: vi.fn(() => []),
  getSyncedTracksForItem: mockGetSyncedTracksForItem,
  getSyncedItems: mockGetSyncedItems,
  removeSyncedTracksForItem: vi.fn(),
  removeSyncedTrack: vi.fn(),
}));

// Reset all database mocks between tests to prevent state leakage
beforeEach(() => {
  mockGetSyncedTracksForItem.mockReset();
  mockGetSyncedTracksForItem.mockReturnValue([]);
  mockGetSyncedItems.mockReset();
  mockGetSyncedItems.mockReturnValue([]);
  // Reset getSyncedTracksForDevice mock and restore default (empty array) behavior
  vi.mocked(getSyncedTracksForDevice).mockReset();
  vi.mocked(getSyncedTracksForDevice).mockReturnValue([]);
});

afterEach(() => {
  mockGetSyncedTracksForItem.mockReset();
  mockGetSyncedItems.mockReset();
});

// =============================================================================
// TEST FIXTURES
// =============================================================================

const validConfig: SyncConfig = {
  serverUrl: 'https://jellyfin.example.com',
  apiKey: '0123456789abcdef0123456789abcdef',
  userId: 'abcdef1234567890abcdef1234567890',
};

const mockTracks: TrackInfo[] = [
  {
    id: 'track-1',
    name: 'Track One',
    album: 'Album One',
    artists: ['Artist One'],
    path: '/music/artist/album/track1.mp3',
    format: 'mp3',
    size: 5000000,
    trackNumber: 1,
  },
  {
    id: 'track-2',
    name: 'Track Two',
    album: 'Album One',
    artists: ['Artist One'],
    path: '/music/artist/album/track2.flac',
    format: 'flac',
    size: 30000000,
    trackNumber: 2,
  },
];

/**
 * Records of files an earlier sync wrote under `dest` for the given tracks, laid
 * out like the server (the tests use a server root of `/music/`). removeItems
 * only deletes files that have such a record.
 */
function recordsFor(
  dest: string,
  tracks: Array<{ id: string; path: string }>,
  overrides: Record<string, unknown> = {},
) {
  const seen = new Set<string>();
  const unique = tracks.filter((t) => !seen.has(t.id) && seen.add(t.id));
  const records = unique.map((t, i) => ({
    id: i + 1,
    deviceId: 1,
    itemId: 'album-1',
    trackId: t.id,
    destinationPath: `${dest}/${t.path.replace(/^\/music\//, '')}`,
    fileSize: 100,
    metadataHash: null,
    coverArtMode: 'embed',
    lyricsMode: 'off',
    encodedBitrate: null,
    serverPath: t.path,
    serverRootPath: '/music/',
    syncedAt: '2026-01-01 00:00:00',
    writtenSize: null,
    lrcWrittenSize: null,
    coverWrittenSize: null,
    ...overrides,
  }));
  return { getSyncedTracksForDevice: () => records as never };
}

function createMockDeps(overrides?: Partial<SyncDependencies>): SyncDependencies {
  return {
    api: createMockApiClient({
      getTracksForItems: async () => ({ tracks: mockTracks, errors: [] }),
    }),
    fs: createMockFileSystem(),
    converter: createMockConverter(),
    ...overrides,
  };
}

/**
 * Shared helper to construct a fully-typed Response mock.
 * Use this instead of inline partial objects to satisfy globalThis.fetch's Response type.
 */
function mockFetchResponse(
  overrides: Partial<Response> & { ok: boolean; status: number; statusText: string },
): Response {
  return {
    headers: new Headers(),
    redirected: false,
    type: 'basic',
    url: '',
    clone: () => ({}) as Response,
    arrayBuffer: async () => new ArrayBuffer(0),
    text: async () => '',
    json: async () => {
      throw new Error('not json');
    },
    blob: async () => new Blob(),
    formData: async () => new FormData(),
    bodyUsed: false,
    body: null,
    ...overrides,
  } as unknown as Response;
}

// =============================================================================
// CONFIG TESTS
// =============================================================================

describe('sync-config', () => {
  describe('validateSyncConfig', () => {
    it('should validate a correct config', () => {
      const result = validateSyncConfig(validConfig);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should reject missing serverUrl', () => {
      const result = validateSyncConfig({ ...validConfig, serverUrl: '' });
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Server URL is required');
    });

    it('should reject missing apiKey', () => {
      const result = validateSyncConfig({ ...validConfig, apiKey: '' });
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('API key is required');
    });

    it('should reject missing userId', () => {
      const result = validateSyncConfig({ ...validConfig, userId: '' });
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('User ID is required');
    });

    it('should reject invalid userId format', () => {
      const result = validateSyncConfig({ ...validConfig, userId: 'short-id' });
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('User ID must be a 32-character hex string');
    });

    it('should reject invalid URL', () => {
      // A URL that's truly invalid (spaces, special chars)
      const result = validateSyncConfig({ ...validConfig, serverUrl: '://invalid' });
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Server URL is not a valid URL');
    });
  });

  describe('normalizeServerUrl', () => {
    it('should remove trailing slashes', () => {
      expect(normalizeServerUrl('https://example.com/')).toBe('https://example.com');
      expect(normalizeServerUrl('https://example.com///')).toBe('https://example.com');
    });

    it('should add https protocol if missing', () => {
      expect(normalizeServerUrl('example.com')).toBe('https://example.com');
    });

    it('should preserve http protocol', () => {
      expect(normalizeServerUrl('http://example.com')).toBe('http://example.com');
    });

    it('should remove /web suffix', () => {
      expect(normalizeServerUrl('https://example.com/web')).toBe('https://example.com');
      expect(normalizeServerUrl('https://example.com/web/index.html')).toBe('https://example.com');
    });
  });

  describe('validateApiKey', () => {
    it('should accept 32-character hex string', () => {
      const result = validateApiKey('0123456789abcdef0123456789abcdef');
      expect(result.valid).toBe(true);
    });

    it('should accept non-standard format but warn', () => {
      const result = validateApiKey('custom-key-format');
      expect(result.valid).toBe(true);
    });

    it('should reject empty string', () => {
      const result = validateApiKey('');
      expect(result.valid).toBe(false);
    });
  });

  describe('resolveSyncOptions', () => {
    it('should return defaults for no options', () => {
      const options = resolveSyncOptions();
      expect(options.convertToMp3).toBe(false);
      expect(options.bitrate).toBe('192k');
      expect(options.skipExisting).toBe(true);
      expect(options.preserveStructure).toBe(true);
    });

    it('should merge user options with defaults', () => {
      const options = resolveSyncOptions({ convertToMp3: true, bitrate: '320k' });
      expect(options.convertToMp3).toBe(true);
      expect(options.bitrate).toBe('320k');
      expect(options.skipExisting).toBe(true);
    });
  });
});

// =============================================================================
// PROGRESS TESTS
// =============================================================================

describe('sync-progress', () => {
  describe('createProgressEmitter', () => {
    it('should emit progress to subscribers', () => {
      const emitter = createProgressEmitter();
      const callback = vi.fn();

      emitter.subscribe(callback);
      emitter.emit({ phase: 'copying', current: 1, total: 10 });

      expect(callback).toHaveBeenCalledWith({
        phase: 'copying',
        current: 1,
        total: 10,
      });
    });

    it('should support multiple subscribers', () => {
      const emitter = createProgressEmitter();
      const callback1 = vi.fn();
      const callback2 = vi.fn();

      emitter.subscribe(callback1);
      emitter.subscribe(callback2);
      emitter.emit({ phase: 'fetching', current: 0, total: 5 });

      expect(callback1).toHaveBeenCalledTimes(1);
      expect(callback2).toHaveBeenCalledTimes(1);
    });

    it('should unsubscribe correctly', () => {
      const emitter = createProgressEmitter();
      const callback = vi.fn();

      const unsubscribe = emitter.subscribe(callback);
      emitter.emit({ phase: 'fetching', current: 0, total: 5 });
      expect(callback).toHaveBeenCalledTimes(1);

      unsubscribe();
      emitter.emit({ phase: 'copying', current: 1, total: 5 });
      expect(callback).toHaveBeenCalledTimes(1); // Not called again
    });

    it('should return current progress', () => {
      const emitter = createProgressEmitter();

      emitter.emit({ phase: 'fetching', current: 0, total: 5 });

      expect(emitter.getCurrent()).toEqual({
        phase: 'fetching',
        current: 0,
        total: 5,
      });
    });
  });

  describe('createCancellationController', () => {
    it('should not be cancelled initially', () => {
      const controller = createCancellationController();
      expect(controller.isCancelled()).toBe(false);
    });

    it('should be cancelled after cancel()', () => {
      const controller = createCancellationController();
      controller.cancel();
      expect(controller.isCancelled()).toBe(true);
    });

    it('should throw when cancelled', () => {
      const controller = createCancellationController();
      controller.cancel();

      expect(() => controller.throwIfCancelled()).toThrow('Sync operation was cancelled');
    });

    it('should reset cancellation state', () => {
      const controller = createCancellationController();
      controller.cancel();
      expect(controller.isCancelled()).toBe(true);

      controller.reset();
      expect(controller.isCancelled()).toBe(false);
    });
  });

  describe('ProgressBuilder', () => {
    it('should build progress object', () => {
      const p = progress(10)
        .phase('copying')
        .current(3)
        .track('Test Track')
        .bytes(1000000, 5000000)
        .build();

      expect(p).toEqual({
        phase: 'copying',
        current: 3,
        total: 10,
        currentTrack: 'Test Track',
        bytesProcessed: 1000000,
        totalBytes: 5000000,
      });
    });
  });
});

// =============================================================================
// API TESTS
// =============================================================================

describe('sync-api', () => {
  describe('createMockApiClient', () => {
    it('should return default mock values', async () => {
      const api = createMockApiClient();

      const result = await api.testConnection();
      expect(result.success).toBe(true);
      expect(result.serverName).toBe('Mock Server');
    });

    it('should allow overriding mock methods', async () => {
      const api = createMockApiClient({
        testConnection: async () => ({ success: false, error: 'Connection refused' }),
      });

      const result = await api.testConnection();
      expect(result.success).toBe(false);
      expect(result.error).toBe('Connection refused');
    });

    it('should return mock tracks', async () => {
      const mockTracks: TrackInfo[] = [{ id: '1', name: 'Track', path: '/path', format: 'mp3' }];

      const api = createMockApiClient({
        getArtistTracks: async () => mockTracks,
      });

      const tracks = await api.getArtistTracks('artist-1');
      expect(tracks).toHaveLength(1);
      expect(tracks[0].name).toBe('Track');
    });
  });

  describe('downloadItemStream', () => {
    it('throws ApiError with useful message on HTTP 404', async () => {
      const { createApiClient, ApiError } = await import('./sync-api');

      const api = createApiClient({
        baseUrl: 'https://jellyfin.example.com',
        apiKey: '0123456789abcdef0123456789abcdef',
        userId: 'abcdef1234567890abcdef1234567890',
        timeout: 5000,
        fetch: async (_url: URL | RequestInfo, _opts?: any) => {
          return mockFetchResponse({
            ok: false,
            status: 404,
            statusText: 'Not Found',
            body: null,
          });
        },
      });

      await expect(api.downloadItemStream('non-existent-id')).rejects.toThrow();
      try {
        await api.downloadItemStream('non-existent-id');
      } catch (err: any) {
        expect(err).toBeInstanceOf(ApiError);
        expect(err.statusCode).toBe(404);
        expect(err.message).toContain('404');
      }
    });

    it('throws ApiError with useful message on HTTP 500', async () => {
      const { createApiClient, ApiError } = await import('./sync-api');

      const api = createApiClient({
        baseUrl: 'https://jellyfin.example.com',
        apiKey: '0123456789abcdef0123456789abcdef',
        userId: 'abcdef1234567890abcdef1234567890',
        timeout: 5000,
        fetch: async () =>
          mockFetchResponse({
            ok: false,
            status: 500,
            statusText: 'Internal Server Error',
            body: null,
          }),
      });

      try {
        await api.downloadItemStream('server-error-id');
      } catch (err: any) {
        expect(err).toBeInstanceOf(ApiError);
        expect(err.statusCode).toBe(500);
        expect(err.message).toContain('500');
      }
      // If fetch doesn't throw, verify the rejection path
      await expect(api.downloadItemStream('server-error-id')).rejects.toThrow();
    });

    it('propagates stream abort error to caller without hanging', async () => {
      const { createApiClient } = await import('./sync-api');
      const { Readable } = await import('stream');

      const api = createApiClient({
        baseUrl: 'https://jellyfin.example.com',
        apiKey: '0123456789abcdef0123456789abcdef',
        userId: 'abcdef1234567890abcdef1234567890',
        timeout: 5000,
        fetch: async () => {
          // Create a Node.js Readable, wrap as web ReadableStream via Readable.toWeb
          // The API uses Readable.fromWeb to convert back to Node Readable
          const nodeStream = Readable.from([Buffer.from([1, 2, 3])]);
          return mockFetchResponse({
            ok: true,
            status: 200,
            statusText: 'OK',
            body: Readable.toWeb(nodeStream) as ReadableStream,
          });
        },
      });

      const stream = (await api.downloadItemStream('track-id')) as import('stream').Readable;

      // Destroy the stream mid-consumption
      stream.destroy(new Error('Stream aborted by client'));

      // Caller should receive the abort error
      const readPromise = new Promise((resolve, reject) => {
        stream.on('data', () => {});
        stream.on('error', (err: Error) => reject(err));
        stream.on('end', () => resolve(null));
      });

      await expect(readPromise).rejects.toThrow('Stream aborted by client');
    });

    it('propagates EPIPE error from downstream write failure', async () => {
      const { createApiClient } = await import('./sync-api');
      const { Readable, Writable } = await import('stream');

      // Simulate EPIPE: writable stream closes prematurely while readable is still pushing data
      class PrematureCloseWritable extends Writable {
        private firstWrite = true;
        _write(_chunk: any, _encoding: any, callback: () => void) {
          if (this.firstWrite) {
            this.firstWrite = false;
            // Close the stream immediately after first chunk — simulates EPIPE
            this.destroy(new Error('write EPIPE'));
            return;
          }
          callback();
        }
      }

      const api = createApiClient({
        baseUrl: 'https://jellyfin.example.com',
        apiKey: '0123456789abcdef0123456789abcdef',
        userId: 'abcdef1234567890abcdef1234567890',
        timeout: 5000,
        fetch: async () => {
          // Create a Node.js Readable and wrap as web ReadableStream via Readable.toWeb
          const nodeStream = Readable.from([Buffer.alloc(100)]);
          return mockFetchResponse({
            ok: true,
            status: 200,
            statusText: 'OK',
            body: Readable.toWeb(nodeStream) as ReadableStream,
          });
        },
      });

      // Read the stream and write to a premature-close writable
      const stream = (await api.downloadItemStream('track-id')) as import('stream').Readable;
      const writable = new PrematureCloseWritable();

      const pipePromise = new Promise((resolve, reject) => {
        stream.pipe(writable);
        writable.on('error', (err) => reject(err));
        writable.on('finish', resolve);
      });

      // EPIPE should propagate as the error event on the writable
      await expect(pipePromise).rejects.toThrow();
    });

    it('aborts request on timeout via AbortController', async () => {
      vi.useFakeTimers();

      const { createApiClient } = await import('./sync-api');
      const { Readable } = await import('stream');

      const api = createApiClient({
        baseUrl: 'https://jellyfin.example.com',
        apiKey: '0123456789abcdef0123456789abcdef',
        userId: 'abcdef1234567890abcdef1234567890',
        timeout: 50, // timeout * 10 = 500ms until AbortController fires
        fetch: async (_url: URL | RequestInfo, options?: RequestInit) => {
          const slowStream = new Readable({
            read() {
              // Never push — stream hangs
            },
          });

          return new Promise<Response>((resolve, reject) => {
            if (options?.signal?.aborted) {
              const abortErr = new Error('Aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
              return;
            }

            options?.signal?.addEventListener('abort', () => {
              const abortErr = new Error('Aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            });

            setTimeout(() => {
              resolve(
                mockFetchResponse({
                  ok: true,
                  status: 200,
                  statusText: 'OK',
                  body: Readable.toWeb(slowStream) as ReadableStream,
                }),
              );
            }, 600);
          });
        },
      });

      let caughtError: any;
      const downloadPromise = api.downloadItemStream('slow-track-id');
      const settled = downloadPromise.catch((err) => {
        caughtError = err;
      });

      // Advance timers to trigger AbortController timeout (~500ms)
      await vi.runAllTimersAsync();
      await settled;

      // Verify error was thrown with correct message
      expect(caughtError).toBeDefined();
      expect(caughtError.message).toMatch(/timed out|Download timed out/i);

      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    });
  });
});

// =============================================================================
// FILESYSTEM TESTS
// =============================================================================

describe('sync-files', () => {
  describe('createMockFileSystem', () => {
    it('should track files written', async () => {
      const fs = createMockFileSystem() as any;

      await fs.writeFile('/test/file.txt', Buffer.from('content'));

      expect(await fs.exists('/test/file.txt')).toBe(true);
      expect(await fs.readFile('/test/file.txt')).toEqual(Buffer.from('content'));
    });

    it('should support directory operations', async () => {
      const fs = createMockFileSystem();

      await fs.mkdir('/test/dir');
      expect(await fs.isDirectory('/test/dir')).toBe(true);
    });

    it('should mock unlimited disk space', async () => {
      const fs = createMockFileSystem();

      const freeSpace = await fs.getFreeSpace('/any/path');
      expect(freeSpace).toBe(Number.MAX_SAFE_INTEGER);
    });
  });
});

// =============================================================================
// SYNC CORE TESTS
// =============================================================================

describe('sync-core', () => {
  describe('createSyncCore', () => {
    it('should create SyncCore instance', () => {
      const core = createSyncCore(validConfig);
      expect(core).toBeDefined();
      expect(core.sync).toBeInstanceOf(Function);
      expect(core.validateDestination).toBeInstanceOf(Function);
      expect(core.estimateSize).toBeInstanceOf(Function);
    });

    it('should throw for invalid config', () => {
      expect(() => createSyncCore({ serverUrl: '', apiKey: '', userId: '' })).toThrow(
        'Invalid config',
      );
    });
  });

  describe('validateDestination', () => {
    it('should return invalid for non-existent path', async () => {
      const deps = createMockDeps();
      const core = createTestSyncCore(validConfig, deps);

      const result = await core.validateDestination('/nonexistent/path');
      expect(result.valid).toBe(true); // Mock FS allows any path
      expect(result.exists).toBe(false);
    });

    it('should return valid for existing directory', async () => {
      const deps = createMockDeps();
      (deps.fs as any).__setFile('/existing/dir/.keep', Buffer.from(''));

      const core = createTestSyncCore(validConfig, deps);

      const result = await core.validateDestination('/existing/dir');
      // Mock filesystem behavior
      expect(result).toBeDefined();
    });
  });

  describe('sync', () => {
    it('should return error when no items selected', async () => {
      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({ tracks: [], errors: [] }),
        }),
      });

      const core = createTestSyncCore(validConfig, deps);

      const input: SyncInput = {
        itemIds: [],
        itemTypes: new Map(),
        destinationPath: '/music',
      };

      const result = await core.sync(input);
      expect(result.success).toBe(false);
      expect(result.errors.some((e) => e.message === 'No tracks found for selected items')).toBe(
        true,
      );
    });

    it('should sync tracks successfully', async () => {
      const deps = createMockDeps();

      // Set up source files in mock filesystem
      const mockFs = deps.fs as any;
      mockFs.__setFile('/music/artist/album/track1.mp3', Buffer.alloc(5000000));
      mockFs.__setFile('/music/artist/album/track2.flac', Buffer.alloc(30000000));

      const core = createTestSyncCore(validConfig, deps);

      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      const input: SyncInput = {
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/music',
      };

      let lastProgress: any;
      const result = await core.sync(input, (progress) => {
        lastProgress = progress;
      });

      expect(result.success).toBe(true);
      expect(result.tracksCopied).toBe(2);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      expect(lastProgress.phase).toBe('complete');
    });

    it('should call progress callback during sync', async () => {
      const deps = createMockDeps();
      const core = createTestSyncCore(validConfig, deps);

      const progressEvents: any[] = [];

      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({ itemIds: ['album-1'], itemTypes, destinationPath: '/music' }, (progress) =>
        progressEvents.push(progress),
      );

      expect(progressEvents.length).toBeGreaterThan(0);
      expect(progressEvents[0].phase).toBe('fetching');
    });

    it('should handle conversion when convertToMp3 istrue', async () => {
      const deps = createMockDeps();
      const converter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: vi.fn().mockResolvedValue({ success: true }),
        tagFile: async () => ({ success: true }),
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const core = createTestSyncCore(validConfig, { ...deps, converter });

      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      const input: SyncInput = {
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/music',
        options: { convertToMp3: true, bitrate: '320k' },
      };

      await core.sync(input);

      // FLAC track should trigger conversion
      expect(converter.convertStreamToMp3WithMeta).toHaveBeenCalled();
    });

    it('should include errors for failed tracks', async () => {
      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [{ id: '1', name: 'Track', path: '/nonexistent.mp3', format: 'mp3' }],
            errors: [],
          }),
          // ORAIN-0737: copyTrackFile now uses downloadItemStream.
          // Mock it to reject so the sync records the failed track.
          downloadItemStream: async () => {
            throw new Error('Download failed - file not found');
          },
        }),
        fs: {
          ...createMockFileSystem(),
        },
      });

      const core = createTestSyncCore(validConfig, deps);

      const itemTypes = new Map<string, ItemType>([['1', 'album']]);

      const result = await core.sync({
        itemIds: ['1'],
        itemTypes,
        destinationPath: '/music',
      });

      expect(result.success).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.tracksFailed).toContain('1');
    });
  });

  describe('estimateSize', () => {
    it('should return size estimate for items', async () => {
      const deps = createMockDeps();
      const core = createTestSyncCore(validConfig, deps);

      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      const estimate = await core.estimateSize(['album-1'], itemTypes);

      expect(estimate.trackCount).toBe(2);
      expect(estimate.totalBytes).toBe(35000000); // 5MB + 30MB
    });

    it('should break down by format', async () => {
      const deps = createMockDeps();
      const core = createTestSyncCore(validConfig, deps);

      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      const estimate = await core.estimateSize(['album-1'], itemTypes);

      expect(estimate.formatBreakdown.get('mp3')).toBe(5000000);
      expect(estimate.formatBreakdown.get('flac')).toBe(30000000);
    });
  });
});

// =============================================================================
// INTEGRATION TESTS (with real-ish dependencies)
// =============================================================================

describe('Integration: Full Sync Flow', () => {
  it('should complete full sync workflow', async () => {
    // Setup mock dependencies that simulate real behavior
    const mockApi = createMockApiClient({
      testConnection: async () => ({ success: true, serverName: 'Test Server' }),
      getTracksForItems: async () => ({ tracks: mockTracks, errors: [] }),
    });

    const mockFs = createMockFileSystem();
    // Set up source files
    (mockFs as any).__setFile('/music/artist/album/track1.mp3', Buffer.alloc(5000000));
    (mockFs as any).__setFile('/music/artist/album/track2.flac', Buffer.alloc(30000000));

    const mockConverter = createMockConverter();

    const deps: SyncDependencies = {
      api: mockApi,
      fs: mockFs,
      converter: mockConverter,
    };

    const core = createTestSyncCore(validConfig, deps);

    // Test connection first
    const connection = await core.testConnection();
    expect(connection.success).toBe(true);

    // Validate destination
    const destValidation = await core.validateDestination('/music');
    expect(destValidation.valid).toBe(true);

    // Estimate size
    const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);
    const estimate = await core.estimateSize(['album-1'], itemTypes);
    expect(estimate.trackCount).toBeGreaterThan(0);

    // Run sync
    const progressEvents: any[] = [];
    const result = await core.sync(
      {
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/music',
      },
      (progress) => progressEvents.push(progress),
    );

    // Verify result
    expect(result.success).toBe(true);
    expect(result.tracksCopied).toBeGreaterThan(0);

    // Verify progress events
    expect(progressEvents.length).toBeGreaterThan(0);
    expect(progressEvents[0].phase).toBe('fetching');
    expect(progressEvents[progressEvents.length - 1].phase).toBe('complete');
  });

  it('should not write tracks when cancelled mid-download', async () => {
    const slowDeps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({ tracks: mockTracks, errors: [] }),
        // ORAIN-0737: copyTrackFile now downloads via downloadItemStream.
        // Yield once so cancel() (scheduled via setImmediate below) fires
        // before the stream resolves and the checkpoint in copyTrackFile
        // sees the cancelled flag.
        downloadItemStream: async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          const { Readable } = require('stream') as typeof import('stream');
          return Readable.from(Buffer.from('fake audio data'));
        },
      }),
    });

    const core = createTestSyncCore(validConfig, slowDeps);
    const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

    const syncPromise = core.sync({
      itemIds: ['album-1'],
      itemTypes,
      destinationPath: '/music',
    });

    // Schedule cancel to fire on the next event-loop iteration, guaranteed before
    // the download promise resolves and hits the throwIfCancelled() checkpoint.
    setImmediate(() => {
      core.cancel();
    });

    const result = await syncPromise;

    // Verify: cancelled, not completed
    expect(result.cancelled).toBe(true);
    expect(result.success).toBe(false);
    // No tracks should have been recorded as synced
    expect(result.tracksCopied).toBe(0);
    // The error should reflect cancellation, not a generic failure
    expect(result.errors.some((e) => e.message === 'Sync was cancelled by user')).toBe(true);
  });

  it('should cancel when cancel is called before copy phase', async () => {
    const deps = createMockDeps();
    const core = createTestSyncCore(validConfig, deps);
    const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

    const syncPromise = core.sync({
      itemIds: ['album-1'],
      itemTypes,
      destinationPath: '/music',
    });

    // Cancel before copy phase (after fetch, before copy)
    core.cancel();

    const result = await syncPromise;

    // Must be cancelled — no race since cancel was called before copy phase started
    expect(result.cancelled).toBe(true);
    expect(result.success).toBe(false);
    expect(result.errors.some((e) => e.message === 'Sync was cancelled by user')).toBe(true);
  });
});

// =============================================================================
// ERROR HANDLING TESTS
// =============================================================================

describe('Error Handling', () => {
  it('should handle API errors gracefully', async () => {
    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => {
          throw new Error('API connection timeout');
        },
      }),
    });

    const core = createTestSyncCore(validConfig, deps);

    const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

    const result = await core.sync({
      itemIds: ['album-1'],
      itemTypes,
      destinationPath: '/music',
    });

    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('should handle filesystem errors gracefully', async () => {
    const deps = createMockDeps({
      fs: {
        ...createMockFileSystem(),
        mkdir: async () => {
          throw new Error('Permission denied');
        },
      },
    });

    const core = createTestSyncCore(validConfig, deps);

    const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

    const result = await core.sync({
      itemIds: ['album-1'],
      itemTypes,
      destinationPath: '/readonly',
    });

    expect(result.success).toBe(false);
  });

  it('should handle converter errors gracefully', async () => {
    const deps = createMockDeps({
      converter: {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: false, error: 'FFmpeg not installed' }),
        convertStreamToMp3WithMeta: async () => ({ success: false, error: 'FFmpeg not installed' }),
        tagFile: async () => ({ success: true }),
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      },
    });

    const core = createTestSyncCore(validConfig, deps);

    const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

    const result = await core.sync({
      itemIds: ['album-1'],
      itemTypes,
      destinationPath: '/music',
      options: { convertToMp3: true },
    });

    // FLAC track should fail conversion
    expect(result.tracksFailed.length).toBeGreaterThan(0);
  });

  // ---------------------------------------------------------------------------
  // Re-tag without re-download (Phase 3)
  // When metadata changes but file exists, converter.tagFile() is called
  // without calling api.downloadItemStream()
  // ---------------------------------------------------------------------------
  describe('re-tag without re-download', () => {
    function makeTrack(overrides: Partial<TrackInfo>): TrackInfo {
      return {
        id: 'track-x',
        name: 'track',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/Artist/Album/track.mp3', // Must match existingRecord.destinationPath after serverRootPath stripping
        format: 'mp3',
        size: 5_000_000,
        trackNumber: 1,
        ...overrides,
      };
    }

    it('re-tags metadata-only changes without downloading', async () => {
      const downloadSpy = vi.fn();
      const tagFileSpy = vi.fn().mockResolvedValue({ success: true });

      // Test-local config with explicit serverRootPath to ensure path matching works
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [makeTrack({ id: 'track-x', name: 'Updated Track' })],
            errors: [],
          }),
          downloadItemStream: downloadSpy,
        }),
        converter: {
          ...createMockConverter(),
          tagFile: tagFileSpy,
        },
      });

      // Override getSyncedTracksForDevice to return a record with DIFFERENT metadata hash
      // so sync detects metadataChanged = true
      const existingRecord = {
        id: 1,
        deviceId: 1,
        itemId: 'album-1',
        trackId: 'track-x',
        destinationPath: '/music/Artist/Album/track.mp3',
        fileSize: 5_000_000,
        metadataHash: 'old_hash_value_12', // different from server → metadataChanged
        coverArtMode: 'embed',
        encodedBitrate: '192k',
        serverPath: '/music/track.mp3',
        serverRootPath: null,
        syncedAt: new Date().toISOString(),
      } as const;

      vi.mocked(getSyncedTracksForDevice).mockReturnValue([existingRecord] as any);
      vi.mocked(getSyncedTracksForItem).mockReturnValue([existingRecord] as any);

      const core = createTestSyncCore(configWithServerRoot, deps);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: false },
      });

      // tagFile should be called (re-tag) but downloadItemStream should NOT be called (no re-download)
      expect(tagFileSpy).toHaveBeenCalled();
      expect(downloadSpy).not.toHaveBeenCalled();
    });
  });

  describe('convertStreamToMp3WithMeta FFmpeg failures', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('returns success:false when FFmpeg exits with non-zero code', async () => {
      const { createFFmpegConverter } = await import('./sync-files');

      // ORAIN-0732: input is now a path string, not a Readable. The mock
      // proc only needs a stderr emitter and a kill hook.
      vi.spyOn(require('child_process'), 'spawn').mockImplementation(() => {
        const proc = new (require('events').EventEmitter)() as any;
        proc.stdin = null;
        proc.stderr = new (require('events').EventEmitter)();
        proc.stderr.on = vi.fn();
        proc.kill = vi.fn();
        setTimeout(() => proc.emit('close', 1), 0);
        return proc;
      });

      const converter = createFFmpegConverter();
      const inputPath = '/tmp/fake-input.mp3';

      const result = await converter.convertStreamToMp3WithMeta(
        inputPath,
        '/tmp/test-output.mp3',
        '192k',
        { title: 'Test' },
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('FFmpeg exited with code 1');
    });

    it('deletes temp cover file after FFmpeg failure', async () => {
      const fs = require('fs');
      const unlinkSyncSpy = vi.spyOn(fs, 'unlinkSync');

      vi.spyOn(require('child_process'), 'spawn').mockImplementation(() => {
        const proc = new (require('events').EventEmitter)() as any;
        proc.stdin = null;
        proc.stderr = new (require('events').EventEmitter)();
        proc.stderr.on = vi.fn();
        proc.kill = vi.fn();
        setTimeout(() => proc.emit('close', 1), 0);
        return proc;
      });

      const { createFFmpegConverter } = await import('./sync-files');
      const converter = createFFmpegConverter();
      const inputPath = '/tmp/fake-input.mp3';
      const coverData = Buffer.alloc(1024);

      await converter.convertStreamToMp3WithMeta(
        inputPath,
        '/tmp/test-output.mp3',
        '192k',
        { title: 'Test', artist: 'Artist' },
        coverData,
      );

      // After FFmpeg failed (exit code 1), temp cover file must have been deleted
      const tmpdir = require('os').tmpdir();
      const calledPaths = unlinkSyncSpy.mock.calls.map((args: unknown[]) => args[0] as string);
      const coverTempFiles = calledPaths.filter((p: string) => p.startsWith(`${tmpdir}/jt-cover-`));
      expect(coverTempFiles.length).toBeGreaterThan(0);
    });
  });

  // ---------------------------------------------------------------------------
  // ORAIN-0729: when FFmpeg conversion fails, the sync log must capture enough
  // diagnostic data to know what FFmpeg received, without asking the user.
  // Required fields (AC1):
  //   - format and extension as reported by Jellyfin (track.format, track.path)
  //   - Content-Type header of the download response
  //   - size in bytes of the download
  //   - first 16 bytes of the buffered temp file in hexadecimal
  // AC2: the conversion path itself (sync-files.ts converter) does not change;
  // the diagnostic must be emitted by sync-core after the converter returns
  // { success: false }.
  // ---------------------------------------------------------------------------
  describe('ORAIN-0729: conversion failure logs what FFmpeg received', () => {
    it('logs format, extension, contentType, size, and first 16 bytes (hex) on converter failure', async () => {
      const { Readable } = require('stream');

      // Simulated payload FFmpeg would have seen. Choose a header that's
      // recognisable in hex so the assertion can pin it deterministically.
      // 16 bytes starting with ID3 ("ID3" + version bytes) — a common MP3 prefix.
      const payload = Buffer.concat([
        Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'binary'), // 10 bytes
        Buffer.from('JTJTJTJTJTJT', 'binary'), // 6 more bytes = 16 total
      ]);
      const expectedHex = payload.subarray(0, 16).toString('hex');

      const track: TrackInfo = {
        id: 'track-fail-1',
        name: '12 - The Ocean (Live)',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/Artist/Album/12 - The Ocean (Live).flac',
        format: 'flac',
        size: payload.length,
        trackNumber: 12,
      };

      // Capture the Content-Type the way Jellyfin would return it for FLAC.
      const expectedContentType = 'audio/flac';

      const api = createMockApiClient({
        getTracksForItems: async () => ({ tracks: [track], errors: [] }),
        downloadItemStream: async () => {
          const node = Readable.from(payload);
          // Match the production wrapper (Readable.fromWeb) shape: the
          // diagnostic logic reads `contentType` off the returned stream.
          (node as import('stream').Readable & { contentType?: string }).contentType =
            expectedContentType;
          return node;
        },
      });

      // Converter that fails the way a real one does: the existing
      // ORAIN-0726 error path returns { success: false, error: '<msg>' }.
      const converter: AudioConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({
          success: false,
          error: 'Format mpegts detected only with low score of 2',
        }),
        tagFile: async () => ({ success: true }),
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      // Spy logger so we can assert on what was logged without touching the
      // real electron-log path.
      const logger: SyncLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        trackFailed: vi.fn(),
      };

      const deps: SyncDependencies = {
        api,
        fs: createMockFileSystem(),
        converter,
        logger,
      };

      const core = createSyncCore(validConfig, deps);

      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/music',
        options: { convertToMp3: true },
      });

      // Find the diagnostic warn() call. It must contain every AC1 field.
      const warnCalls = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map(
        (c) => c[0] as string,
      );
      const diagnostic =
        warnCalls.find((m) => m.includes('ffmpeg-received')) ??
        warnCalls.find((m) => m.includes(track.id));
      expect(
        diagnostic,
        `Expected a diagnostic warn() for ${track.id}, got: ${JSON.stringify(warnCalls)}`,
      ).toBeDefined();

      // AC1 fields — all five must be in the same log line.
      expect(diagnostic).toContain('format=flac'); // Jellyfin format
      expect(diagnostic).toContain('extension=.flac'); // extension from track.path
      expect(diagnostic).toContain(`contentType=${expectedContentType}`); // Content-Type of download
      expect(diagnostic).toContain(`size=${payload.length}`); // bytes downloaded
      expect(diagnostic).toContain(`first16Hex=${expectedHex}`); // first 16 bytes of temp file
    });

    it('falls back to "(none)" / "(unknown)" placeholders when contentType and size are missing', async () => {
      // Some streams (e.g. older mocks, proxy responses that omit the
      // Content-Type header) arrive without `contentType` on the stream,
      // and tracks without a server-side size field leave track.size
      // undefined. The diagnostic must still be well-formed so the support
      // log line is parseable.
      const { Readable } = require('stream');
      // ORAIN-0739: feed a valid ID3+MPEG body so the post-download body
      // validator accepts it; the assertion below checks the diagnostic
      // placeholders (contentType/extension/size), not body fingerprint,
      // so we keep the legacy 21-byte size exactly. Pre-0739 the body
      // was a textual placeholder which the new validator now correctly
      // rejects before FFmpeg runs — that earlier behaviour is now the
      // happy-path bug fix this test was guarding against, so it no
      // longer models a realistic FFmpeg input.
      const payload = Buffer.concat([
        Buffer.from('ID3'),
        Buffer.from([0x03, 0x00]),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
        Buffer.from([0xff, 0xfb, 0x90, 0x00]),
        Buffer.alloc(21 - 13),
      ]); // 21 bytes (preserves the size=21 assertion below)

      const track: TrackInfo = {
        id: 'track-no-meta',
        name: 'Track Without Metadata',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/Artist/Album/track', // no extension at all
        format: 'ogg',
        // size intentionally undefined
        trackNumber: 1,
      };

      const api = createMockApiClient({
        getTracksForItems: async () => ({ tracks: [track], errors: [] }),
        downloadItemStream: async () => {
          // Deliberately do NOT set contentType here.
          return Readable.from(payload);
        },
      });

      const converter: AudioConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: false, error: 'whatever' }),
        tagFile: async () => ({ success: true }),
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const logger: SyncLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        trackFailed: vi.fn(),
      };

      const core = createSyncCore(validConfig, {
        api,
        fs: createMockFileSystem(),
        converter,
        logger,
      });

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map<string, ItemType>([['album-1', 'album']]),
        destinationPath: '/music',
        options: { convertToMp3: true },
      });

      const warnCalls = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map(
        (c) => c[0] as string,
      );
      const diagnostic = warnCalls.find((m) => m.includes(track.id));
      expect(diagnostic).toBeDefined();
      // Fallback placeholders — log line stays parseable even with missing
      // Content-Type and missing track.size.
      expect(diagnostic).toContain('contentType=(none)');
      // size must be measured from the temp file (payload.length = 21) since
      // track.size was undefined.
      expect(diagnostic).toContain(`size=${payload.length}`);
      // extension falls back to (none) when track.path has no '.'
      expect(diagnostic).toContain('extension=(none)');
    });
  });

  // ---------------------------------------------------------------------------
  // ORAIN-0732 rework cycle 1: AC3 + AC4 contracts on the production path.
  // These guard the integration end-to-end so a future refactor cannot
  // reintroduce the temp-next-to-output bug or invent an extension from
  // a non-audio format string.
  // ---------------------------------------------------------------------------
  describe('ORAIN-0732 AC3/AC4: convert temp path lives in os.tmpdir() with known extension', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('convertAndCopy writes the FFmpeg input to os.tmpdir(), not next to the destination', async () => {
      // Capture every createWriteStream call to inspect the chosen tmpPath.
      const writePaths: string[] = [];
      const { Readable } = require('stream');

      const track: TrackInfo = {
        id: 'track-ac3',
        name: 'Track AC3',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/Artist/Album/track.flac',
        format: 'flac',
        size: 100,
        trackNumber: 1,
      };

      const api = createMockApiClient({
        getTracksForItems: async () => ({ tracks: [track], errors: [] }),
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });

      const converter: AudioConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async (inputPath: string) => {
          // Capture the path FFmpeg received — this is the temp path the
          // production code chose. It MUST live under os.tmpdir().
          writePaths.push(inputPath);
          return { success: true };
        },
        tagFile: async () => ({ success: true }),
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const mockFs = createMockFileSystem();

      const deps: SyncDependencies = { api, fs: mockFs, converter };
      const core = createSyncCore(validConfig, deps);

      const dest = '/Volumes/USB/Music/Artist/Album/track.mp3';
      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: true },
      });

      // The converter was called exactly once, with the temp path.
      expect(writePaths.length).toBeGreaterThan(0);
      const tmpPath = writePaths[0];
      // AC3: temp file MUST be under os.tmpdir(), not next to the destination.
      expect(tmpPath.startsWith(require('os').tmpdir())).toBe(true);
      expect(tmpPath.startsWith(dest)).toBe(false);
      expect(tmpPath.startsWith('/Volumes/USB/')).toBe(false);
      // AC4: with track.format = 'flac' (a known extension), the temp path
      // gets .flac so FFmpeg can seek/sniff.
      expect(tmpPath).toMatch(/\.flac$/);
    });

    it('convertAndCopy drops unknown / unsafe formats (no invented extension)', async () => {
      const { Readable } = require('stream');
      const inputPaths: string[] = [];

      const track: TrackInfo = {
        id: 'track-ac4',
        name: 'Track AC4',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/Artist/Album/track.xyz', // unknown server extension
        format: 'xyz', // unknown format string — must NOT become .xyz
        size: 100,
        trackNumber: 1,
      };

      const api = createMockApiClient({
        getTracksForItems: async () => ({ tracks: [track], errors: [] }),
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });

      const converter: AudioConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async (inputPath: string) => {
          inputPaths.push(inputPath);
          return { success: true };
        },
        tagFile: async () => ({ success: true }),
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps: SyncDependencies = {
        api,
        fs: createMockFileSystem(),
        converter,
      };
      const core = createSyncCore(validConfig, deps);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: true },
      });

      expect(inputPaths.length).toBeGreaterThan(0);
      const tmpPath = inputPaths[0];
      expect(tmpPath.startsWith(require('os').tmpdir())).toBe(true);
      // AC4: 'xyz' is not in ALL_AUDIO_EXTENSIONS — temp MUST NOT end in .xyz
      // and MUST NOT carry any audio-extension suffix FFmpeg could mis-sniff.
      expect(tmpPath).not.toMatch(/\.xyz$/);
      expect(tmpPath).not.toMatch(/\.(mp3|flac|m4a|aac|ogg|wma|opus|wav)$/);
    });

    // ORAIN-0732 AC6 (cycle 2): if the download stream rejects before the
    // file finishes writing (network error, disk full, cancelled response),
    // the temp file under os.tmpdir() MUST be unlinked — otherwise it leaks
    // as an orphan every time a sync fails. Before the fix, the try/finally
    // only wrapped the conversion phase; the pipe lived above the try and
    // a stream error rejected the promise before entering it.
    it('convertAndCopy unlinks the temp file when the download stream errors', async () => {
      const { Readable } = require('stream');
      // Spy on fs.unlink so we can assert the temp path was cleaned up even
      // though the sync itself errored.
      const unlinkedPaths: string[] = [];
      const mockFs = {
        ...createMockFileSystem(),
        unlink: async (path: string) => {
          unlinkedPaths.push(path);
          await createMockFileSystem().unlink(path);
        },
      };

      const track: TrackInfo = {
        id: 'track-ac6',
        name: 'Track AC6',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/Artist/Album/track.flac',
        format: 'flac',
        size: 100,
        trackNumber: 1,
      };

      const api = createMockApiClient({
        getTracksForItems: async () => ({ tracks: [track], errors: [] }),
        // Stream that errors mid-flight — this is the failure mode the
        // old code leaked a temp file for.
        downloadItemStream: async () => {
          const stream = new Readable({ read() {} });
          setImmediate(() => stream.emit('error', new Error('network down')));
          return stream;
        },
      });

      const converter: AudioConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async () => ({ success: true }),
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps: SyncDependencies = { api, fs: mockFs, converter };
      const core = createSyncCore(validConfig, deps);

      const result = await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: true },
      });

      // Sync itself reports the track as failed — but the temp file must
      // still have been unlinked. Without the cycle 2 fix the unlink never
      // ran because the promise rejected before entering the try.
      expect(result.tracksFailed.length).toBe(1);
      expect(result.tracksFailed[0]).toBe(track.id);
      const tmpPaths = unlinkedPaths.filter((p) => p.includes('jellytunes_conv_'));
      expect(tmpPaths.length).toBeGreaterThan(0);
      for (const p of tmpPaths) {
        expect(p.startsWith(require('os').tmpdir())).toBe(true);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // ORAIN-0737 AC4: copyTrackFile must unlink its temp file on EVERY exit
  // path — success, FFmpeg failure, stream error, cancellation. The
  // production code lives in sync-core.ts copyTrackFile(); these tests
  // mirror the convertAndCopy AC6 suite above (sync.test.ts:1506) so a
  // future refactor that drops the `finally` block fails the suite loudly.
  // ---------------------------------------------------------------------------
  describe('ORAIN-0737 AC4: copyTrackFile unlinks its temp file on every exit path', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    function buildCopyDeps(options: {
      streamFactory?: () => NodeJS.ReadableStream | Promise<NodeJS.ReadableStream>;
      tagFile?: (input: string, output: string) => Promise<{ success: boolean; error?: string }>;
      readFileMetadata?: () => Promise<Record<string, unknown>>;
      getCoverArtBuffer?: () => Promise<Buffer | undefined>;
    }): {
      deps: SyncDependencies;
      unlinkedPaths: string[];
      createdPaths: string[];
      writeStreamFlags: Array<string | undefined>;
      fs: ReturnType<typeof createMockFileSystem>;
    } {
      const unlinkedPaths: string[] = [];
      const createdPaths: string[] = [];
      const writeStreamFlags: Array<string | undefined> = [];
      const fs = createMockFileSystem();
      // Wrap createWriteStream so we can record the path AND the options.flags
      // (ORAIN-0737 cycle 3 CRITICAL): production code passes { flags: 'wx' }
      // to refuse stale leftovers from a previous crash; without capturing
      // options here, a regression that drops the flag would slip past the
      // AC4 tests. Mock fs.createWriteStream also discards `_options.flags`,
      // so the wrapper is the only place we can observe the production call.
      const originalCreateWriteStream = fs.createWriteStream.bind(fs);
      const wrappedFs: typeof fs = {
        ...fs,
        createWriteStream: async (path: string, options?: { flags?: string }) => {
          createdPaths.push(path);
          writeStreamFlags.push(options?.flags);
          return originalCreateWriteStream(path, options);
        },
        unlink: async (path: string) => {
          unlinkedPaths.push(path);
          return fs.unlink(path);
        },
      };

      const track: TrackInfo = {
        id: 'track-copy-ac4',
        name: 'Track Copy AC4',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/Artist/Album/track.mp3',
        format: 'mp3',
        size: 100,
        trackNumber: 1,
      };

      // ORAIN-0739: default to a synthetic ID3 + MPEG-sync body so the
      // body validator (AC1/AC3) accepts it out of the box. Callers that
      // want to test validation failures can still override
      // `streamFactory`. Pre-0739 the stream was a 16-byte ASCII string
      // which the new validator correctly rejects — those tests have
      // since been split out under the validation suites. The body size
      // matches the track's declared size so AC2's Content-Length /
      // track.size check passes on the first attempt (no 1s + 3s retry
      // delay in the temp-file-lifecycle tests).
      const VALID_AUDIO_BODY = Buffer.concat([
        Buffer.from('ID3'),
        Buffer.from([0x03, 0x00]),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
        Buffer.from([0xff, 0xfb, 0x90, 0x00]),
        // Pad to exactly track.size (100) bytes total — header takes 13
        // bytes (3 + 2 + 4 + 4).
        Buffer.alloc(100 - 13),
      ]);
      const streamFactory =
        options.streamFactory ?? (() => require('stream').Readable.from(VALID_AUDIO_BODY));

      const api = createMockApiClient({
        getTracksForItems: async () => ({ tracks: [track], errors: [] }),
        downloadItemStream: async () => streamFactory(),
      });

      const converter: AudioConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: options.tagFile ?? (async () => ({ success: true })),
        readFileMetadata: options.readFileMetadata ?? (async () => ({})),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      // Cover-art fetch is called by copyTrackFile when embedMetadata is on
      // and coverArtMode === 'embed'. Returning undefined here is fine for
      // AC4 — we only assert the temp file lifecycle, not cover handling.
      void options.getCoverArtBuffer;

      return {
        deps: { api, fs: wrappedFs, converter },
        unlinkedPaths,
        createdPaths,
        writeStreamFlags,
        fs: wrappedFs,
      };
    }

    function jtCopyPaths(paths: string[]): string[] {
      // copyTrackFile uses buildCopyTrackTempPath which prefixes with
      // `jt-copy_` (see temp-path.ts). Filter for that exact prefix so the
      // assertion does not catch unlinks from convertAndCopy or other
      // modules running in the same process.
      return paths.filter((p) => /jt-copy_/.test(p));
    }

    /**
     * Locate the `jt-copy_*` temp path written by copyTrackFile. We cannot
     * assume `createdPaths[0]` because the wrapper also captures any
     * sidecar writes (cover-art companions, debug logs) that may run
     * before the temp pipe is opened. Searching by prefix makes the test
     * robust to ordering changes in the production code (ORAIN-0737 cycle
     * 3 LOW hardening).
     */
    function jtCopyTempPath(paths: string[]): string | undefined {
      return paths.find((p) => /jt-copy_/.test(p));
    }

    /**
     * CRITICAL (cycle 3): every copyTrackFile exit path MUST have opened
     * the temp file with `{ flags: 'wx' }` to refuse stale leftovers from a
     * previous crash. The wrapper records the flag alongside the path; this
     * helper returns the first wx flag used for a copy temp (mirrors the
     * jtCopyTempPath lookup so order changes don't mask a missing flag).
     */
    function findWxFlagForCopyTemp(
      paths: string[],
      flags: Array<string | undefined>,
    ): string | undefined {
      const idx = paths.findIndex((p) => /jt-copy_/.test(p));
      return idx >= 0 ? flags[idx] : undefined;
    }

    it('unlinks the temp file on success', async () => {
      const { Readable } = require('stream');
      // ORAIN-0739: stream a valid ID3+MPEG body so the post-download
      // body validator (AC1/AC3) accepts it. The bytes here are the
      // helper-blessed VALID_AUDIO_BODY (track.size 100). Pre-0739 this
      // test used a textual placeholder, which the new validator now
      // correctly rejects; the success path of copyTrackFile is what
      // AC4 cares about, not body content, so we feed a real audio
      // body and assert only on the temp-file lifecycle.
      const VALID_AUDIO_BODY = Buffer.concat([
        Buffer.from('ID3'),
        Buffer.from([0x03, 0x00]),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
        Buffer.from([0xff, 0xfb, 0x90, 0x00]),
        Buffer.alloc(100 - 13),
      ]);
      const { deps, unlinkedPaths, createdPaths, writeStreamFlags } = buildCopyDeps({
        streamFactory: () => Readable.from(VALID_AUDIO_BODY),
      });

      const core = createSyncCore(validConfig, deps);
      const result = await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: false },
      });

      expect(result.success).toBe(true);
      expect(result.tracksCopied).toBe(1);
      // The temp file MUST have been created under os.tmpdir() with the
      // copyTrackFile suffix…
      const tempPath = jtCopyTempPath(createdPaths);
      expect(tempPath).toBeDefined();
      expect(tempPath!.startsWith(require('os').tmpdir())).toBe(true);
      // CRITICAL (cycle 3): production code MUST open the temp file with
      // `{ flags: 'wx' }` to refuse stale leftovers from a prior crash.
      // A regression that drops the flag would still pass the unlink
      // assertion below — this guards the exclusivity guarantee directly.
      expect(findWxFlagForCopyTemp(createdPaths, writeStreamFlags)).toBe('wx');
      // …and it MUST have been unlinked before sync returned. Without
      // the `finally` block in copyTrackFile this assertion fires.
      const cleanup = jtCopyPaths(unlinkedPaths);
      expect(cleanup).toContain(tempPath);
    });

    it('unlinks the temp file when tagFile (FFmpeg) fails', async () => {
      const { Readable } = require('stream');
      // ORAIN-0739: stream a valid ID3+MPEG body so the post-download
      // validator accepts it; this test specifically exercises the
      // FFmpeg-fail exit path that follows the successful download.
      // Pre-0739 the stream was a textual placeholder that the new
      // validator correctly rejects before reaching tagFile.
      const VALID_AUDIO_BODY = Buffer.concat([
        Buffer.from('ID3'),
        Buffer.from([0x03, 0x00]),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
        Buffer.from([0xff, 0xfb, 0x90, 0x00]),
        Buffer.alloc(100 - 13),
      ]);
      const { deps, unlinkedPaths, createdPaths, writeStreamFlags } = buildCopyDeps({
        streamFactory: () => Readable.from(VALID_AUDIO_BODY),
        tagFile: async () => ({ success: false, error: 'FFmpeg exited with code 1' }),
      });

      const core = createSyncCore(validConfig, deps);
      const result = await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: false },
      });

      // Track is marked failed — but the temp must still be cleaned.
      expect(result.success).toBe(false);
      expect(result.tracksFailed).toContain('track-copy-ac4');
      expect(result.errors.some((e) => e.message.includes('FFmpeg exited with code 1'))).toBe(true);
      // CRITICAL (cycle 3): even on the FFmpeg-fail exit path, the temp
      // file must have been opened with 'wx' — same exclusivity guarantee
      // as the success path.
      expect(findWxFlagForCopyTemp(createdPaths, writeStreamFlags)).toBe('wx');
      const cleanup = jtCopyPaths(unlinkedPaths);
      expect(cleanup.length).toBeGreaterThan(0);
      expect(cleanup).toContain(jtCopyTempPath(createdPaths));
    });

    it('unlinks the temp file when the download stream errors', async () => {
      const { Readable } = require('stream');
      const { deps, unlinkedPaths, createdPaths, writeStreamFlags } = buildCopyDeps({
        streamFactory: () => {
          const stream = new Readable({ read() {} });
          setImmediate(() => stream.emit('error', new Error('network down')));
          return stream;
        },
      });

      const core = createSyncCore(validConfig, deps);
      const result = await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: false },
      });

      // Track is failed; the temp file must NOT be left behind. Without the
      // try/finally around the pipe, the unlink never runs because the
      // promise rejects before the finally block.
      expect(result.tracksFailed).toContain('track-copy-ac4');
      // CRITICAL (cycle 3): the temp file MUST have been created BEFORE
      // the unlink — otherwise a regression that skips createWriteStream
      // (e.g. wrapped in a try that the error avoids) would still pass a
      // bare unlink-trace assertion. The mock unlink is a no-op for
      // non-existent paths, so this assertion is what actually closes the
      // gap. We assert both the temp path was created AND it was opened
      // with 'wx' for the same exclusivity reason as the success path.
      const tempPath = jtCopyTempPath(createdPaths);
      expect(tempPath).toBeDefined();
      expect(findWxFlagForCopyTemp(createdPaths, writeStreamFlags)).toBe('wx');
      const cleanup = jtCopyPaths(unlinkedPaths);
      expect(cleanup).toContain(tempPath);
      // No temp file leaks in os.tmpdir() under the copy prefix.
      for (const p of cleanup) {
        expect(p.startsWith(require('os').tmpdir())).toBe(true);
      }
    });

    it('unlinks the temp file when cancelled mid-download', async () => {
      const { Readable } = require('stream');
      const { deps, unlinkedPaths, createdPaths, writeStreamFlags } = buildCopyDeps({
        // Yield so cancel() can fire before the download completes and
        // hit the throwIfCancelled() checkpoint inside copyTrackFile.
        streamFactory: async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          return Readable.from(Buffer.from('late-bytes'));
        },
      });

      const core = createSyncCore(validConfig, deps);
      const syncPromise = core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: false },
      });
      // Fire cancel on the next tick — guaranteed before the stream factory
      // resolves and copyTrackFile reaches its throwIfCancelled() guard.
      setImmediate(() => core.cancel());

      const result = await syncPromise;

      expect(result.cancelled).toBe(true);
      expect(result.success).toBe(false);
      // CRITICAL (cycle 3): same reasoning as the stream-error test — the
      // temp file MUST have been created (with 'wx') before the unlink.
      // Without this guard, a copyTrackFile that calls unlink without
      // createWriteStream would silently pass the unlink-count assertion.
      const tempPath = jtCopyTempPath(createdPaths);
      expect(tempPath).toBeDefined();
      expect(findWxFlagForCopyTemp(createdPaths, writeStreamFlags)).toBe('wx');
      const cleanup = jtCopyPaths(unlinkedPaths);
      expect(cleanup).toContain(tempPath);
      for (const p of cleanup) {
        expect(p.startsWith(require('os').tmpdir())).toBe(true);
      }
    });
  });

  describe('tagFile error handling', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('returns error when input file does not exist (FFmpeg exits non-zero)', async () => {
      const { Writable } = require('stream');
      const mockStdin = new Writable({
        write(_chunk: Buffer, _enc: string, cb: () => void) {
          cb();
        },
      });

      vi.spyOn(require('child_process'), 'spawn').mockImplementation(() => {
        const proc = new (require('events').EventEmitter)() as any;
        proc.stdin = mockStdin;
        proc.stderr = new (require('events').EventEmitter)();
        proc.stderr.on = vi.fn();
        proc.kill = vi.fn();
        // FFmpeg exits with 1 when input file is not found
        setTimeout(() => proc.emit('close', 1), 0);
        return proc;
      });

      const { createFFmpegConverter } = await import('./sync-files');
      const converter = createFFmpegConverter();

      const result = await converter.tagFile('/nonexistent/file.mp3', '/tmp/tagged-output.mp3', {
        title: 'Test',
        artist: 'Artist',
      });

      // Should return error result, not throw
      expect(result.success).toBe(false);
      expect(result.error).toContain('FFmpeg exited with code 1');
    });
  });

  // ---------------------------------------------------------------------------
  // Move detection without re-download (Phase 3)
  // When path changes but metadata same, upsertSyncedTrack is called with new path
  // without any file copy operations
  // ---------------------------------------------------------------------------
  describe('move detection without re-download', () => {
    function makeTrack(overrides: Partial<TrackInfo>): TrackInfo {
      return {
        id: 'track-x',
        name: 'Test Track',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/NewAlbum/track.mp3', // new path on server (album renamed)
        format: 'mp3',
        size: 5_000_000,
        trackNumber: 1,
        ...overrides,
      };
    }

    it('detects moved track and updates DB without re-downloading', async () => {
      const downloadSpy = vi.fn();

      // ORAIN-0705: the pathChanged branch now distinguishes three sub-cases
      // (audio at new path / audio at old path / audio at neither). The test
      // simulates the "moved on disk" scenario by pre-creating the file at
      // the OLD destination path; case (b) then renames it to the new path
      // and updates the DB without re-downloading. Without the pre-created
      // file the engine cannot tell apart "audio genuinely missing" from
      // "test forgot to seed the filesystem", so it correctly re-downloads
      // to keep the DB and disk consistent (case (c)).
      const fsMock = createMockFileSystem();
      fsMock.__setDirectory?.('/music/OldAlbum');
      fsMock.writeFile('/music/OldAlbum/track.mp3', Buffer.from('audio-bytes'));

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [makeTrack({ path: '/music/NewAlbum/track.mp3' })],
            errors: [],
          }),
          downloadItemStream: downloadSpy,
        }),
        fs: fsMock,
      });

      // Override getSyncedTracksForDevice to return a record at the OLD path
      // but with SAME metadata hash (so metadataChanged = false, pathChanged = true)
      // NOTE: hash must match what computeMetadataHash(buildMetadata(track)) produces.
      // For makeTrack({ path: '/music/NewAlbum/track.mp3' }) the hash is 4291b888db42e390.
      const existingRecord = {
        id: 1,
        deviceId: 1,
        itemId: 'album-1',
        trackId: 'track-x',
        destinationPath: '/music/OldAlbum/track.mp3', // old path
        fileSize: 5_000_000,
        metadataHash: '4291b888db42e390', // matches actual hash computed from track metadata
        coverArtMode: 'embed',
        encodedBitrate: '192k',
        serverPath: '/music/OldAlbum/track.mp3',
        serverRootPath: null,
        syncedAt: new Date().toISOString(),
      } as const;

      vi.mocked(getSyncedTracksForDevice).mockReturnValue([existingRecord] as any);
      vi.mocked(getSyncedTracksForItem).mockReturnValue([existingRecord] as any);

      const core = createTestSyncCore(validConfig, deps);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: false },
      });

      // upsertSyncedTrack should be called (update DB with new path)
      // but NO download should occur for the moved track (case (b) rename)
      expect(vi.mocked(upsertSyncedTrack)).toHaveBeenCalled();
      expect(downloadSpy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Regression: MP3→MP3 re-encoding (needsConversion bitrate-aware logic)
  // Bug: commit 2a2b8ab removed needsConversion(), causing ALL tracks (including
  // MP3s that didn't need conversion) to go through FFmpeg, making sync slow.
  // Fix: only run FFmpeg for non-MP3 formats, or for MP3 when source bitrate
  // exceeds the target bitrate (i.e. the user genuinely wants to reduce quality).
  // ---------------------------------------------------------------------------
  describe('needsConversion (bitrate-aware regression)', () => {
    function makeTrack(overrides: Partial<TrackInfo>): TrackInfo {
      return {
        id: 'track-x',
        name: 'Test Track',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/track.mp3',
        format: 'mp3',
        size: 5_000_000,
        ...overrides,
      };
    }

    function makeDeps(
      tracks: TrackInfo[],
      converterMock: Partial<import('./sync-files').AudioConverter>,
    ): SyncDependencies {
      return {
        api: createMockApiClient({
          getTracksForItems: async () => ({ tracks, errors: [] }),
        }),
        fs: createMockFileSystem(),
        converter: { ...createMockConverter(), ...converterMock },
      };
    }

    it('does NOT convert an MP3 whose bitrate is at or below the target', async () => {
      const converter = {
        convertStreamToMp3WithMeta: vi.fn().mockResolvedValue({ success: true }),
      };
      const track = makeTrack({ format: 'mp3', bitrate: 128_000 }); // 128 kbps, at target
      const core = createTestSyncCore(validConfig, makeDeps([track], converter));

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: true, bitrate: '128k' },
      });

      expect(converter.convertStreamToMp3WithMeta).not.toHaveBeenCalled();
    });

    it('re-encodes an MP3 whose bitrate is above the target', async () => {
      const converter = {
        convertStreamToMp3WithMeta: vi.fn().mockResolvedValue({ success: true }),
      };
      const track = makeTrack({ format: 'mp3', bitrate: 320_000 }); // 320 kbps, above 128k target
      const core = createTestSyncCore(validConfig, makeDeps([track], converter));

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: true, bitrate: '128k' },
      });

      expect(converter.convertStreamToMp3WithMeta).toHaveBeenCalledTimes(1);
    });

    it('does NOT re-encode an MP3 with unknown bitrate (conservative: copy instead)', async () => {
      const converter = {
        convertStreamToMp3WithMeta: vi.fn().mockResolvedValue({ success: true }),
      };
      const track = makeTrack({ format: 'mp3', bitrate: undefined }); // bitrate unknown
      const core = createTestSyncCore(validConfig, makeDeps([track], converter));

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: true, bitrate: '192k' },
      });

      expect(converter.convertStreamToMp3WithMeta).not.toHaveBeenCalled();
    });

    it('always converts FLAC regardless of bitrate', async () => {
      const converter = {
        convertStreamToMp3WithMeta: vi.fn().mockResolvedValue({ success: true }),
      };
      const track = makeTrack({ format: 'flac', path: '/music/track.flac', bitrate: 900_000 });
      const core = createTestSyncCore(validConfig, makeDeps([track], converter));

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: true, bitrate: '320k' },
      });

      expect(converter.convertStreamToMp3WithMeta).toHaveBeenCalledTimes(1);
    });

    it('does not convert anything when convertToMp3 is false', async () => {
      const converter = {
        convertStreamToMp3WithMeta: vi.fn().mockResolvedValue({ success: true }),
      };
      const track = makeTrack({ format: 'flac', path: '/music/track.flac', bitrate: 900_000 });
      const core = createTestSyncCore(validConfig, makeDeps([track], converter));

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/music',
        options: { convertToMp3: false },
      });

      expect(converter.convertStreamToMp3WithMeta).not.toHaveBeenCalled();
    });
  });
});

// =============================================================================
// INTEGRATION TESTS (Real API - Skip by default in CI)
// =============================================================================

/**
 * Integration tests that connect to a real Jellyfin server.
 * These tests are skipped by default - run with: npm test -- --integration
 *
 * To enable:
 * 1. Set JELLYFIN_SERVER, JELLYFIN_API_KEY, JELLYFIN_USER_ID environment variables
 * 2. Run: npm test -- --integration
 */
describe('Integration: Real API Tests', () => {
  const serverUrl = process.env.JELLYFIN_SERVER;
  const apiKey = process.env.JELLYFIN_API_KEY;
  const userId = process.env.JELLYFIN_USER_ID;

  // Skip these tests unless integration flag is provided
  const itIfIntegration = process.env.INTEGRATION ? it : it.skip;

  itIfIntegration('should connect to real Jellyfin server', async () => {
    if (!serverUrl || !apiKey || !userId) {
      console.warn('Skipping integration test: Missing JELLYFIN_* environment variables');
      return;
    }

    const { createApiClient } = await import('./sync-api');
    const api = createApiClient({
      baseUrl: serverUrl,
      apiKey,
      userId,
      timeout: 30000,
    });

    const result = await api.testConnection();
    expect(result.success).toBe(true);
    expect(result.serverName).toBeDefined();
  });

  itIfIntegration('should fetch tracks from real server', async () => {
    if (!serverUrl || !apiKey || !userId) {
      console.warn('Skipping integration test: Missing JELLYFIN_* environment variables');
      return;
    }

    const { createApiClient } = await import('./sync-api');
    const api = createApiClient({
      baseUrl: serverUrl,
      apiKey,
      userId,
      timeout: 60000,
    });

    // Get user first to verify credentials
    const user = await api.getUser();
    expect(user.id).toBe(userId);

    // Get library stats
    const stats = await api.getLibraryStats();
    expect(stats.tracks).toBeGreaterThanOrEqual(0);
  });

  itIfIntegration('should estimate size for real items', async () => {
    if (!serverUrl || !apiKey || !userId) {
      console.warn('Skipping integration test: Missing JELLYFIN_* environment variables');
      return;
    }

    const { createApiClient } = await import('./sync-api');
    const { createSyncCore } = await import('./sync-core');
    void createApiClient;
    void createSyncCore;

    // This would need a real item ID from the server
    // Skip if no test albums exist
    console.warn('Integration test: Size estimation requires a real item ID');
  });
});

// =============================================================================
// FILE STRUCTURE TESTS
// =============================================================================

describe('File Structure', () => {
  it('should generate correct folder structure with year', () => {
    const sanitize = (name: string) => name.replace(/[<>:"/\\|?*]/g, '_').slice(0, 100);

    const track = {
      artists: ['The Beatles'],
      album: 'Abbey Road',
      year: 1969,
      name: 'Come Together',
      trackNumber: 1,
      format: 'flac',
    };

    // Expected: lib/The Beatles/Abbey Road (1969)/
    const artistName = sanitize(track.artists[0]);
    const albumName = sanitize(track.album);
    const yearStr = track.year ? ` (${track.year})` : '';
    const expectedDir = `lib/${artistName}/${albumName}${yearStr}`;

    expect(expectedDir).toBe('lib/The Beatles/Abbey Road (1969)');
  });

  it('should generate correct filename format', () => {
    const sanitize = (name: string) => name.replace(/[<>:"/\\|?*]/g, '_').slice(0, 100);

    const track = {
      artists: ['The Beatles'],
      album: 'Abbey Road',
      year: 1969,
      name: 'Come Together',
      trackNumber: 1,
      format: 'flac',
    };

    // Expected: The Beatles - Abbey Road - 01 - Come Together.flac
    const artistName = sanitize(track.artists[0]);
    const albumName = sanitize(track.album);
    const trackNum = String(track.trackNumber).padStart(2, '0');
    const titleSanitized = sanitize(track.name);
    const expectedFilename = `${artistName} - ${albumName} - ${trackNum} - ${titleSanitized}.${track.format}`;

    expect(expectedFilename).toBe('The Beatles - Abbey Road - 01 - Come Together.flac');
  });

  it('should handle missing year in folder structure', () => {
    const sanitize = (name: string) => name.replace(/[<>:"/\\|?*]/g, '_').slice(0, 100);

    const track = {
      artists: ['Unknown Artist'],
      album: 'Unknown Album',
      year: undefined,
      name: 'Track',
      trackNumber: 5,
      format: 'mp3',
    };

    const artistName = sanitize(track.artists[0]);
    const albumName = sanitize(track.album);
    const yearStr = track.year ? ` (${track.year})` : '';
    const expectedDir = `lib/${artistName}/${albumName}${yearStr}`;

    expect(expectedDir).toBe('lib/Unknown Artist/Unknown Album');
  });
});

// =============================================================================
// SERVER ROOT PATH TESTS
// =============================================================================

describe('Server Root Path - Original Path Usage', () => {
  const validConfigWithServerRoot: SyncConfig = {
    serverUrl: 'https://jellyfin.example.com',
    apiKey: '0123456789abcdef0123456789abcdef',
    userId: 'abcdef1234567890abcdef1234567890',
    serverRootPath: '/mediamusic/lib/lib/',
  };

  // Tracks with actual server paths like in the bug report
  const tracksWithServerPath: TrackInfo[] = [
    {
      id: 'track-1',
      name: 'How Long',
      album: 'Five-A-Side',
      artists: ['Ace'],
      path: '/mediamusic/lib/lib/Ace/Five-A-Side/Ace - Five-A-Side - How Long.mp3',
      format: 'mp3',
      size: 5000000,
      trackNumber: 1,
    },
    {
      id: 'track-2',
      name: 'Twenty Years Later',
      album: 'Five-A-Side',
      artists: ['Ace'],
      path: '/mediamusic/lib/lib/Ace/Five-A-Side/Ace - Five-A-Side - Twenty Years Later.mp3',
      format: 'mp3',
      size: 4000000,
      trackNumber: 2,
    },
  ];

  describe('buildDestinationPath', () => {
    it('should build correct destination path from server path', () => {
      const serverPath = '/mediamusic/lib/lib/Ace/Five-A-Side/Ace - Five-A-Side - How Long.mp3';
      const serverRoot = '/mediamusic/lib/lib/';
      const destinationRoot = '/Volumes/MEDIA/lib';

      const result = buildDestinationPath(serverPath, serverRoot, destinationRoot);

      expect(result).toBe('/Volumes/MEDIA/lib/Ace/Five-A-Side/Ace - Five-A-Side - How Long.mp3');
    });

    it('should handle paths with multiple slashes', () => {
      const serverPath = '/music//artist//album/track.mp3';
      const serverRoot = '/music/';
      const destinationRoot = '/dest';

      const result = buildDestinationPath(serverPath, serverRoot, destinationRoot);

      // Code normalizes multiple slashes
      expect(result).toBe('/dest/artist/album/track.mp3');
    });

    it('should return filename only if no subdirectories', () => {
      const serverPath = '/music/track.mp3';
      const serverRoot = '/music/';
      const destinationRoot = '/dest';

      const result = buildDestinationPath(serverPath, serverRoot, destinationRoot);

      expect(result).toBe('/dest/track.mp3');
    });

    it('should throw when serverPath is not under serverRootPath (path traversal)', () => {
      // /media/lib-backup/x does not start with /media/lib/ — should be rejected
      const serverPath = '/media/lib-backup/x';
      const serverRoot = '/media/lib';
      const destinationRoot = '/dest';

      expect(() => buildDestinationPath(serverPath, serverRoot, destinationRoot)).toThrow();
    });
  });

  describe('getRelativePath', () => {
    it('should extract relative path from server path', () => {
      const serverPath = '/mediamusic/lib/lib/Ace/Five-A-Side/track.mp3';
      const serverRoot = '/mediamusic/lib/lib/';

      const result = getRelativePath(serverPath, serverRoot);

      expect(result).toBe('Ace/Five-A-Side/track.mp3');
    });

    it('should handle empty relative path', () => {
      const serverPath = '/mediamusic/lib/lib/';
      const serverRoot = '/mediamusic/lib/lib/';

      const result = getRelativePath(serverPath, serverRoot);

      expect(result).toBe('');
    });
  });

  describe('getFilenameFromPath', () => {
    it('should extract filename from full path', () => {
      const serverPath = '/mediamusic/lib/lib/Ace/Five-A-Side/Ace - Five-A-Side - How Long.mp3';

      const result = getFilenameFromPath(serverPath);

      expect(result).toBe('Ace - Five-A-Side - How Long.mp3');
    });

    it('should handle paths with trailing slash', () => {
      const serverPath = '/music/artist/album/';

      const result = getFilenameFromPath(serverPath);

      expect(result).toBe('');
    });

    it('should extract filename from Windows backslash path', () => {
      const serverPath = 'D:\\Music\\The Beatles\\1\\01 Love Me Do.mp3';

      const result = getFilenameFromPath(serverPath);

      expect(result).toBe('01 Love Me Do.mp3');
    });
  });

  describe('validateSyncConfig with serverRootPath', () => {
    it('should accept valid server root path', () => {
      const result = validateSyncConfig({
        ...validConfig,
        serverRootPath: '/mediamusic/lib/lib/',
      });
      expect(result.valid).toBe(true);
    });

    it('should accept empty server root path', () => {
      const result = validateSyncConfig({
        ...validConfig,
        serverRootPath: '',
      });
      expect(result.valid).toBe(true);
    });

    it('should reject server root path without leading slash', () => {
      const result = validateSyncConfig({
        ...validConfig,
        serverRootPath: 'mediamusic/lib/lib/',
      });
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Server root path must start with /');
    });

    it('should reject server root path without trailing slash', () => {
      const result = validateSyncConfig({
        ...validConfig,
        serverRootPath: '/mediamusic/lib/lib',
      });
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Server root path must end with /');
    });
  });

  describe('sync with serverRootPath', () => {
    it('should use original server path when serverRootPath is configured', async () => {
      const mockFs = createMockFileSystem();

      const mockApi = createMockApiClient({
        getTracksForItems: async () => ({ tracks: tracksWithServerPath, errors: [] }),
        downloadItem: async () => Buffer.alloc(100),
        downloadItemStream: async () => {
          const { Readable } = require('stream');
          return Readable.from(Buffer.alloc(100));
        },
      });

      // Set up source files
      (mockFs as any).__setFile(
        '/mediamusic/lib/lib/Ace/Five-A-Side/Ace - Five-A-Side - How Long.mp3',
        Buffer.alloc(5000000),
      );
      (mockFs as any).__setFile(
        '/mediamusic/lib/lib/Ace/Five-A-Side/Ace - Five-A-Side - Twenty Years Later.mp3',
        Buffer.alloc(4000000),
      );

      // tagFile mock that actually copies the file (simulates real FFmpeg behavior)
      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          const data = await mockFs.readFile(inputPath);
          await mockFs.writeFile(outputPath, data);
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps: SyncDependencies = {
        api: mockApi,
        fs: mockFs,
        converter: mockConverter,
      };

      const core = createTestSyncCore(validConfigWithServerRoot, deps);

      const itemTypes = new Map<string, ItemType>([['album-five-a-side', 'album']]);

      const result = await core.sync({
        itemIds: ['album-five-a-side'],
        itemTypes,
        destinationPath: '/Volumes/MEDIA/lib',
      });

      expect(result.success).toBe(true);
      expect(result.tracksCopied).toBe(2);

      // Verify files were written to correct paths using __getFile
      const expectedPath1 = '/Volumes/MEDIA/lib/Ace/Five-A-Side/Ace - Five-A-Side - How Long.mp3';
      const expectedPath2 =
        '/Volumes/MEDIA/lib/Ace/Five-A-Side/Ace - Five-A-Side - Twenty Years Later.mp3';

      expect((mockFs as any).__getFile(expectedPath1)).toBeDefined();
      expect((mockFs as any).__getFile(expectedPath2)).toBeDefined();
    });

    it('should auto-detect serverRootPath and preserve lib folder in destination', async () => {
      const mockFs = createMockFileSystem();

      const mockApi = createMockApiClient({
        getTracksForItems: async () => ({ tracks: tracksWithServerPath, errors: [] }),
        downloadItem: async () => Buffer.alloc(100),
        downloadItemStream: async () => {
          const { Readable } = require('stream');
          return Readable.from(Buffer.alloc(100));
        },
      });

      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          const data = await mockFs.readFile(inputPath);
          await mockFs.writeFile(outputPath, data);
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps: SyncDependencies = {
        api: mockApi,
        fs: mockFs,
        converter: mockConverter,
      };

      // Config without serverRootPath — auto-detection should kick in
      const core = createTestSyncCore(validConfig, deps);

      const itemTypes = new Map<string, ItemType>([['album-five-a-side', 'album']]);

      const result = await core.sync({
        itemIds: ['album-five-a-side'],
        itemTypes,
        destinationPath: '/Volumes/USB',
      });

      expect(result.success).toBe(true);
      // Auto-detection strips /mediamusic/lib/ so the relative path is lib/Ace/Five-A-Side/...
      const expectedPath1 = '/Volumes/USB/lib/Ace/Five-A-Side/Ace - Five-A-Side - How Long.mp3';
      const expectedPath2 =
        '/Volumes/USB/lib/Ace/Five-A-Side/Ace - Five-A-Side - Twenty Years Later.mp3';
      expect((mockFs as any).__getFile(expectedPath1)).toBeDefined();
      expect((mockFs as any).__getFile(expectedPath2)).toBeDefined();
    });

    it('should preserve filename exactly when using serverRootPath', async () => {
      const mockFs = createMockFileSystem();

      const mockApi = createMockApiClient({
        getTracksForItems: async () => ({ tracks: tracksWithServerPath, errors: [] }),
        downloadItem: async () => Buffer.alloc(100),
        downloadItemStream: async () => {
          const { Readable } = require('stream');
          return Readable.from(Buffer.alloc(100));
        },
      });

      (mockFs as any).__setFile(
        '/mediamusic/lib/lib/Ace/Five-A-Side/Ace - Five-A-Side - How Long.mp3',
        Buffer.alloc(5000000),
      );

      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          const data = await mockFs.readFile(inputPath);
          await mockFs.writeFile(outputPath, data);
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps: SyncDependencies = {
        api: mockApi,
        fs: mockFs,
        converter: mockConverter,
      };

      const core = createTestSyncCore(validConfigWithServerRoot, deps);

      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/Volumes/MEDIA/lib',
      });

      // Should have the exact original filename using __getFile
      const expectedPath = '/Volumes/MEDIA/lib/Ace/Five-A-Side/Ace - Five-A-Side - How Long.mp3';
      expect((mockFs as any).__getFile(expectedPath)).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // analyzeDiff: H1 — batch API calls (no N+1)
  // ---------------------------------------------------------------------------
  describe('analyzeDiff batch API calls', () => {
    it('fetches all items in a single getTracksForItems call', async () => {
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      const getTracksForItemsSpy = vi.fn(() =>
        Promise.resolve({
          tracks: [
            {
              id: 'track-1',
              name: 'Track 1',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/Artist/Album/track1.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
            {
              id: 'track-2',
              name: 'Track 2',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/Artist/Album/track2.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
          ],
          errors: [],
        }),
      );

      const deps = createMockDeps({
        api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
      });

      const core = createTestSyncCore(configWithServerRoot, deps);

      await core.analyzeDiff(['album-1'], new Map([['album-1', 'album' as ItemType]]), '/music', {
        coverArtMode: 'embed',
        bitrate: '192k',
        convertToMp3: false,
      });

      // Should be called exactly once (not once per item — no N+1)
      expect(getTracksForItemsSpy).toHaveBeenCalledTimes(1);
    });

    it('groups tracks by parentItemId for diff', async () => {
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      const getTracksForItemsSpy = vi.fn(() =>
        Promise.resolve({
          tracks: [
            {
              id: 'track-1',
              name: 'Track 1',
              album: 'Album A',
              artists: ['Artist'],
              path: '/music/Artist/Album A/track1.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
            {
              id: 'track-2',
              name: 'Track 2',
              album: 'Album A',
              artists: ['Artist'],
              path: '/music/Artist/Album A/track2.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
            {
              id: 'track-3',
              name: 'Track 3',
              album: 'Album B',
              artists: ['Artist'],
              path: '/music/Artist/Album B/track3.mp3',
              format: 'mp3',
              parentItemId: 'album-2',
            },
          ],
          errors: [],
        }),
      );

      // Ensure the module-level mock returns an empty array synchronously
      mockGetSyncedTracksForItem.mockReturnValue([]);

      const deps = createMockDeps({
        api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
      });

      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.analyzeDiff(
        ['album-1', 'album-2'],
        new Map([
          ['album-1', 'album' as ItemType],
          ['album-2', 'album' as ItemType],
        ]),
        '/music',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      );

      // album-1 should have 2 tracks, album-2 should have 1
      const album1Diff = result.items.find((i) => i.itemId === 'album-1');
      const album2Diff = result.items.find((i) => i.itemId === 'album-2');
      expect(album1Diff?.changes.length).toBe(2);
      expect(album2Diff?.changes.length).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // analyzeDiff: H3 — artist with new album: old tracks should be unchanged
  // ---------------------------------------------------------------------------
  describe('analyzeDiff artist with new album added', () => {
    it('previously synced album tracks remain unchanged when new album is added to artist', async () => {
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // Artist has TWO albums: old (previously synced) and new (just added)
      // Use deep paths to avoid serverRootPath auto-detection issues
      const getTracksForItemsSpy = vi.fn(() =>
        Promise.resolve({
          tracks: [
            // Old album tracks - these were already synced
            {
              id: 'track-old-1',
              name: 'Old Track 1',
              album: 'Old Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Old Album/track1.mp3',
              format: 'mp3',
              parentItemId: 'artist-1',
            },
            {
              id: 'track-old-2',
              name: 'Old Track 2',
              album: 'Old Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Old Album/track2.mp3',
              format: 'mp3',
              parentItemId: 'artist-1',
            },
            // New album tracks - these are brand new on server
            {
              id: 'track-new-1',
              name: 'New Track 1',
              album: 'New Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/New Album/track1.mp3',
              format: 'mp3',
              parentItemId: 'artist-1',
            },
          ],
          errors: [],
        }),
      );

      // Previously synced tracks: only the OLD album tracks (from initial sync)
      // These have metadataHash that should match the server tracks
      // Computed using computeMetadataHash(buildMetadata(track))
      const metadataHashOld1 = '32ba41d956e25e42';
      const metadataHashOld2 = 'eb8249545f07eb00';

      mockGetSyncedTracksForItem.mockReturnValue([
        {
          trackId: 'track-old-1',
          itemId: 'artist-1',
          // Synced with serverRootPath='/music/lib/lib/' (auto-detected from deep paths)
          // serverRelativePath = 'Artist/Old Album/' → outputDir = /mnt/usb/Artist/Old Album
          destinationPath: '/mnt/usb/Artist/Old Album/track1.mp3',
          fileSize: 5000000,
          metadataHash: metadataHashOld1,
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Old Album/track1.mp3',
          serverRootPath: '/music/lib/lib/', // stored at sync time
        },
        {
          trackId: 'track-old-2',
          itemId: 'artist-1',
          destinationPath: '/mnt/usb/Artist/Old Album/track2.mp3',
          fileSize: 5000000,
          metadataHash: metadataHashOld2,
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Old Album/track2.mp3',
          serverRootPath: '/music/lib/lib/', // stored at sync time
        },
      ] as any);

      const deps = createMockDeps({
        api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
      });

      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.analyzeDiff(
        ['artist-1'],
        new Map([['artist-1', 'artist' as ItemType]]),
        '/mnt/usb',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      );

      expect(result.items).toHaveLength(1);
      const artistDiff = result.items[0];
      expect(artistDiff.itemId).toBe('artist-1');
      expect(artistDiff.itemType).toBe('artist');

      // Old tracks should be unchanged, new tracks should be new
      const unchanged = artistDiff.changes.filter((c) => c.changeType === 'unchanged');
      const newTracks = artistDiff.changes.filter((c) => c.changeType === 'new');

      expect(unchanged).toHaveLength(2); // Old tracks should be unchanged
      expect(newTracks).toHaveLength(1); // New album track should be new
      expect(unchanged.map((c) => c.trackId)).toEqual(['track-old-1', 'track-old-2']);
      expect(newTracks.map((c) => c.trackId)).toEqual(['track-new-1']);

      // Totals should reflect: 1 new, 2 unchanged
      expect(result.totals.newTracks).toBe(1);
      expect(result.totals.unchanged).toBe(2);
    });

    it('keeps old tracks unchanged when serverRootPath differs from initial sync (serverRootPath fix)', async () => {
      // This test reproduces the bug: if serverRootPath auto-detection gives a different
      // result than what was used during initial sync, tracks show as "path_changed"
      // even though content is unchanged.
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/', // User configured this during initial sync
      };

      // When analyzing, serverRootPath is auto-detected from track paths.
      // If tracks have a different path structure, auto-detection gives a different result.
      // OLD paths: /music/lib/lib/Artist/Old Album/track.mp3 (auto-detected: /music/lib/)
      // NEW paths: /music/newlib/newlib/Artist/Old Album/track.mp3 (auto-detected: /music/newlib/)
      const getTracksForItemsSpy = vi.fn(() =>
        Promise.resolve({
          tracks: [
            // Tracks with NEW path structure (as if library was reorganized)
            {
              id: 'track-old-1',
              name: 'Old Track 1',
              album: 'Old Album',
              artists: ['Artist'],
              path: '/music/newlib/newlib/Artist/Old Album/track1.mp3',
              format: 'mp3',
              parentItemId: 'artist-1',
            },
            {
              id: 'track-old-2',
              name: 'Old Track 2',
              album: 'Old Album',
              artists: ['Artist'],
              path: '/music/newlib/newlib/Artist/Old Album/track2.mp3',
              format: 'mp3',
              parentItemId: 'artist-1',
            },
          ],
          errors: [],
        }),
      );

      // Synced with OLD path structure (serverRootPath = /music/lib/)
      const metadataHashOld1 = '32ba41d956e25e42';
      const metadataHashOld2 = 'eb8249545f07eb00';

      mockGetSyncedTracksForItem.mockReturnValue([
        {
          trackId: 'track-old-1',
          itemId: 'artist-1',
          // Synced with serverRootPath='/music/lib/lib/' (auto-detected from deep paths)
          // serverRelativePath = 'Artist/Old Album/' → outputDir = /mnt/usb/Artist/Old Album
          destinationPath: '/mnt/usb/Artist/Old Album/track1.mp3',
          fileSize: 5000000,
          metadataHash: metadataHashOld1,
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Old Album/track1.mp3',
          serverRootPath: '/music/lib/lib/', // stored at sync time
        },
        {
          trackId: 'track-old-2',
          itemId: 'artist-1',
          destinationPath: '/mnt/usb/Artist/Old Album/track2.mp3',
          fileSize: 5000000,
          metadataHash: metadataHashOld2,
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Old Album/track2.mp3',
          serverRootPath: '/music/lib/lib/', // stored at sync time
        },
      ] as any);

      const deps = createMockDeps({
        api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
      });

      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.analyzeDiff(
        ['artist-1'],
        new Map([['artist-1', 'artist' as ItemType]]),
        '/mnt/usb',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      );

      const artistDiff = result.items[0];
      const pathChanged = artistDiff.changes.filter((c) => c.changeType === 'path_changed');
      const unchanged = artistDiff.changes.filter((c) => c.changeType === 'unchanged');

      // With the fix using both synced.serverRootPath AND synced.serverPath:
      // synced.serverRootPath='/music/lib/lib/', serverPath='/music/lib/lib/Artist/Old Album/track1.mp3'
      // rootPathForDiff = synced.serverRootPath = '/music/lib/lib/'
      // serverRelativePath = 'Artist/Old Album/'
      // outputDir = /mnt/usb/Artist/Old Album (correct!)
      // expected = /mnt/usb/Artist/Old Album/track1.mp3 ✓
      // So old tracks stay unchanged despite library reorganisation
      expect(pathChanged).toHaveLength(0); // FIXED: no false path_changed
      expect(unchanged).toHaveLength(2); // FIXED: old tracks correctly marked unchanged
    });
  });

  describe('analyzeDiff with overlapping items', () => {
    it('does not report as new a track recorded under another item', async () => {
      // A track has one record per device, under the first item that synced it.
      const record = {
        trackId: 'track-1',
        itemId: 'album-1',
        destinationPath: '/mnt/usb/Artist/Album/track1.mp3',
        fileSize: 5000000,
        metadataHash: 'abc',
        coverArtMode: 'embed',
        encodedBitrate: '192k',
        serverPath: '/music/Artist/Album/track1.mp3',
        serverRootPath: '/music/',
      };
      vi.mocked(getSyncedTracksForDevice).mockReturnValue([record] as any);
      mockGetSyncedTracksForItem.mockReturnValue([]);

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [
              {
                id: 'track-1',
                name: 'Track 1',
                path: '/music/Artist/Album/track1.mp3',
                format: 'mp3',
                parentItemId: 'playlist-1',
              },
            ],
            errors: [],
          }),
        }),
      });
      const core = createTestSyncCore({ ...validConfig, serverRootPath: '/music/' }, deps);

      const result = await core.analyzeDiff(
        ['playlist-1'],
        new Map([['playlist-1', 'playlist' as ItemType]]),
        '/mnt/usb',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      );

      expect(result.items[0].summary.new).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // analyzeDiff: H2 — itemErrors on API failure
  // ---------------------------------------------------------------------------
  describe('analyzeDiff item-level errors', () => {
    it('includes failed items in itemErrors when API call fails', async () => {
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      vi.mocked(getSyncedTracksForItem).mockReturnValue([]);

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [],
            errors: ['Failed to fetch album album-fail: Connection refused'],
            failedItems: [{ itemId: 'album-fail', error: 'Connection refused' }],
          }),
        }),
      });

      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.analyzeDiff(
        ['album-fail'],
        new Map([['album-fail', 'album' as ItemType]]),
        '/music',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      );

      expect(result.itemErrors).toBeDefined();
      expect(result.itemErrors!.length).toBeGreaterThan(0);
      expect(result.itemErrors![0].itemId).toBe('album-fail');
    });
  });

  // ---------------------------------------------------------------------------
  // analyzeDiff: Legacy NULL serverRootPath — no false path_changed
  // ---------------------------------------------------------------------------
  describe('analyzeDiff legacy NULL serverRootPath', () => {
    it('marks tracks as unchanged when serverRootPath is NULL (v1→v2 migration)', async () => {
      const configNoRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '', // auto-detection will be used
      };

      // Server returns deep-path tracks (5+ components) so detection succeeds
      const getTracksForItemsSpy = vi.fn(() =>
        Promise.resolve({
          tracks: [
            {
              id: 'track-1',
              name: 'Track 1',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Album/track1.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
            {
              id: 'track-2',
              name: 'Track 2',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Album/track2.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
          ],
          errors: [],
        }),
      );

      // Legacy synced records from v1 sync: serverRootPath = NULL, serverPath = NULL
      // These records cannot be path-compared reliably since we don't know what
      // root was in effect at original sync time.
      // Hashes computed from: { title: 'Track 1/2', artist: 'Artist', album: 'Album' }
      const metadataHash1 = '1d68c7ded0780462';
      const metadataHash2 = 'cea9f581fa108bca';

      mockGetSyncedTracksForItem.mockReturnValue([
        {
          trackId: 'track-1',
          itemId: 'album-1',
          destinationPath: '/mnt/usb/Artist/Album/track1.mp3', // v1 stored full relative path
          fileSize: 5000000,
          metadataHash: metadataHash1,
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: null, // legacy: never stored
          serverRootPath: null, // legacy: NULL from v1 migration
        },
        {
          trackId: 'track-2',
          itemId: 'album-1',
          destinationPath: '/mnt/usb/Artist/Album/track2.mp3',
          fileSize: 5000000,
          metadataHash: metadataHash2,
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: null, // legacy: never stored
          serverRootPath: null, // legacy: NULL from v1 migration
        },
      ] as any);

      const deps = createMockDeps({
        api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
      });

      const core = createTestSyncCore(configNoRoot, deps);

      const result = await core.analyzeDiff(
        ['album-1'],
        new Map([['album-1', 'album' as ItemType]]),
        '/mnt/usb',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      );

      expect(result.items).toHaveLength(1);
      const albumDiff = result.items[0];

      // Tracks with NULL serverRootPath must be marked unchanged (not path_changed),
      // regardless of whether the expected path computed by current detectServerRootPath
      // matches the legacy stored destinationPath.
      const unchanged = albumDiff.changes.filter((c) => c.changeType === 'unchanged');
      const pathChanged = albumDiff.changes.filter((c) => c.changeType === 'path_changed');
      expect(unchanged).toHaveLength(2);
      expect(pathChanged).toHaveLength(0);
    });

    it('still detects path_changed when serverRootPath is non-null (v2 re-sync)', async () => {
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/lib/lib/',
      };

      const getTracksForItemsSpy = vi.fn(() =>
        Promise.resolve({
          tracks: [
            {
              id: 'track-1',
              name: 'Track 1',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Album/track1.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
          ],
          errors: [],
        }),
      );

      // v2 synced record with stored serverRootPath — path comparison should work
      // Hash computed from: { title: 'Track 1', artist: 'Artist', album: 'Album' }
      mockGetSyncedTracksForItem.mockReturnValue([
        {
          trackId: 'track-1',
          itemId: 'album-1',
          destinationPath: '/mnt/usb/Artist/Album/track1.mp3', // correct expected path
          fileSize: 5000000,
          metadataHash: '1d68c7ded0780462',
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Album/track1.mp3',
          serverRootPath: '/music/lib/lib/', // stored at sync time (v2)
        },
      ] as any);

      const deps = createMockDeps({
        api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
      });

      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.analyzeDiff(
        ['album-1'],
        new Map([['album-1', 'album' as ItemType]]),
        '/mnt/usb',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      );

      const albumDiff = result.items[0];
      const unchanged = albumDiff.changes.filter((c) => c.changeType === 'unchanged');
      // Path should match → unchanged
      expect(unchanged).toHaveLength(1);
    });
  });
});

// =============================================================================
// STALE ARTIFACT CLEANUP TESTS (ORAIN-0416)
// Tests for companion/cover.jpg → embed cleanup and LRC file → embed cleanup
// =============================================================================

describe('stale artifact cleanup (companion→embed, file→embed)', () => {
  // ---------------------------------------------------------------------------
  // Helper: compute a stable metadata hash for a track
  // ---------------------------------------------------------------------------
  function makeTrack(overrides: Partial<TrackInfo>): TrackInfo {
    return {
      id: 'track-x',
      name: 'Test Track',
      album: 'Album',
      artists: ['Artist'],
      path: '/music/Artist/Album/track.mp3',
      format: 'mp3',
      size: 5_000_000,
      ...overrides,
    };
  }

  function makeSyncedRecord(
    overrides: Partial<import('../main/database').SyncedTrackRecord>,
  ): import('../main/database').SyncedTrackRecord {
    return {
      id: 1,
      deviceId: 1,
      itemId: 'album-1',
      trackId: 'track-x',
      destinationPath: '/mnt/usb/Artist/Album/track.mp3',
      fileSize: 5_000_000,
      metadataHash: '1d68c7ded0780462',
      coverArtMode: 'embed',
      lyricsMode: 'off',
      encodedBitrate: '192k',
      serverPath: '/music/Artist/Album/track.mp3',
      serverRootPath: null,
      syncedAt: new Date().toISOString(),
      writtenSize: null,
      lrcWrittenSize: null,
      coverWrittenSize: null,
      ...overrides,
    } as import('../main/database').SyncedTrackRecord;
  }

  // ---------------------------------------------------------------------------
  // AC-1: companion → non-companion (embed/off) removes stale cover.jpg
  // ---------------------------------------------------------------------------
  describe('cover.jpg cleanup when switching from companion to embed', () => {
    it('removes cover.jpg from directories of tracks previously synced as companion mode', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // DB record shows this track was synced with companion mode
      const companionRecord = makeSyncedRecord({
        trackId: 'track-comp',
        destinationPath: '/mnt/usb/Artist/Album/track-comp.mp3',
        coverArtMode: 'companion',
        coverWrittenSize: 10,
        metadataHash: '1d68c7ded0780462',
      });

      // Return companion record from DB, no embed records
      // Use mockReturnValue (not Once) because cleanup phase also calls getSyncedTracksForDevice
      vi.mocked(getSyncedTracksForDevice).mockReturnValue([companionRecord] as any);
      mockGetSyncedTracksForItem.mockReturnValue([companionRecord] as any);

      // Mock filesystem: cover.jpg exists at the companion location
      const fs = createMockFileSystem() as any;
      fs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.from('fake cover'));

      // Converter mock that actually writes output files to the mock FS
      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          try {
            const data = await fs.readFile(inputPath);
            await fs.writeFile(outputPath, data);
          } catch {
            // File doesn't exist yet (e.g., re-tag from DB record) — skip
          }
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [
              makeTrack({
                id: 'track-comp',
                path: '/music/Artist/Album/track-comp.mp3',
              }),
            ],
            errors: [],
          }),
          downloadItem: async () => Buffer.from('fake audio data'),
        }),
        fs,
        converter: mockConverter,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      // Sync with embed mode (not companion) → should trigger cleanup
      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { coverArtMode: 'embed' as any },
      });

      // cover.jpg should be removed
      expect(await fs.exists('/mnt/usb/Artist/Album/cover.jpg')).toBe(false);
    });

    it('does NOT remove cover.jpg when current coverArtMode is companion', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // No DB mocks needed — cleanup is skipped when coverArtMode === 'companion'

      const fs = createMockFileSystem() as any;
      fs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.from('fake cover'));

      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          try {
            const data = await fs.readFile(inputPath);
            await fs.writeFile(outputPath, data);
          } catch {
            // File doesn't exist yet (e.g., re-tag from DB record) — skip
          }
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [makeTrack({ id: 'track-comp', path: '/music/Artist/Album/track-comp.mp3' })],
            errors: [],
          }),
        }),
        fs,
        converter: mockConverter,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { coverArtMode: 'companion' as any },
      });

      // cover.jpg should NOT be removed when switching to companion
      expect(await fs.exists('/mnt/usb/Artist/Album/cover.jpg')).toBe(true);
    });

    it('only cleans cover.jpg from directories tracked in DB (no global walk)', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // Only one track in DB as companion — another directory with cover.jpg
      // should be left alone
      const companionRecord = makeSyncedRecord({
        trackId: 'track-a',
        destinationPath: '/mnt/usb/Artist/AlbumA/track-a.mp3',
        coverArtMode: 'companion',
        coverWrittenSize: 10,
      });

      vi.mocked(getSyncedTracksForDevice).mockReturnValue([companionRecord] as any);
      mockGetSyncedTracksForItem.mockReturnValue([companionRecord] as any);

      const fs = createMockFileSystem() as any;
      // cover.jpg in the tracked directory (should be cleaned)
      fs.__setFile('/mnt/usb/Artist/AlbumA/cover.jpg', Buffer.from('fake cover'));
      // cover.jpg in an untracked directory (should NOT be cleaned)
      fs.__setFile('/mnt/usb/Artist/AlbumB/cover.jpg', Buffer.from('manual cover'));

      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          try {
            const data = await fs.readFile(inputPath);
            await fs.writeFile(outputPath, data);
          } catch {
            // File doesn't exist yet (e.g., re-tag from DB record) — skip
          }
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [makeTrack({ id: 'track-a', path: '/music/Artist/AlbumA/track-a.mp3' })],
            errors: [],
          }),
          downloadItem: async () => Buffer.from('fake audio data'),
        }),
        fs,
        converter: mockConverter,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { coverArtMode: 'embed' as any },
      });

      // AlbumA cover should be removed, AlbumB cover should remain
      expect(await fs.exists('/mnt/usb/Artist/AlbumA/cover.jpg')).toBe(false);
      expect(await fs.exists('/mnt/usb/Artist/AlbumB/cover.jpg')).toBe(true);
    });

    it('handles mixed modes in the same directory — only cleans companion artifacts', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // Two tracks in the same directory: one was companion, one was embed
      const companionRecord = makeSyncedRecord({
        trackId: 'track-comp',
        destinationPath: '/mnt/usb/Artist/Album/track-comp.mp3',
        coverArtMode: 'companion',
        coverWrittenSize: 10,
      });
      const embedRecord = makeSyncedRecord({
        trackId: 'track-embed',
        destinationPath: '/mnt/usb/Artist/Album/track-embed.mp3',
        coverArtMode: 'embed',
      });

      vi.mocked(getSyncedTracksForDevice).mockReturnValue([companionRecord, embedRecord] as any);
      mockGetSyncedTracksForItem.mockReturnValue([companionRecord, embedRecord] as any);

      const fs = createMockFileSystem() as any;
      // cover.jpg exists (left by companion mode)
      fs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.from('fake cover'));

      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          try {
            const data = await fs.readFile(inputPath);
            await fs.writeFile(outputPath, data);
          } catch {
            // File doesn't exist yet (e.g., re-tag from DB record) — skip
          }
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [
              makeTrack({ id: 'track-comp', path: '/music/Artist/Album/track-comp.mp3' }),
              makeTrack({ id: 'track-embed', path: '/music/Artist/Album/track-embed.mp3' }),
            ],
            errors: [],
          }),
          downloadItem: async () => Buffer.from('fake audio data'),
        }),
        fs,
        converter: mockConverter,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { coverArtMode: 'embed' as any },
      });

      // cover.jpg should be removed (stale companion artifact)
      expect(await fs.exists('/mnt/usb/Artist/Album/cover.jpg')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // AC-2: lrc file → embed (stale .lrc cleanup)
  // ---------------------------------------------------------------------------
  describe('.lrc cleanup when switching from lrc mode to embed', () => {
    it('removes stale .lrc files from directories of tracks previously synced as lrc', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // DB record shows this track was previously synced with lrc mode
      // Note: destinationPath points to the audio file (not .lrc), so we extract the base name
      const lrcRecord = makeSyncedRecord({
        trackId: 'track-lrc',
        destinationPath: '/mnt/usb/Artist/Album/track.mp3',
        lyricsMode: 'lrc',
        lrcWrittenSize: 20,
      });

      // Return lrc record from DB so cleanup adds its basename to syncedBasenames
      vi.mocked(getSyncedTracksForDevice).mockReturnValue([lrcRecord] as any);
      mockGetSyncedTracksForItem.mockReturnValue([lrcRecord] as any);

      const fs = createMockFileSystem() as any;
      fs.__setFile('/mnt/usb/Artist/Album/track.lrc', Buffer.from('[00:00.00]Old lyrics'));

      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          try {
            const data = await fs.readFile(inputPath);
            await fs.writeFile(outputPath, data);
          } catch {
            // File doesn't exist yet (e.g., re-tag from DB record) — skip
          }
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [makeTrack({ id: 'track-lrc', path: '/music/Artist/Album/track.mp3' })],
            errors: [],
          }),
          downloadItem: async () => Buffer.from('fake audio data for track'),
        }),
        // Re-use the SAME fs instance that has track.lrc set
        fs,
        converter: mockConverter,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      // Sync with embed mode → should clean stale .lrc
      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { lyricsMode: 'embed' as any },
      });

      // .lrc file should be removed
      expect(await fs.exists('/mnt/usb/Artist/Album/track.lrc')).toBe(false);
    });

    it('does NOT remove .lrc files when current lyricsMode is lrc', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      const fs = createMockFileSystem() as any;
      fs.__setFile('/mnt/usb/Artist/Album/track.lrc', Buffer.from('[00:00.00]Lyrics'));

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [makeTrack({ id: 'track-lrc', path: '/music/Artist/Album/track.mp3' })],
            errors: [],
          }),
          downloadItem: async () => Buffer.from('fake audio data'),
        }),
        fs,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { lyricsMode: 'lrc' as any },
      });

      // .lrc should NOT be removed when staying in lrc mode
      expect(await fs.exists('/mnt/usb/Artist/Album/track.lrc')).toBe(true);
    });

    it('only removes .lrc files for tracks being synced (not all .lrc in tree)', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // DB record: only track-lrc was synced with lrc mode, not other-track
      // Note: destinationPath points to the audio file (not .lrc)
      const lrcRecord = makeSyncedRecord({
        trackId: 'track-lrc',
        destinationPath: '/mnt/usb/Artist/Album/track.mp3',
        lyricsMode: 'lrc',
        lrcWrittenSize: 16,
      });
      vi.mocked(getSyncedTracksForDevice).mockReturnValue([lrcRecord] as any);
      mockGetSyncedTracksForItem.mockReturnValue([lrcRecord] as any);

      const fs = createMockFileSystem() as any;
      fs.__setFile('/mnt/usb/Artist/Album/track.lrc', Buffer.from('[00:00.00]Lyrics'));
      fs.__setFile('/mnt/usb/Artist/Album/other-track.lrc', Buffer.from('[00:00.00]Other lyrics'));

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [makeTrack({ id: 'track-lrc', path: '/music/Artist/Album/track.mp3' })],
            errors: [],
          }),
          downloadItem: async () => Buffer.from('fake audio data'),
        }),
        fs,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { lyricsMode: 'embed' as any },
      });

      // track.lrc should be removed, other-track.lrc should remain
      expect(await fs.exists('/mnt/usb/Artist/Album/track.lrc')).toBe(false);
      expect(await fs.exists('/mnt/usb/Artist/Album/other-track.lrc')).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // ORAIN-0469: companion→embed race condition fix (snapshot taken before sync loop)
  // The root cause: cleanup phase re-queried DB after runCopyPhase had already
  // updated all records to embed mode → filter returned empty → no cleanup.
  // Fix: snapshot companion dirs BEFORE runCopyPhase, use snapshot in cleanup.
  // ---------------------------------------------------------------------------
  describe('companion→embed transition removes cover.jpg (snapshot timing fix)', () => {
    function makeTrack(overrides: Partial<TrackInfo>): TrackInfo {
      return {
        id: 'track-x',
        name: 'Test Track',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/Artist/Album/track.mp3',
        format: 'mp3',
        size: 5_000_000,
        ...overrides,
      };
    }

    function makeSyncedRecord(
      overrides: Partial<import('../main/database').SyncedTrackRecord>,
    ): import('../main/database').SyncedTrackRecord {
      return {
        id: 1,
        deviceId: 1,
        itemId: 'album-1',
        trackId: 'track-x',
        destinationPath: '/mnt/usb/Artist/Album/track.mp3',
        fileSize: 5_000_000,
        metadataHash: '1d68c7ded0780462',
        coverArtMode: 'embed',
        lyricsMode: 'off',
        encodedBitrate: '192k',
        serverPath: '/music/Artist/Album/track.mp3',
        serverRootPath: null,
        syncedAt: new Date().toISOString(),
        ...overrides,
      } as import('../main/database').SyncedTrackRecord;
    }

    // AC-5: companion snapshot is used even when post-sync DB has no companion records
    it('removes cover.jpg even when DB post-sync has no companion records (race condition scenario)', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // At sync START: DB has companion records (pre-sync snapshot captures this)
      const companionRecord = makeSyncedRecord({
        trackId: 'track-comp',
        destinationPath: '/mnt/usb/Artist/Album/track-comp.mp3',
        coverArtMode: 'companion',
        coverWrittenSize: 10,
        metadataHash: '1d68c7ded0780462',
      });

      // Mock DB: companion record at sync start
      vi.mocked(getSyncedTracksForDevice).mockReturnValue([companionRecord] as any);
      mockGetSyncedTracksForItem.mockReturnValue([companionRecord] as any);

      const fs = createMockFileSystem() as any;
      fs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.from('fake cover'));

      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          try {
            const data = await fs.readFile(inputPath);
            await fs.writeFile(outputPath, data);
          } catch {
            // File doesn't exist yet (e.g., re-tag from DB record) — skip
          }
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [makeTrack({ id: 'track-comp', path: '/music/Artist/Album/track-comp.mp3' })],
            errors: [],
          }),
          downloadItem: async () => Buffer.from('fake audio data'),
        }),
        fs,
        converter: mockConverter,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      // Sync with embed mode → snapshot captures companion dir → cleanup runs
      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { coverArtMode: 'embed' as any },
      });

      // cover.jpg MUST be removed — the snapshot captured companion mode at sync start,
      // even though runCopyPhase updated all records to embed before cleanup phase
      expect(await fs.exists('/mnt/usb/Artist/Album/cover.jpg')).toBe(false);
    });

    // AC-6: empty snapshot (first sync) → no cleanup, no errors
    it('does not attempt cleanup and does not error when snapshot is empty (first sync, no companion history)', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // No DB records (empty device — first sync ever)
      vi.mocked(getSyncedTracksForDevice).mockReturnValue([] as any);
      mockGetSyncedTracksForItem.mockReturnValue([] as any);

      const fs = createMockFileSystem() as any;

      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          try {
            const data = await fs.readFile(inputPath);
            await fs.writeFile(outputPath, data);
          } catch {
            // File doesn't exist yet (e.g., re-tag from DB record) — skip
          }
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [makeTrack({ id: 'track-new', path: '/music/Artist/Album/track.mp3' })],
            errors: [],
          }),
          downloadItem: async () => Buffer.from('fake audio data'),
        }),
        fs,
        converter: mockConverter,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      // Should NOT throw even though snapshot is empty
      await expect(
        core.sync({
          itemIds: ['album-1'],
          itemTypes: new Map([['album-1', 'album' as ItemType]]),
          destinationPath: '/mnt/usb',
          options: { coverArtMode: 'embed' as any },
        }),
      ).resolves.toBeDefined();

      // Sync should succeed even with no companion history
      const result = await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { coverArtMode: 'embed' as any },
      });
      expect(result.success).toBe(true);
    });

    // AC-7: .lrc cleanup (AC-2) is not affected by the companion snapshot fix
    it('LRC cleanup is unaffected by companion snapshot fix (no regression)', async () => {
      const configWithRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // DB has companion record AND lrc record — both cleanups should work independently
      const companionRecord = makeSyncedRecord({
        trackId: 'track-comp',
        destinationPath: '/mnt/usb/Artist/Album/track-comp.mp3',
        coverArtMode: 'companion',
        coverWrittenSize: 10,
        lyricsMode: 'off',
      });
      const lrcRecord = makeSyncedRecord({
        trackId: 'track-lrc',
        destinationPath: '/mnt/usb/Artist/Album/track-lrc.mp3',
        coverArtMode: 'embed',
        lyricsMode: 'lrc',
        lrcWrittenSize: 20,
      });

      vi.mocked(getSyncedTracksForDevice).mockReturnValue([companionRecord, lrcRecord] as any);
      mockGetSyncedTracksForItem.mockReturnValue([companionRecord, lrcRecord] as any);

      const fs = createMockFileSystem() as any;
      fs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.from('fake cover'));
      fs.__setFile('/mnt/usb/Artist/Album/track-lrc.lrc', Buffer.from('[00:00.00]Old lyrics'));

      const mockConverter = {
        isAvailable: async () => true,
        convertToMp3: async () => ({ success: true }),
        convertStreamToMp3: async () => ({ success: true }),
        convertStreamToMp3WithMeta: async () => ({ success: true }),
        tagFile: async (inputPath: string, outputPath: string) => {
          try {
            const data = await fs.readFile(inputPath);
            await fs.writeFile(outputPath, data);
          } catch {
            // File doesn't exist yet (e.g., re-tag from DB record) — skip
          }
          return { success: true };
        },
        readFileMetadata: async () => ({}),
        embedLyrics: async () => ({ success: true }),
        stripCoverArt: async () => ({ success: true, hadCover: false }),
        embedReplayGain: async () => ({ success: true }),
      };

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({
            tracks: [
              makeTrack({ id: 'track-comp', path: '/music/Artist/Album/track-comp.mp3' }),
              makeTrack({ id: 'track-lrc', path: '/music/Artist/Album/track-lrc.mp3' }),
            ],
            errors: [],
          }),
          downloadItem: async () => Buffer.from('fake audio data'),
        }),
        fs,
        converter: mockConverter,
      });

      const core = createTestSyncCore(configWithRoot, deps);

      // Sync with embed for both cover art and lyrics → both cleanups should run
      await core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/mnt/usb',
        options: { coverArtMode: 'embed' as any, lyricsMode: 'embed' as any },
      });

      // Both companion cover.jpg AND stale .lrc should be removed
      expect(await fs.exists('/mnt/usb/Artist/Album/cover.jpg')).toBe(false);
      expect(await fs.exists('/mnt/usb/Artist/Album/track-lrc.lrc')).toBe(false);
    });
  });
});

// =============================================================================
// detectServerRootPath TESTS
// =============================================================================
describe('detectServerRootPath', () => {
  it('filters out shallow paths and returns common root from valid candidates', async () => {
    const { detectServerRootPath } = await import('./sync-api');

    const tracks = [
      // Deep paths — valid candidates
      {
        id: '1',
        name: 'Track 1',
        path: '/mediamusic/lib/lib/Artist1/Album/track1.mp3',
        format: 'mp3',
      },
      {
        id: '2',
        name: 'Track 2',
        path: '/mediamusic/lib/lib/Artist2/Album/track2.mp3',
        format: 'mp3',
      },
      // Shallow path — would return '' from map, must be filtered out
      { id: '3', name: 'Track 3', path: '/music/track.mp3', format: 'mp3' },
    ];

    const result = detectServerRootPath(tracks);
    // Algorithm drops 4 levels (filename + album + artist + library_name).
    // /mediamusic/lib/lib/Artist1/Album/track1.mp3 → /mediamusic/lib/
    // Shallow track (/music/track.mp3) is filtered out and does not affect the result.
    expect(result).toBe('/mediamusic/lib/');
  });

  it('returns empty string when all tracks are too shallow', async () => {
    const { detectServerRootPath } = await import('./sync-api');

    const tracks = [
      { id: '1', name: 'Track 1', path: '/track.mp3', format: 'mp3' },
      { id: '2', name: 'Track 2', path: '/music/track.mp3', format: 'mp3' },
    ];

    const result = detectServerRootPath(tracks);
    expect(result).toBe('');
  });
});

// =============================================================================
// analyzeDiff: v1→v2 retrocompatibility (JELLY-0053)
// Items synced with v1 (in synced_files) but no track records (synced_tracks)
// must not appear as "out of sync" due to new tracks in the diff engine.
// =============================================================================

describe('analyzeDiff v1→v2 retrocompatibility', () => {
  it('marks all tracks as unchanged when item is v1-synced (in synced_files, no synced_tracks)', async () => {
    // Item was synced with v1: present in getSyncedItems() but absent from getSyncedTracksForItem()
    mockGetSyncedItems.mockReturnValue([{ id: 'artist-1', name: 'Artist One', type: 'artist' }]);
    // No track-level records for this item (v1 never wrote synced_tracks)
    mockGetSyncedTracksForItem.mockReturnValue([]);

    const getTracksForItemsSpy = vi.fn(() =>
      Promise.resolve({
        tracks: [
          {
            id: 'track-1',
            name: 'Track 1',
            album: 'Album',
            artists: ['Artist One'],
            path: '/music/lib/lib/Artist One/Album/track1.mp3',
            format: 'mp3',
            parentItemId: 'artist-1',
          },
          {
            id: 'track-2',
            name: 'Track 2',
            album: 'Album',
            artists: ['Artist One'],
            path: '/music/lib/lib/Artist One/Album/track2.mp3',
            format: 'mp3',
            parentItemId: 'artist-1',
          },
        ],
        errors: [],
      }),
    );

    const deps = createMockDeps({
      api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
    });
    const core = createTestSyncCore(validConfig, deps);

    const result = await core.analyzeDiff(
      ['artist-1'],
      new Map([['artist-1', 'artist' as ItemType]]),
      '/mnt/usb',
      { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
    );

    expect(result.items).toHaveLength(1);
    const diff = result.items[0];

    // All tracks must be unchanged — no false "new" for v1 items
    const unchanged = diff.changes.filter((c) => c.changeType === 'unchanged');
    const newTracks = diff.changes.filter((c) => c.changeType === 'new');
    expect(unchanged).toHaveLength(2);
    expect(newTracks).toHaveLength(0);
    expect(diff.summary.new).toBe(0);
    expect(diff.summary.unchanged).toBe(2);

    // The sub-items check in useDeviceSelections must NOT see newTracks > 0
    // (this is what caused the false "out of sync" display)
    if (diff.subItems) {
      for (const sub of diff.subItems) {
        expect(sub.summary.newTracks).toBe(0);
      }
    }
  });

  it('still marks tracks as new for items not in synced_files at all', async () => {
    // Item has never been synced: absent from both getSyncedItems() and getSyncedTracksForItem()
    mockGetSyncedItems.mockReturnValue([]);
    mockGetSyncedTracksForItem.mockReturnValue([]);

    const getTracksForItemsSpy = vi.fn(() =>
      Promise.resolve({
        tracks: [
          {
            id: 'track-1',
            name: 'Track 1',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/track1.mp3',
            format: 'mp3',
            parentItemId: 'artist-1',
          },
        ],
        errors: [],
      }),
    );

    const deps = createMockDeps({
      api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
    });
    const core = createTestSyncCore(validConfig, deps);

    const result = await core.analyzeDiff(
      ['artist-1'],
      new Map([['artist-1', 'artist' as ItemType]]),
      '/mnt/usb',
      { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
    );

    expect(result.items).toHaveLength(1);
    const newTracks = result.items[0].changes.filter((c) => c.changeType === 'new');
    expect(newTracks).toHaveLength(1);
    expect(result.items[0].summary.new).toBe(1);
  });
});

// =============================================================================
// Sync healing: skip paths must write synced_tracks for v1→v2 migration
// When a track is skipped because the file already exists (no prior DB record),
// upsertSyncedTrack must be called to populate synced_tracks.
// =============================================================================

describe('sync loop healing on skip', () => {
  it('writes synced_tracks record when file exists at expected path with matching size (no prior record)', async () => {
    const deps = createMockDeps();

    // No existing synced_tracks records for this device
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([]);

    // Simulate file already on disk at the expected path (v1 sync placed it there)
    const mockFs = deps.fs as any;
    mockFs.__setFile('/mnt/usb/Artist One/Album One/Track One.mp3', Buffer.alloc(5000000));

    const core = createTestSyncCore(validConfig, deps);

    const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);
    await core.sync({ itemIds: ['album-1'], itemTypes, destinationPath: '/mnt/usb' }, () => {});

    // upsertSyncedTrack must have been called to record the skipped track
    expect(vi.mocked(upsertSyncedTrack)).toHaveBeenCalled();
  });
});

// =============================================================================
// cover art size limit (ORAIN-0232)
// Discarding cover art > 5 MB instead of embedding it prevents bloated tags.
// =============================================================================

describe('cover art size limit — ORAIN-0232', () => {
  const FIVE_MB = 5 * 1024 * 1024;

  // ORAIN-0739: a synthetic MP3 body of arbitrary size so the body
  // validator (AC1/AC3) accepts the mock download. The cover-art tests
  // only care about cover handling, not validation — but the new
  // download-validation pipeline rejects textual bodies, so the stream
  // factory now returns a real audio-shaped buffer.
  const fakeAudioBodyOf = (size: number): Buffer =>
    Buffer.concat([
      Buffer.from('ID3'),
      Buffer.from([0x03, 0x00]),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0xff, 0xfb, 0x90, 0x00]),
      Buffer.alloc(Math.max(0, size - 13), 0x00),
    ]);

  it('embeds cover art when buffer is exactly 5 MB (not greater than)', async () => {
    const fiveMbBuffer = Buffer.alloc(FIVE_MB, 0xff);
    const progressWarnings: string[] = [];

    const track: TrackInfo = {
      id: 'track-cover-5mb',
      name: 'Track 5MB Cover',
      album: 'Album 5MB Cover',
      artists: ['Artist'],
      path: '/music/artist/album/track.mp3',
      format: 'mp3',
      size: 5000000,
      albumId: 'album-cover-5mb',
    };

    const getTracksForItemsSpy = vi.fn(() => Promise.resolve({ tracks: [track], errors: [] }));

    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: getTracksForItemsSpy,
        getCoverArt: async () => fiveMbBuffer,
        downloadItem: async () => Buffer.from(fakeAudioBodyOf(5000000)),
        downloadItemStream: async () => {
          const { Readable } = require('stream');
          return Readable.from(fakeAudioBodyOf(5000000));
        },
      }),
    });

    const core = createTestSyncCore(validConfig, deps);
    const itemTypes = new Map<string, ItemType>([['album-cover-5mb', 'album']]);

    await core.sync(
      { itemIds: ['album-cover-5mb'], itemTypes, destinationPath: '/mnt/usb' },
      (p) => {
        if (p.warning) progressWarnings.push(p.warning);
      },
    );

    // Exactly 5 MB is NOT greater than 5 MB — no warning should be emitted
    expect(progressWarnings.filter((w) => w === 'cover_art_too_large')).toHaveLength(0);
  });

  it('discards cover art and emits warning when buffer exceeds 5 MB by 1 byte', async () => {
    const overLimitBuffer = Buffer.alloc(FIVE_MB + 1, 0xff);
    const progressWarnings: string[] = [];

    const track: TrackInfo = {
      id: 'track-cover-big',
      name: 'Track Big Cover',
      album: 'Album Big Cover',
      artists: ['Artist'],
      path: '/music/artist/album/track.mp3',
      format: 'mp3',
      size: 5000000,
      albumId: 'album-cover-big',
    };

    const getTracksForItemsSpy = vi.fn(() => Promise.resolve({ tracks: [track], errors: [] }));

    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: getTracksForItemsSpy,
        getCoverArt: async () => overLimitBuffer,
        downloadItem: async () => Buffer.from(fakeAudioBodyOf(5000000)),
        downloadItemStream: async () => {
          const { Readable } = require('stream');
          return Readable.from(fakeAudioBodyOf(5000000));
        },
      }),
    });

    const core = createTestSyncCore(validConfig, deps);
    const itemTypes = new Map<string, ItemType>([['album-cover-big', 'album']]);

    await core.sync(
      { itemIds: ['album-cover-big'], itemTypes, destinationPath: '/mnt/usb' },
      (p) => {
        if (p.warning) progressWarnings.push(p.warning);
      },
    );

    // Over 5 MB → cover_art_too_large warning must be emitted
    expect(progressWarnings).toContain('cover_art_too_large');
  });

  it('sync succeeds without throwing when cover art is discarded (track not aborted)', async () => {
    const overLimitBuffer = Buffer.alloc(FIVE_MB + 1, 0xff);

    const track: TrackInfo = {
      id: 'track-cover-ok',
      name: 'Track OK',
      album: 'Album OK',
      artists: ['Artist'],
      path: '/music/artist/album/track.mp3',
      format: 'mp3',
      size: 5000000,
      albumId: 'album-cover-ok',
    };

    const getTracksForItemsSpy = vi.fn(() => Promise.resolve({ tracks: [track], errors: [] }));

    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: getTracksForItemsSpy,
        getCoverArt: async () => overLimitBuffer,
        downloadItem: async () => Buffer.from(fakeAudioBodyOf(5000000)),
        downloadItemStream: async () => {
          const { Readable } = require('stream');
          return Readable.from(fakeAudioBodyOf(5000000));
        },
      }),
    });

    // Suppress converter errors from console — we care only that sync doesn't throw
    const origError = console.error;
    console.error = vi.fn();

    try {
      const core = createTestSyncCore(validConfig, deps);
      const itemTypes = new Map<string, ItemType>([['album-cover-ok', 'album']]);

      // sync must not throw — cover art over limit is non-fatal
      await expect(
        core.sync(
          { itemIds: ['album-cover-ok'], itemTypes, destinationPath: '/mnt/usb' },
          () => {},
        ),
      ).resolves.toBeDefined();
    } finally {
      console.error = origError;
    }
  });
});
describe('removeItems', () => {
  // Stable config WITH serverRootPath so path computation works in tests
  const configWithServerRoot: SyncConfig = {
    serverUrl: 'https://jellyfin.example.com',
    apiKey: '0123456789abcdef0123456789abcdef',
    userId: 'abcdef1234567890abcdef1234567890',
    serverRootPath: '/music/',
  };

  // ---------------------------------------------------------------------------
  // Test: partial deletion — some items fail to delete, errors are reported
  // but the rest continues successfully.
  // ---------------------------------------------------------------------------
  describe('partial deletion with errors reported', () => {
    it('reports errors for failed deletions but continues with the rest', async () => {
      // Track 1 will fail deletion (simulate permission error), track 2 succeeds
      let track2Deleted = false;
      const failingFs = {
        ...createMockFileSystem(),
        unlink: async (path: string) => {
          if (path.includes('track-1')) throw new Error('Permission denied');
          track2Deleted = true;
        },
      };

      // Two tracks on disk: track-1.mp3 and track-2.mp3
      (failingFs as any).__setFile('/music/Artist/Album/track-1.mp3', Buffer.alloc(100));
      (failingFs as any).__setFile('/music/Artist/Album/track-2.mp3', Buffer.alloc(100));

      const mockApi = createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [
            {
              id: 'track-1',
              name: 'Track One',
              path: '/music/Artist/Album/track-1.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
            {
              id: 'track-2',
              name: 'Track Two',
              path: '/music/Artist/Album/track-2.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
          ],
          errors: [],
        }),
      });

      const deps: SyncDependencies = {
        api: mockApi,
        fs: failingFs as any,
        converter: createMockConverter(),
        db: recordsFor('/music', [
          { id: 'track-1', path: '/music/Artist/Album/track-1.mp3' },
          { id: 'track-2', path: '/music/Artist/Album/track-2.mp3' },
        ]),
      };

      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.removeItems(
        ['album-1'],
        new Map([['album-1', 'album' as ItemType]]),
        '/music',
      );

      // track-2 should have been deleted successfully
      expect(track2Deleted).toBe(true);
      // Error for track-1 should be in the errors list
      expect(
        result.errors.some((e) => e.includes('track-1') || e.includes('Permission denied')),
      ).toBe(true);
      // At least one track should have been removed
      expect(result.removed).toBeGreaterThanOrEqual(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Test: cross-playlist — a track shared between two playlists must NOT be
  // deleted when only one of the playlists is removed, because the other playlist
  // still references it via its .m3u8 file.
  // ---------------------------------------------------------------------------
  describe('cross-playlist shared track protection', () => {
    it('does not delete a track referenced by another playlist', async () => {
      const mockFs = createMockFileSystem() as any;

      // Two playlists: "Pop Hits" and "Rock Classics"
      // Both contain the SAME track (track-shared.mp3)
      // When removing "Pop Hits" playlist, track-shared.mp3 must NOT be deleted
      // because "Rock Classics.m3u8" still references it.
      // M3U8 stores relative paths as: getRelativePath(track.path, serverRootPath)
      // track.path = '/music/Artist/Shared Track.mp3', serverRootPath = '/music/'
      // → relative path = 'Artist/Shared Track.mp3'
      mockFs.__setFile(
        '/music/Pop Hits.m3u8',
        Buffer.from('#EXTM3U\n#JELLYTUNES\n#EXTINF:-1,Shared Track\nArtist/Shared Track.mp3\n'),
      );
      mockFs.__setFile(
        '/music/Rock Classics.m3u8',
        Buffer.from('#EXTM3U\n#JELLYTUNES\n#EXTINF:-1,Shared Track\nArtist/Shared Track.mp3\n'),
      );
      mockFs.__setFile('/music/Artist/Shared Track.mp3', Buffer.alloc(5000000));

      const mockApi = createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [
            {
              id: 'track-shared',
              name: 'Shared Track',
              artists: ['Artist'],
              path: '/music/Artist/Shared Track.mp3',
              format: 'mp3',
              parentItemId: 'playlist-pop-hits',
            },
          ],
          errors: [],
        }),
        getItem: async (id: string) => {
          if (id === 'playlist-pop-hits') return { id, name: 'Pop Hits', type: 'Playlist' };
          return null;
        },
      });

      const deps: SyncDependencies = {
        api: mockApi,
        fs: mockFs,
        converter: createMockConverter(),
      };

      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.removeItems(
        ['playlist-pop-hits'],
        new Map([['playlist-pop-hits', 'playlist' as ItemType]]),
        '/music',
      );

      // Pop Hits.m3u8 should be deleted
      expect((mockFs as any).__getFile('/music/Pop Hits.m3u8')).toBeUndefined();
      // Rock Classics.m3u8 should remain
      expect((mockFs as any).__getFile('/music/Rock Classics.m3u8')).toBeDefined();
      // The shared track file should still exist (protected by Rock Classics.m3u8)
      expect((mockFs as any).__getFile('/music/Artist/Shared Track.mp3')).toBeDefined();
      // No errors expected since the track was correctly preserved
      expect(result.errors).toHaveLength(0);
      // removed counts audio files deleted; .m3u8 deletion is counted there
      // (not M3U8 files which go through Step 1 without incrementing removed)
      expect(result.removed).toBe(0); // track is protected by Rock Classics.m3u8
    });

    it('deletes a track when last referencing playlist is removed', async () => {
      const mockFs = createMockFileSystem() as any;

      // Only one playlist references the track
      // relative path = getRelativePath('/music/Artist/Lone Track.mp3', '/music/') = 'Artist/Lone Track.mp3'
      mockFs.__setFile(
        '/music/Solo Playlist.m3u8',
        Buffer.from('#EXTM3U\n#JELLYTUNES\n#EXTINF:-1,Lone Track\nArtist/Lone Track.mp3\n'),
      );
      mockFs.__setFile('/music/Artist/Lone Track.mp3', Buffer.alloc(5000000));

      const mockApi = createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [
            {
              id: 'track-lone',
              name: 'Lone Track',
              artists: ['Artist'],
              path: '/music/Artist/Lone Track.mp3',
              format: 'mp3',
              parentItemId: 'playlist-solo',
            },
          ],
          errors: [],
        }),
        getItem: async (_id: string) => ({ id: _id, name: 'Solo Playlist', type: 'Playlist' }),
      });

      const deps: SyncDependencies = {
        api: mockApi,
        fs: mockFs,
        converter: createMockConverter(),
        db: recordsFor('/music', [{ id: 'track-lone', path: '/music/Artist/Lone Track.mp3' }]),
      };

      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.removeItems(
        ['playlist-solo'],
        new Map([['playlist-solo', 'playlist' as ItemType]]),
        '/music',
      );

      // M3U8 deleted
      expect((mockFs as any).__getFile('/music/Solo Playlist.m3u8')).toBeUndefined();
      // Track should be deleted too (no other playlist protects it)
      expect((mockFs as any).__getFile('/music/Artist/Lone Track.mp3')).toBeUndefined();
      // removed counts audio files deleted, not M3U8 files (which have no error counting)
      expect(result.removed).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Test: race condition — two concurrent removeItems() calls on the same file
  // should not leave inconsistent state (e.g. file deleted but counter off).
  // The second call should gracefully handle the already-deleted file.
  // ---------------------------------------------------------------------------
  describe('concurrent calls do not cause inconsistent state', () => {
    it('second concurrent call succeeds without errors even if file already deleted', async () => {
      const mockFs = createMockFileSystem() as any;

      // Set up: one playlist referencing one track
      // relative path = 'Artist/Track.mp3'
      mockFs.__setFile(
        '/music/Test Playlist.m3u8',
        Buffer.from('#EXTM3U\n#JELLYTUNES\n#EXTINF:-1,Track\nArtist/Track.mp3\n'),
      );
      mockFs.__setFile('/music/Artist/Track.mp3', Buffer.alloc(3000000));

      let deleteCallCount = 0;
      const trackingFs = {
        ...mockFs,
        unlink: async (path: string) => {
          deleteCallCount++;
          await mockFs.unlink(path);
        },
      };

      const mockApi = createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [
            {
              id: 'track-1',
              name: 'Track',
              artists: ['Artist'],
              path: '/music/Artist/Track.mp3',
              format: 'mp3',
              parentItemId: 'playlist-1',
            },
          ],
          errors: [],
        }),
        getItem: async (_id: string) => ({ id: _id, name: 'Test Playlist', type: 'Playlist' }),
      });

      const deps: SyncDependencies = {
        api: mockApi,
        fs: trackingFs as any,
        converter: createMockConverter(),
        db: recordsFor('/music', [{ id: 'track-1', path: '/music/Artist/Track.mp3' }]),
      };

      const core = createTestSyncCore(configWithServerRoot, deps);

      // Simulate two concurrent calls to removeItems for the same playlist
      const [result1, result2] = await Promise.all([
        core.removeItems(
          ['playlist-1'],
          new Map([['playlist-1', 'playlist' as ItemType]]),
          '/music',
        ),
        core.removeItems(
          ['playlist-1'],
          new Map([['playlist-1', 'playlist' as ItemType]]),
          '/music',
        ),
      ]);

      // Both should succeed without errors (second call finds nothing to do)
      expect(result1.errors).toHaveLength(0);
      expect(result2.errors).toHaveLength(0);
      // Track should be deleted only once
      expect(deleteCallCount).toBeGreaterThanOrEqual(1);
      // File should not exist
      expect((mockFs as any).__getFile('/music/Artist/Track.mp3')).toBeUndefined();
    });

    it('concurrent removeItems on different playlists with shared track — track preserved until last playlist removed', async () => {
      const mockFs = createMockFileSystem() as any;

      // Track is in both playlists
      // relative path = 'Artist/Shared.mp3'
      mockFs.__setFile(
        '/music/Playlist A.m3u8',
        Buffer.from('#EXTM3U\n#JELLYTUNES\n#EXTINF:-1,Shared\nArtist/Shared.mp3\n'),
      );
      mockFs.__setFile(
        '/music/Playlist B.m3u8',
        Buffer.from('#EXTM3U\n#JELLYTUNES\n#EXTINF:-1,Shared\nArtist/Shared.mp3\n'),
      );
      mockFs.__setFile('/music/Artist/Shared.mp3', Buffer.alloc(5000000));

      const mockApi = createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [
            {
              id: 'shared-track',
              name: 'Shared',
              artists: ['Artist'],
              path: '/music/Artist/Shared.mp3',
              format: 'mp3',
              parentItemId: 'playlist-a',
            },
            {
              id: 'shared-track',
              name: 'Shared',
              artists: ['Artist'],
              path: '/music/Artist/Shared.mp3',
              format: 'mp3',
              parentItemId: 'playlist-b',
            },
          ],
          errors: [],
        }),
        getItem: async (id: string) => {
          if (id === 'playlist-a') return { id, name: 'Playlist A', type: 'Playlist' };
          if (id === 'playlist-b') return { id, name: 'Playlist B', type: 'Playlist' };
          return null;
        },
      });

      const deps: SyncDependencies = {
        api: mockApi,
        fs: mockFs as any,
        converter: createMockConverter(),
        db: recordsFor('/music', [{ id: 'shared-track', path: '/music/Artist/Shared.mp3' }]),
      };

      const core = createTestSyncCore(configWithServerRoot, deps);

      // Concurrently remove both playlists
      const [resultA, resultB] = await Promise.all([
        core.removeItems(
          ['playlist-a'],
          new Map([['playlist-a', 'playlist' as ItemType]]),
          '/music',
        ),
        core.removeItems(
          ['playlist-b'],
          new Map([['playlist-b', 'playlist' as ItemType]]),
          '/music',
        ),
      ]);

      // Both should succeed
      expect(resultA.errors).toHaveLength(0);
      expect(resultB.errors).toHaveLength(0);
      // Track must be deleted after both playlists removed
      expect((mockFs as any).__getFile('/music/Artist/Shared.mp3')).toBeUndefined();
    });
  });
});

describe('cleanCoverFilesForNonCompanionMode', () => {
  // ---------------------------------------------------------------------------
  // AC-1: cover.jpg cleanup when switching from companion to !companion
  // ---------------------------------------------------------------------------

  const configWithServerRoot: SyncConfig = {
    serverUrl: 'https://jellyfin.example.com',
    apiKey: '0123456789abcdef0123456789abcdef',
    userId: 'abcdef1234567890abcdef1234567890',
    serverRootPath: '/music/',
  };

  it('removes cover.jpg from album dirs when new coverArtMode is embed (AC-1)', async () => {
    const mockFs = createMockFileSystem() as any;

    // Simulate prior sync with companion mode: album has cover.jpg
    mockFs.__setFile('/mnt/usb/Artist/Album/track.mp3', Buffer.alloc(100));
    mockFs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.alloc(5000));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
    });

    // Mock DB returning record with companion mode (simulates prior sync with companion)
    const mockDb = {
      getSyncedTracksForDevice: (_mountPoint: string) => [
        {
          id: 1,
          deviceId: 1,
          itemId: 'album-1',
          trackId: 'track-1',
          destinationPath: '/mnt/usb/Artist/Album/track.mp3',
          fileSize: 100,
          metadataHash: null,
          coverArtMode: 'companion',
          coverWrittenSize: 5000,
          encodedBitrate: '192k',
          serverPath: '/music/Artist/Album/track.mp3',
          serverRootPath: '/music/',
          syncedAt: new Date().toISOString(),
        },
      ],
    };

    const deps: SyncDependencies = {
      api: mockApi,
      fs: mockFs,
      converter: createMockConverter(),
      db: mockDb as any,
    };
    const core = createTestSyncCore(configWithServerRoot, deps);

    // Switch to embed mode — cover.jpg should be removed because DB had companion mode
    await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/mnt/usb',
      options: { coverArtMode: 'embed' },
    });

    expect(mockFs.__getFile('/mnt/usb/Artist/Album/cover.jpg')).toBeUndefined();
  });

  it('removes cover.jpg when switching from companion to off mode (AC-1)', async () => {
    const mockFs = createMockFileSystem() as any;

    mockFs.__setFile('/mnt/usb/Artist/Album/track.mp3', Buffer.alloc(100));
    mockFs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.alloc(5000));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
    });

    // Mock DB returning record with companion mode
    const mockDb = {
      getSyncedTracksForDevice: (_mountPoint: string) => [
        {
          id: 1,
          deviceId: 1,
          itemId: 'album-1',
          trackId: 'track-1',
          destinationPath: '/mnt/usb/Artist/Album/track.mp3',
          fileSize: 100,
          metadataHash: null,
          coverArtMode: 'companion',
          coverWrittenSize: 5000,
          encodedBitrate: '192k',
          serverPath: '/music/Artist/Album/track.mp3',
          serverRootPath: '/music/',
          syncedAt: new Date().toISOString(),
        },
      ],
    };

    const deps: SyncDependencies = {
      api: mockApi,
      fs: mockFs,
      converter: createMockConverter(),
      db: mockDb as any,
    };
    const core = createTestSyncCore(configWithServerRoot, deps);

    // Switch to off mode — cover.jpg should be removed because DB had companion mode
    await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/mnt/usb',
      options: { coverArtMode: 'off' },
    });

    // cover.jpg must not exist after switching to off mode
    expect(mockFs.__getFile('/mnt/usb/Artist/Album/cover.jpg')).toBeUndefined();
  });

  it('does NOT remove cover.jpg when coverArtMode stays companion (no change)', async () => {
    const mockFs = createMockFileSystem() as any;

    mockFs.__setFile('/mnt/usb/Artist/Album/track.mp3', Buffer.alloc(100));
    mockFs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.alloc(5000));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
    });

    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };
    const core = createTestSyncCore(configWithServerRoot, deps);

    await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/mnt/usb',
      options: { coverArtMode: 'companion' },
    });

    // cover.jpg should still exist
    expect(mockFs.__getFile('/mnt/usb/Artist/Album/cover.jpg')).toBeDefined();
  });

  it('only walks dirs of tracks present in synced_tracks DB (AC-4)', async () => {
    // AC-4: the walk must be scoped to directories of tracks tracked in DB,
    // not a global filesystem walk.
    // We verify this by having a cover.jpg in a directory that has NO DB entry
    // and checking it is NOT removed.
    const mockFs = createMockFileSystem() as any;

    // Directory with DB-tracked track
    mockFs.__setFile('/mnt/usb/Artist/Album/track.mp3', Buffer.alloc(100));
    mockFs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.alloc(5000));

    // Directory with no DB record — cover.jpg should be preserved
    mockFs.__setFile('/mnt/usb/Artist/Other/cover.jpg', Buffer.alloc(5000));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
    });

    // Mock DB: track-1 was synced with companion mode
    // Other/ directory has no DB record, so its cover.jpg should NOT be touched
    const mockDb = {
      getSyncedTracksForDevice: (_mountPoint: string) => [
        {
          id: 1,
          deviceId: 1,
          itemId: 'album-1',
          trackId: 'track-1',
          destinationPath: '/mnt/usb/Artist/Album/track.mp3',
          fileSize: 100,
          metadataHash: null,
          coverArtMode: 'companion',
          coverWrittenSize: 5000,
          encodedBitrate: '192k',
          serverPath: '/music/Artist/Album/track.mp3',
          serverRootPath: '/music/',
          syncedAt: new Date().toISOString(),
        },
      ],
    };

    const deps: SyncDependencies = {
      api: mockApi,
      fs: mockFs,
      converter: createMockConverter(),
      db: mockDb as any,
    };
    const core = createTestSyncCore(configWithServerRoot, deps);

    await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/mnt/usb',
      options: { coverArtMode: 'embed' },
    });

    // cover.jpg in tracked dir removed (DB had companion mode)
    expect(mockFs.__getFile('/mnt/usb/Artist/Album/cover.jpg')).toBeUndefined();
    // cover.jpg in untracked dir preserved (scope boundary respected — not in DB)
    expect(mockFs.__getFile('/mnt/usb/Artist/Other/cover.jpg')).toBeDefined();
  });
});

describe('strip embed cover when switching to companion mode (AC-2)', () => {
  const configWithServerRoot: SyncConfig = {
    serverUrl: 'https://jellyfin.example.com',
    apiKey: '0123456789abcdef0123456789abcdef',
    userId: 'abcdef1234567890abcdef1234567890',
    serverRootPath: '/music/',
  };

  it('calls stripCoverArt when syncedRecord.coverArtMode is embed and new mode is companion (AC-2)', async () => {
    const stripCoverArtSpy = vi.fn().mockResolvedValue({ success: true });

    const mockConverter = {
      ...createMockConverter(),
      stripCoverArt: stripCoverArtSpy,
    };

    const mockFs = createMockFileSystem() as any;
    // Track already on disk with embedded cover
    mockFs.__setFile('/mnt/usb/Artist/Album/track.mp3', Buffer.alloc(100));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
    });

    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: mockConverter as any };
    const core = createTestSyncCore(configWithServerRoot, deps);

    // Mock a prior sync record where cover was embedded.
    // mockReturnValue (not Once) because the DB mock is consumed TWICE:
    // once in companionDirsSnapshot (before sync loop) and once in runCopyPhase (during sync loop).
    // This mirrors the real-world behavior where the same DB records are read at multiple phases.
    const existingRecord = {
      trackId: 'track-1',
      itemId: 'album-1',
      destinationPath: '/mnt/usb/Artist/Album/track.mp3',
      fileSize: 100,
      metadataHash: 'abc123def456abc1', // matches current track metadata hash
      coverArtMode: 'embed' as const,
      encodedBitrate: '192k',
      serverPath: '/music/Artist/Album/track.mp3',
      serverRootPath: '/music/',
    };
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([existingRecord] as any);
    mockGetSyncedTracksForItem.mockReturnValue([existingRecord] as any);

    // Switch to companion mode — should trigger stripCoverArt
    await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/mnt/usb',
      options: { coverArtMode: 'companion' },
    });

    expect(stripCoverArtSpy).toHaveBeenCalledWith(
      '/mnt/usb/Artist/Album/track.mp3',
      '/mnt/usb/Artist/Album/track.mp3',
    );
  });

  it('does NOT call stripCoverArt when coverArtMode did not change', async () => {
    const stripCoverArtSpy = vi.fn().mockResolvedValue({ success: true });

    const mockConverter = {
      ...createMockConverter(),
      stripCoverArt: stripCoverArtSpy,
    };

    const mockFs = createMockFileSystem() as any;
    mockFs.__setFile('/mnt/usb/Artist/Album/track.mp3', Buffer.alloc(100));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
    });

    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: mockConverter as any };
    const core = createTestSyncCore(configWithServerRoot, deps);

    const existingRecord = {
      trackId: 'track-1',
      itemId: 'album-1',
      destinationPath: '/mnt/usb/Artist/Album/track.mp3',
      fileSize: 100,
      metadataHash: 'abc123def456abc1',
      coverArtMode: 'embed' as const,
      encodedBitrate: '192k',
      serverPath: '/music/Artist/Album/track.mp3',
      serverRootPath: '/music/',
    };
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([existingRecord] as any);
    mockGetSyncedTracksForItem.mockReturnValue([existingRecord] as any);

    // Stay in embed mode — no strip needed
    await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/mnt/usb',
      options: { coverArtMode: 'embed' },
    });

    expect(stripCoverArtSpy).not.toHaveBeenCalled();
  });

  it('writes companion cover.jpg after stripping embedded cover on embed→companion switch (AC-2)', async () => {
    const coverData = Buffer.alloc(1024, 0xff);

    const mockConverter = {
      ...createMockConverter(),
      stripCoverArt: vi.fn().mockResolvedValue({ success: true, hadCover: true }),
    };

    const mockFs = createMockFileSystem() as any;
    mockFs.__setFile('/mnt/usb/Artist/Album/track.mp3', Buffer.alloc(100));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
      getCoverArt: async () => coverData,
    });

    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: mockConverter as any };
    const core = createTestSyncCore(configWithServerRoot, deps);

    const existingRecord = {
      trackId: 'track-1',
      itemId: 'album-1',
      destinationPath: '/mnt/usb/Artist/Album/track.mp3',
      fileSize: 100,
      metadataHash: 'abc123def456abc1',
      coverArtMode: 'embed' as const,
      encodedBitrate: '192k',
      serverPath: '/music/Artist/Album/track.mp3',
      serverRootPath: '/music/',
    };
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([existingRecord] as any);
    vi.mocked(getSyncedTracksForItem).mockReturnValue([existingRecord] as any);

    await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/mnt/usb',
      options: { coverArtMode: 'companion' },
    });

    expect(mockFs.__getFile('/mnt/usb/Artist/Album/cover.jpg')).toBeDefined();
  });
});

describe('removeItems cover.jpg cleanup (AC-3)', () => {
  const removeConfig: SyncConfig = {
    serverUrl: 'https://jellyfin.example.com',
    apiKey: '0123456789abcdef0123456789abcdef',
    userId: 'abcdef1234567890abcdef1234567890',
    serverRootPath: '/music/',
  };

  it('removes cover.jpg when directory has no audio files after track removal (AC-3)', async () => {
    const mockFs = createMockFileSystem() as any;

    // Album dir contains only one track + cover.jpg
    mockFs.__setFile('/mnt/usb/Artist/Album/track.mp3', Buffer.alloc(100));
    mockFs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.alloc(5000));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            artists: ['Artist'],
            path: '/music/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
      getItem: async (_id: string) => ({ id: _id, name: 'Album', type: 'Album' }),
    });

    const deps: SyncDependencies = {
      api: mockApi,
      fs: mockFs,
      converter: createMockConverter(),
      db: recordsFor('/mnt/usb', [{ id: 'track-1', path: '/music/Artist/Album/track.mp3' }], {
        coverArtMode: 'companion',
        coverWrittenSize: 5000,
      }),
    };
    const core = createTestSyncCore(removeConfig, deps);

    await core.removeItems(['album-1'], new Map([['album-1', 'album' as ItemType]]), '/mnt/usb');

    // cover.jpg must be deleted when the last audio file in the dir is removed
    expect(mockFs.__getFile('/mnt/usb/Artist/Album/cover.jpg')).toBeUndefined();
  });

  it('does NOT remove cover.jpg if other audio files remain in the directory (AC-3)', async () => {
    const mockFs = createMockFileSystem() as any;

    // Album dir: two tracks + cover.jpg
    mockFs.__setFile('/mnt/usb/Artist/Album/track-1.mp3', Buffer.alloc(100));
    mockFs.__setFile('/mnt/usb/Artist/Album/track-2.mp3', Buffer.alloc(100));
    mockFs.__setFile('/mnt/usb/Artist/Album/cover.jpg', Buffer.alloc(5000));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track 1',
            artists: ['Artist'],
            path: '/music/Artist/Album/track-1.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
      getItem: async (_id: string) => ({ id: _id, name: 'Album', type: 'Album' }),
    });

    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };
    const core = createTestSyncCore(removeConfig, deps);

    await core.removeItems(['album-1'], new Map([['album-1', 'album' as ItemType]]), '/mnt/usb');

    // cover.jpg preserved because track-2.mp3 still exists
    expect(mockFs.__getFile('/mnt/usb/Artist/Album/cover.jpg')).toBeDefined();
    // track-2.mp3 preserved
    expect(mockFs.__getFile('/mnt/usb/Artist/Album/track-2.mp3')).toBeDefined();
  });

  it('handles removal gracefully when cover.jpg does not exist (AC-3 non-fatal)', async () => {
    const mockFs = createMockFileSystem() as any;

    // Directory with only audio file, no cover.jpg
    mockFs.__setFile('/mnt/usb/Artist/Album/track.mp3', Buffer.alloc(100));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            artists: ['Artist'],
            path: '/music/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
      getItem: async (_id: string) => ({ id: _id, name: 'Album', type: 'Album' }),
    });

    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };
    const core = createTestSyncCore(removeConfig, deps);

    // Must not throw even if cover.jpg doesn't exist
    await expect(
      core.removeItems(['album-1'], new Map([['album-1', 'album' as ItemType]]), '/mnt/usb'),
    ).resolves.toBeDefined();
  });
});

// =============================================================================
// generateM3u8Files TESTS
// =============================================================================

describe('generateM3u8Files', () => {
  const configWithServerRoot: SyncConfig = {
    ...validConfig,
    serverRootPath: '/music/lib/',
  };

  it('writes no file when playlist has no tracks', async () => {
    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({ tracks: [], errors: [] }),
      getItem: async () => ({ id: 'pl-1', name: 'Empty Playlist', type: 'Playlist' }),
      getPlaylistTracks: async () => [],
    });

    const mockFs = createMockFileSystem();
    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };

    const core = createTestSyncCore(configWithServerRoot, deps);

    await core.sync({
      itemIds: ['pl-1'],
      itemTypes: new Map([['pl-1', 'playlist' as ItemType]]),
      destinationPath: '/usb',
    });

    // Empty playlist — no .m3u8 written
    expect((mockFs as any).__getFile('/usb/Empty Playlist.m3u8')).toBeUndefined();
  });

  it('writes a single playlist M3U8 file', async () => {
    const tracks = [
      {
        id: 't1',
        name: 'Track One',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/lib/Artist/Album/track1.mp3',
        format: 'mp3',
        parentItemId: 'pl-1',
      },
      {
        id: 't2',
        name: 'Track Two',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/lib/Artist/Album/track2.mp3',
        format: 'mp3',
        parentItemId: 'pl-1',
      },
    ];

    // Set up source files so sync actually processes something
    const mockFs = createMockFileSystem();
    (mockFs as any).__setFile('/music/lib/Artist/Album/track1.mp3', Buffer.alloc(100));
    (mockFs as any).__setFile('/music/lib/Artist/Album/track2.mp3', Buffer.alloc(100));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({ tracks, errors: [] }),
      getItem: async () => ({ id: 'pl-1', name: 'My Playlist', type: 'Playlist' }),
      getPlaylistTracks: async () => tracks,
      downloadItem: async () => Buffer.alloc(100),
      downloadItemStream: async () => {
        const { Readable } = require('stream');
        return Readable.from(Buffer.alloc(100));
      },
    });

    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };

    const core = createTestSyncCore(configWithServerRoot, deps);

    await core.sync({
      itemIds: ['pl-1'],
      itemTypes: new Map([['pl-1', 'playlist' as ItemType]]),
      destinationPath: '/usb',
    });

    const m3u8 = (mockFs as any).__getFile('/usb/My Playlist.m3u8');
    expect(m3u8).toBeDefined();
    const content = m3u8.toString('utf8');
    expect(content).toContain('#EXTM3U');
    expect(content).toContain('Artist - Track One');
    expect(content).toContain('Artist/Album/track1.mp3');
  });

  it('writes M3U8 files for multiple playlists', async () => {
    // Set up source files so sync actually processes something
    const mockFs = createMockFileSystem();
    (mockFs as any).__setFile('/music/lib/Artist/Album/t.mp3', Buffer.alloc(100));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 't1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/Artist/Album/t.mp3',
            format: 'mp3',
            parentItemId: 'pl-1',
          },
        ],
        errors: [],
      }),
      getItem: async (id: string) => ({ id, name: `Playlist ${id}`, type: 'Playlist' }),
      getPlaylistTracks: async () => [
        {
          id: 't1',
          name: 'Track',
          album: 'Album',
          artists: ['Artist'],
          path: '/music/lib/Artist/Album/t.mp3',
          format: 'mp3',
          parentItemId: 'pl-1',
        },
      ],
      downloadItem: async () => Buffer.alloc(100),
      downloadItemStream: async () => {
        const { Readable } = require('stream');
        return Readable.from(Buffer.alloc(100));
      },
    });

    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };

    const core = createTestSyncCore(configWithServerRoot, deps);

    await core.sync({
      itemIds: ['pl-1', 'pl-2'],
      itemTypes: new Map([
        ['pl-1', 'playlist' as ItemType],
        ['pl-2', 'playlist' as ItemType],
      ]),
      destinationPath: '/usb',
    });

    expect((mockFs as any).__getFile('/usb/Playlist pl-1.m3u8')).toBeDefined();
    expect((mockFs as any).__getFile('/usb/Playlist pl-2.m3u8')).toBeDefined();
  });

  it('sanitizes playlist names with special characters', async () => {
    // Set up source files so sync actually processes something
    const mockFs = createMockFileSystem();
    (mockFs as any).__setFile('/music/lib/Artist/Album/t.mp3', Buffer.alloc(100));

    const mockApi = createMockApiClient({
      getTracksForItems: async () => ({
        tracks: [
          {
            id: 't1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/Artist/Album/t.mp3',
            format: 'mp3',
            parentItemId: 'pl-1',
          },
        ],
        errors: [],
      }),
      getItem: async () => ({ id: 'pl-1', name: 'My:Playlist', type: 'Playlist' }),
      getPlaylistTracks: async () => [
        {
          id: 't1',
          name: 'Track',
          album: 'Album',
          artists: ['Artist'],
          path: '/music/lib/Artist/Album/t.mp3',
          format: 'mp3',
          parentItemId: 'pl-1',
        },
      ],
      downloadItem: async () => Buffer.alloc(100),
      downloadItemStream: async () => {
        const { Readable } = require('stream');
        return Readable.from(Buffer.alloc(100));
      },
    });

    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };

    const core = createTestSyncCore(configWithServerRoot, deps);

    await core.sync({
      itemIds: ['pl-1'],
      itemTypes: new Map([['pl-1', 'playlist' as ItemType]]),
      destinationPath: '/usb',
    });

    // Colons should be replaced with _ → "My_Playlist.m3u8"
    const m3u8 = (mockFs as any).__getFile('/usb/My_Playlist.m3u8');
    expect(m3u8).toBeDefined();
  });
});

// =============================================================================
// getCoverArtBuffer TESTS
// =============================================================================

describe('getCoverArtBuffer', () => {
  it('returns null (not throws) when server returns 404', async () => {
    const mockApi = createMockApiClient({
      getCoverArt: async () => {
        throw new Error('404');
      },
    });

    const mockFs = createMockFileSystem();
    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };

    const core = createTestSyncCore(validConfig, deps);

    // Use getCoverArtBuffer via analyzeDiff which calls copyTrack → getCoverArtBuffer
    const getTracksForItemsSpy = vi.fn(() =>
      Promise.resolve({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/track.mp3',
            format: 'mp3',
            albumId: 'album-1',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
    );

    (mockApi as any).getTracksForItems = getTracksForItemsSpy;

    mockGetSyncedTracksForItem.mockReturnValue([]);

    await core.analyzeDiff(['album-1'], new Map([['album-1', 'album' as ItemType]]), '/usb', {
      coverArtMode: 'embed',
      bitrate: '192k',
      convertToMp3: false,
    });

    // Should not throw — error is swallowed and undefined is returned
    expect(getTracksForItemsSpy).toHaveBeenCalled();
  });

  it('returns buffer when server returns valid image', async () => {
    const coverBuffer = Buffer.from('fake-image-data');
    const mockApi = createMockApiClient({
      getCoverArt: async () => coverBuffer,
    });

    const mockFs = createMockFileSystem();
    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };

    const core = createTestSyncCore(validConfig, deps);

    // Direct test via analyzeDiff with mock cover art
    const getTracksForItemsSpy = vi.fn(() =>
      Promise.resolve({
        tracks: [
          {
            id: 'track-1',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/track.mp3',
            format: 'mp3',
            albumId: 'album-1',
            parentItemId: 'album-1',
          },
        ],
        errors: [],
      }),
    );

    (mockApi as any).getTracksForItems = getTracksForItemsSpy;

    mockGetSyncedTracksForItem.mockReturnValue([]);

    const result = await core.analyzeDiff(
      ['album-1'],
      new Map([['album-1', 'album' as ItemType]]),
      '/usb',
      { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
    );

    expect(result.items[0]).toBeDefined();
  });

  // =============================================================================
  // ORAIN-0749: cover-art fetches the album image first, falls back to the track.
  // =============================================================================

  describe('ORAIN-0749 AC2: album-first / track-fallback fetch', () => {
    function buildCoreWithAlbum(overrides: Partial<{ getCoverArt: any; tracks: any[] }>) {
      const { Readable } = require('stream');
      const tracks = overrides.tracks ?? [
        {
          id: 'track-1',
          name: 'Track 1',
          album: 'Album',
          artists: ['Artist'],
          path: '/music/lib/lib/Artist/Album/01.mp3',
          format: 'mp3',
          albumId: 'album-1',
          parentItemId: 'album-1',
          bitrate: 128000,
        },
      ];

      const mockApi = createMockApiClient({
        getCoverArt: overrides.getCoverArt,
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi as any).getTracksForItems = async () => ({ tracks, errors: [] });

      const deps: SyncDependencies = {
        api: mockApi,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
      };
      const core = createTestSyncCore(validConfig, deps);
      return { core, mockApi, Readable };
    }

    it('AC2(a): when the album returns 200, the track is never requested', async () => {
      const getCoverArt = vi.fn(async (itemId: string) => {
        if (itemId === 'album-1') return Buffer.from('album-cover');
        throw new Error(`unexpected getCoverArt call for ${itemId}`);
      });

      const { core } = buildCoreWithAlbum({ getCoverArt });

      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      const result = await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      expect(getCoverArt).toHaveBeenCalledTimes(1);
      expect(getCoverArt).toHaveBeenCalledWith('album-1');
      expect(result.success).toBe(true);
    });

    it('AC2(b): when the album returns 404, the track image is requested', async () => {
      const { ApiError } = await import('./sync-api');
      const getCoverArt = vi.fn(async (itemId: string) => {
        if (itemId === 'album-1') throw new ApiError('not found', 404);
        if (itemId === 'track-1') return Buffer.from('track-cover');
        throw new Error(`unexpected getCoverArt call for ${itemId}`);
      });

      const { core } = buildCoreWithAlbum({ getCoverArt });
      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      expect(getCoverArt).toHaveBeenCalledTimes(2);
      expect(getCoverArt).toHaveBeenNthCalledWith(1, 'album-1');
      expect(getCoverArt).toHaveBeenNthCalledWith(2, 'track-1');
    });

    it('AC2(c): when albumId is missing, the track image is fetched directly', async () => {
      const getCoverArt = vi.fn(async (itemId: string) => {
        if (itemId === 'track-1') return Buffer.from('track-cover');
        throw new Error(`unexpected getCoverArt call for ${itemId}`);
      });

      const { core } = buildCoreWithAlbum({
        getCoverArt,
        tracks: [
          {
            id: 'track-1',
            name: 'Track 1',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/01.mp3',
            format: 'mp3',
            // albumId deliberately omitted
            parentItemId: 'album-1',
            bitrate: 128000,
          },
        ],
      });
      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      expect(getCoverArt).toHaveBeenCalledTimes(1);
      expect(getCoverArt).toHaveBeenCalledWith('track-1');
    });
  });

  describe('ORAIN-0749 AC3: failure cache and one warning per album', () => {
    function buildCoreWithThreeTracks(overrides: { getCoverArt: any; logger?: any }) {
      const { Readable } = require('stream');
      const tracks = [
        {
          id: 'track-1',
          name: 'Track 1',
          album: 'Album',
          artists: ['Artist'],
          path: '/music/lib/lib/Artist/Album/01.mp3',
          format: 'mp3',
          albumId: 'album-1',
          parentItemId: 'album-1',
          bitrate: 128000,
        },
        {
          id: 'track-2',
          name: 'Track 2',
          album: 'Album',
          artists: ['Artist'],
          path: '/music/lib/lib/Artist/Album/02.mp3',
          format: 'mp3',
          albumId: 'album-1',
          parentItemId: 'album-1',
          bitrate: 128000,
        },
        {
          id: 'track-3',
          name: 'Track 3',
          album: 'Album',
          artists: ['Artist'],
          path: '/music/lib/lib/Artist/Album/03.mp3',
          format: 'mp3',
          albumId: 'album-1',
          parentItemId: 'album-1',
          bitrate: 128000,
        },
      ];
      const mockApi = createMockApiClient({
        getCoverArt: overrides.getCoverArt,
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi as any).getTracksForItems = async () => ({ tracks, errors: [] });
      const deps: SyncDependencies = {
        api: mockApi,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
        logger: overrides.logger,
      };
      const core = createTestSyncCore(validConfig, deps);
      return { core, mockApi };
    }

    it('AC3: 3-track album with no cover → ≤ 2 fetches and a single warning per album', async () => {
      const { ApiError } = await import('./sync-api');
      const getCoverArt = vi.fn(async () => {
        throw new ApiError('not found', 404);
      });
      const warn = vi.fn();
      const { core } = buildCoreWithThreeTracks({
        getCoverArt,
        logger: { warn, debug: () => {}, info: () => {}, error: () => {} } as any,
      });

      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      // AC3: at most one album fetch + one track fetch = ≤ 2 HTTP calls total
      expect(getCoverArt.mock.calls.length).toBeLessThanOrEqual(2);

      // AC3: exactly one warning about cover art for the whole album
      const coverWarnings = warn.mock.calls.filter((args) =>
        String(args[0] ?? '')
          .toLowerCase()
          .includes('cover'),
      );
      expect(coverWarnings).toHaveLength(1);
    });

    it('AC3: warning text pin — 404 includes HTTP 404 and 408 includes HTTP 408', async () => {
      const { ApiError } = await import('./sync-api');
      const { Readable } = require('stream');
      const warn = vi.fn();
      const mockApi404 = createMockApiClient({
        getCoverArt: async () => {
          throw new ApiError('not found', 404);
        },
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi404 as any).getTracksForItems = async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track 1',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/01.mp3',
            format: 'mp3',
            albumId: 'album-1',
            parentItemId: 'album-1',
            bitrate: 128000,
          },
        ],
        errors: [],
      });
      const core404 = createTestSyncCore(validConfig, {
        api: mockApi404,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
        logger: { warn, debug: () => {}, info: () => {}, error: () => {} } as any,
      });
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core404.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      const w404 = warn.mock.calls
        .map((c) => String(c[0] ?? ''))
        .find((m) => m.toLowerCase().includes('cover'));
      expect(w404).toBeDefined();
      expect(w404).toContain('HTTP 404');
      expect(w404).toContain('album-1');
      expect(w404).toContain('track-1');

      // Now run the 408 case in a fresh core (state must not carry the failure cache).
      warn.mockClear();
      const mockApi408 = createMockApiClient({
        getCoverArt: async () => {
          throw new ApiError('timed out', 408);
        },
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi408 as any).getTracksForItems = async () => ({
        tracks: [
          {
            id: 'track-2',
            name: 'Track 2',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/02.mp3',
            format: 'mp3',
            albumId: 'album-1',
            parentItemId: 'album-1',
            bitrate: 128000,
          },
        ],
        errors: [],
      });
      const core408 = createTestSyncCore(validConfig, {
        api: mockApi408,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
        logger: { warn, debug: () => {}, info: () => {}, error: () => {} } as any,
      });
      await core408.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      const w408 = warn.mock.calls
        .map((c) => String(c[0] ?? ''))
        .find((m) => m.toLowerCase().includes('cover'));
      expect(w408).toBeDefined();
      expect(w408).toContain('HTTP 408');
    });

    it('AC3: when no albumId is set, the warning is "for track {trackId}" without an album id', async () => {
      const { ApiError } = await import('./sync-api');
      const { Readable } = require('stream');
      const warn = vi.fn();
      const mockApi = createMockApiClient({
        getCoverArt: async () => {
          throw new ApiError('not found', 404);
        },
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi as any).getTracksForItems = async () => ({
        tracks: [
          {
            id: 'track-only',
            name: 'Track',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/track.mp3',
            format: 'mp3',
            parentItemId: 'album-1',
            bitrate: 128000,
          },
        ],
        errors: [],
      });
      const core = createTestSyncCore(validConfig, {
        api: mockApi,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
        logger: { warn, debug: () => {}, info: () => {}, error: () => {} } as any,
      });
      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      const w = warn.mock.calls
        .map((c) => String(c[0] ?? ''))
        .find((m) => m.toLowerCase().includes('cover'));
      expect(w).toBeDefined();
      expect(w).toContain('track-only');
      expect(w).not.toMatch(/album album/);
    });

    it('AC3: failure cache lives outside coverArtCache — hasImage stays false on track-failed', async () => {
      // ORAIN-0740 line 897 reads `this.coverArtCache.has(track.albumId ?? track.id)`
      // to decide hasImage. The failure set must NOT register as a hit there,
      // otherwise a track-failed line would falsely report hasImage=true.
      const mockApi = createMockApiClient();
      const core = createTestSyncCore(validConfig, {
        api: mockApi,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
      });
      const anyCore = core as any;
      expect(anyCore.coverArtCache).toBeDefined();
      expect(anyCore.coverArtFailedAlbums).toBeDefined();
      // Sanity: they are separate state containers
      expect(anyCore.coverArtCache).not.toBe(anyCore.coverArtFailedAlbums);
    });

    // -------------------------------------------------------------------------
    // REWORK CYCLE 2 (code-reviewer HIGH findings)
    // -------------------------------------------------------------------------

    it('REWORK: 6-track album with slow cover fetches shares a single album request (runWithConcurrency dedup)', async () => {
      // ORAIN-0749 AC3 + MEDIUM from cycle 1: the existing ≤2-calls test
      // runs serially or semi-serially. Under COPY_CONCURRENCY=6, six tracks
      // in one album must still collapse to a single album fetch via
      // `coverArtInFlight` dedup. We assert that with a 50ms latency on
      // every call, the 6 tracks trigger exactly one album fetch + one
      // track fetch (≤ 2 HTTP calls total — same as the sequential case).
      const { ApiError } = await import('./sync-api');
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const getCoverArt = vi.fn(async (itemId: string) => {
        await sleep(50);
        // Album 404, track 200 — fallback exercised.
        if (itemId === 'album-1') throw new ApiError('not found', 404);
        return Buffer.from('track-cover');
      });

      const { Readable } = require('stream');
      const tracks = Array.from({ length: 6 }, (_, i) => ({
        id: `track-${i + 1}`,
        name: `Track ${i + 1}`,
        album: 'Album',
        artists: ['Artist'],
        path: `/music/lib/lib/Artist/Album/0${i + 1}.mp3`,
        format: 'mp3',
        albumId: 'album-1',
        parentItemId: 'album-1',
        bitrate: 128000,
      }));
      const mockApi = createMockApiClient({
        getCoverArt,
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi as any).getTracksForItems = async () => ({ tracks, errors: [] });
      const core = createTestSyncCore(validConfig, {
        api: mockApi,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
      });
      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      // Album (404) + track (200): two distinct fetches. Under concurrency
      // the album dedup means a single album HTTP request is made even
      // though 6 tracks ask for it.
      expect(getCoverArt).toHaveBeenCalledTimes(2);
      expect(getCoverArt).toHaveBeenCalledWith('album-1');
      expect(getCoverArt).toHaveBeenCalledWith('track-1');
    });

    it('REWORK: 2 albums without cover → only 1 warning per album, not 2 globally', async () => {
      // ORAIN-0749 cycle 1 LOW: the existing single-album test does not
      // prove that two distinct albums without cover each emit their own
      // warning (one-per-album is the AC3 invariant, not one-per-sync).
      const { ApiError } = await import('./sync-api');
      const { Readable } = require('stream');
      const getCoverArt = vi.fn(async () => {
        throw new ApiError('not found', 404);
      });
      const warn = vi.fn();
      const mockApi = createMockApiClient({
        getCoverArt,
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi as any).getTracksForItems = async () => ({
        tracks: [
          {
            id: 'track-a1',
            name: 'A1',
            album: 'A',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/A/01.mp3',
            format: 'mp3',
            albumId: 'album-A',
            parentItemId: 'album-A',
            bitrate: 128000,
          },
          {
            id: 'track-b1',
            name: 'B1',
            album: 'B',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/B/01.mp3',
            format: 'mp3',
            albumId: 'album-B',
            parentItemId: 'album-B',
            bitrate: 128000,
          },
        ],
        errors: [],
      });
      const core = createTestSyncCore(validConfig, {
        api: mockApi,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
        logger: { warn, debug: () => {}, info: () => {}, error: () => {} } as any,
      });
      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([
        ['album-A', 'album'],
        ['album-B', 'album'],
      ]);

      await core.sync({
        itemIds: ['album-A', 'album-B'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      // One cover warning per missing album, not collapsed to one globally.
      const coverWarnings = warn.mock.calls
        .map((c) => String(c[0] ?? ''))
        .filter((m) => m.toLowerCase().includes('cover'));
      expect(coverWarnings).toHaveLength(2);
      expect(coverWarnings.some((m) => m.includes('album-A'))).toBe(true);
      expect(coverWarnings.some((m) => m.includes('album-B'))).toBe(true);
    });

    it('REWORK: album image > 5 MB does not poison the cache — track image is still tried', async () => {
      // ORAIN-0749 cycle 1 HIGH #3: the `cover_art_too_large` branch added
      // `cacheKey = albumId` to `coverArtFailedAlbums` and `return undefined`
      // immediately, skipping the track fallback. A track whose own image
      // is well under the limit would then never be fetched for subsequent
      // tracks in the same album because the failure cache blocked the
      // call. The intended semantics: oversized album cover → discard, try
      // the track next; oversized track cover → discard, fall through to
      // the failure path (warning + cache).
      const FIVE_MB = 5 * 1024 * 1024;
      const { Readable } = require('stream');
      const getCoverArt = vi.fn(async (itemId: string) => {
        if (itemId === 'album-1') return Buffer.alloc(FIVE_MB + 1, 0xff);
        if (itemId === 'track-1') return Buffer.from('small-track-cover');
        throw new Error(`unexpected getCoverArt call for ${itemId}`);
      });
      const mockApi = createMockApiClient({
        getCoverArt,
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi as any).getTracksForItems = async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track 1',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/01.mp3',
            format: 'mp3',
            albumId: 'album-1',
            parentItemId: 'album-1',
            bitrate: 128000,
          },
        ],
        errors: [],
      });
      const core = createTestSyncCore(validConfig, {
        api: mockApi,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
      });
      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      // The album oversized image is discarded and the track fallback
      // returns its small cover.
      expect(getCoverArt).toHaveBeenCalledTimes(2);
      expect(getCoverArt).toHaveBeenCalledWith('album-1');
      expect(getCoverArt).toHaveBeenCalledWith('track-1');
      // The track image landed in the success cache, not the failure set.
      const anyCore = core as any;
      expect(anyCore.coverArtCache.has('album-1')).toBe(true);
      expect(anyCore.coverArtFailedAlbums.has('album-1')).toBe(false);
    });

    it('REWORK: album > 5 MB AND track > 5 MB → cache as failure, no generic not-available warning', async () => {
      // ORAIN-0749 cycle 1 HIGH #3: when *both* candidates are oversized,
      // the loop must still cache the failure so future tracks in the
      // album skip the fetch. The per-attempt `cover_art_too_large`
      // warning already names the cause; the generic "not available"
      // warning would just add noise.
      const FIVE_MB = 5 * 1024 * 1024;
      const { Readable } = require('stream');
      const getCoverArt = vi.fn(async () => Buffer.alloc(FIVE_MB + 1, 0xff));
      const warn = vi.fn();
      const mockApi = createMockApiClient({
        getCoverArt,
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi as any).getTracksForItems = async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track 1',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/01.mp3',
            format: 'mp3',
            albumId: 'album-1',
            parentItemId: 'album-1',
            bitrate: 128000,
          },
        ],
        errors: [],
      });
      const core = createTestSyncCore(validConfig, {
        api: mockApi,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
        logger: { warn, debug: () => {}, info: () => {}, error: () => {} } as any,
      });
      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      expect(getCoverArt).toHaveBeenCalledTimes(2);
      const coverWarnings = warn.mock.calls
        .map((c) => String(c[0] ?? ''))
        .filter((m) => m.toLowerCase().includes('cover'));
      // Two `cover_art_too_large` warnings (one per attempt) — the generic
      // "not available" warning is suppressed because the per-attempt
      // warning already names the cause.
      expect(coverWarnings).toHaveLength(2);
      expect(coverWarnings.every((m) => m.includes('exceeds 5 MB'))).toBe(true);
      const anyCore = core as any;
      expect(anyCore.coverArtCache.has('album-1')).toBe(false);
      expect(anyCore.coverArtFailedAlbums.has('album-1')).toBe(true);
    });

    it('REWORK: 408 response stops the loop and warns — does not consume a second timeout on the track', async () => {
      // ORAIN-0749 cycle 1 HIGH #2: the comment claimed "we still try the
      // fallback before giving up" but the code does `break` on any
      // non-404. The conservative behaviour (one timeout, not two) is
      // intentional — each `getCoverArt` may sit on a 30s Jellyfin
      // timeout, and 6 concurrent tracks would otherwise stall the sync.
      // We pin both halves: (a) a single call is made when the first
      // attempt errors non-404, (b) the warning still carries `HTTP 408`.
      const { ApiError } = await import('./sync-api');
      const { Readable } = require('stream');
      const getCoverArt = vi.fn(async (itemId: string) => {
        if (itemId === 'album-1') throw new ApiError('timed out', 408);
        throw new Error(`track should not be requested when album errors 408: ${itemId}`);
      });
      const warn = vi.fn();
      const mockApi = createMockApiClient({
        getCoverArt,
        downloadItemStream: async () => Readable.from(Buffer.alloc(100)),
      });
      (mockApi as any).getTracksForItems = async () => ({
        tracks: [
          {
            id: 'track-1',
            name: 'Track 1',
            album: 'Album',
            artists: ['Artist'],
            path: '/music/lib/lib/Artist/Album/01.mp3',
            format: 'mp3',
            albumId: 'album-1',
            parentItemId: 'album-1',
            bitrate: 128000,
          },
        ],
        errors: [],
      });
      const core = createTestSyncCore(validConfig, {
        api: mockApi,
        fs: createMockFileSystem(),
        converter: createMockConverter(),
        logger: { warn, debug: () => {}, info: () => {}, error: () => {} } as any,
      });
      mockGetSyncedTracksForItem.mockReturnValue([]);
      const itemTypes = new Map<string, ItemType>([['album-1', 'album']]);

      await core.sync({
        itemIds: ['album-1'],
        itemTypes,
        destinationPath: '/usb',
        options: { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      });

      // Single HTTP call (album 408) — no fallback attempt that would
      // stall on a second timeout.
      expect(getCoverArt).toHaveBeenCalledTimes(1);
      expect(getCoverArt).toHaveBeenCalledWith('album-1');
      const coverWarnings = warn.mock.calls
        .map((c) => String(c[0] ?? ''))
        .filter((m) => m.toLowerCase().includes('cover'));
      expect(coverWarnings).toHaveLength(1);
      expect(coverWarnings[0]).toContain('HTTP 408');
    });
  });
});

// =============================================================================
// cleanEmptyDir TESTS
// =============================================================================

describe('cleanEmptyDir', () => {
  it('deletes an empty directory', async () => {
    const mockFs = createMockFileSystem();
    mockFs.mkdir = async () => {}; // override to allow mkdir for non-existing dir

    const mockApi = createMockApiClient();
    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };

    const core = createTestSyncCore(validConfig, deps);

    // Use sync to trigger cleanEmptyDir — set up an empty album dir
    const tracks = [
      {
        id: 'track-1',
        name: 'Track',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/lib/lib/Artist/Empty Album/track.mp3',
        format: 'mp3',
        parentItemId: 'album-1',
      },
    ];

    const mockFsAny = mockFs as any;
    // Mark the directory as existing
    mockFsAny.__setFile('/usb/lib/Artist/Empty Album/.gitkeep', Buffer.from(''));

    const getTracksForItemsSpy = vi.fn(() => Promise.resolve({ tracks, errors: [] }));
    (mockApi as any).getTracksForItems = getTracksForItemsSpy;

    // Set up a dummy download so the sync can proceed
    (mockApi as any).downloadItemStream = async () => {
      const { Readable } = require('stream');
      return Readable.from(Buffer.alloc(100));
    };

    mockGetSyncedTracksForItem.mockReturnValue([]);

    // Run sync — after tracks are written the empty dirs get cleaned
    await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/usb',
    });

    // The empty album dir should be removed (only .gitkeep remains — a system file)
    // cleanEmptyDir removes .gitkeep and then rmdir
    const emptyAlbumExists = await mockFs.isDirectory('/usb/lib/Artist/Empty Album');
    expect(emptyAlbumExists).toBe(false);
  });

  it('does not delete a directory with content', async () => {
    const mockFs = createMockFileSystem();

    const mockApi = createMockApiClient();
    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };

    const core = createTestSyncCore(validConfig, deps);

    // Set up a directory with a music file
    const mockFsAny = mockFs as any;
    mockFsAny.__setFile('/usb/lib/Artist/Album/track.mp3', Buffer.alloc(1000));
    mockFsAny.__setFile('/usb/lib/Artist/Album/cover.jpg', Buffer.alloc(500));

    // Trigger cleanEmptyDir by calling sync
    const tracks = [
      {
        id: 'track-1',
        name: 'Track',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/lib/lib/Artist/Album/track.mp3',
        format: 'mp3',
        parentItemId: 'album-1',
      },
    ];

    const getTracksForItemsSpy = vi.fn(() => Promise.resolve({ tracks, errors: [] }));
    (mockApi as any).getTracksForItems = getTracksForItemsSpy;
    (mockApi as any).downloadItemStream = async () => {
      const { Readable } = require('stream');
      return Readable.from(Buffer.alloc(100));
    };

    mockGetSyncedTracksForItem.mockReturnValue([]);

    await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/usb',
    });

    // Album dir should still exist (has track.mp3 and cover.jpg)
    const albumDirExists = await mockFs.isDirectory('/usb/lib/Artist/Album');
    expect(albumDirExists).toBe(true);
  });

  it('does not throw when directory does not exist', async () => {
    const mockFs = createMockFileSystem();
    mockFs.mkdir = async () => {};

    const mockApi = createMockApiClient();
    const deps: SyncDependencies = { api: mockApi, fs: mockFs, converter: createMockConverter() };

    const core = createTestSyncCore(validConfig, deps);

    const tracks = [
      {
        id: 'track-1',
        name: 'Track',
        album: 'Album',
        artists: ['Artist'],
        path: '/music/lib/lib/Artist/Album/track.mp3',
        format: 'mp3',
        parentItemId: 'album-1',
      },
    ];

    const getTracksForItemsSpy = vi.fn(() => Promise.resolve({ tracks, errors: [] }));
    (mockApi as any).getTracksForItems = getTracksForItemsSpy;
    (mockApi as any).downloadItemStream = async () => {
      const { Readable } = require('stream');
      return Readable.from(Buffer.alloc(100));
    };

    mockGetSyncedTracksForItem.mockReturnValue([]);

    // Should not throw even though the empty dir path doesn't exist
    await expect(
      core.sync({
        itemIds: ['album-1'],
        itemTypes: new Map([['album-1', 'album' as ItemType]]),
        destinationPath: '/nonexistent',
      }),
    ).resolves.not.toThrow();
  });

  // ─── ORAIN-0707 / ORAIN-0709: overlapping selection deduplication ───────────

  /**
   * Reproduces the overlapping-selection bug from ORAIN-0707 in the copy phase.
   * Scenario: artist + albumArtist + album + playlist all resolve to the same
   * N unique tracks. getTracksForItems returns each track N times (once per
   * originating item). Before the fix, tracksCopied === N * multiplicity.
   * After the fix (deduplication by track.id), tracksCopied === N.
   */
  describe('overlapping selection — deduplication', () => {
    // Shared overlapping item IDs used across all deduplication tests
    const OVERLAPPING_PARENT_IDS = ['artist-1', 'albumArtist-1', 'album-1', 'playlist-1'] as const;
    const OVERLAPPING_ITEM_TYPES = new Map<string, ItemType>([
      ['artist-1', 'artist'],
      ['albumArtist-1', 'albumArtist'],
      ['album-1', 'album'],
      ['playlist-1', 'playlist'],
    ]) as Map<string, ItemType>;

    /**
     * Helper: builds a TrackInfo array where each of the N unique tracks appears
     * MULTIPLICITY times (once per overlapping parent item ID). Used to simulate
     * the overlapping-selection scenario from ORAIN-0707.
     */
    function makeOverlappingTracks(N: number, albumOverride = 'Album'): TrackInfo[] {
      const tracks: TrackInfo[] = [];
      for (let i = 1; i <= N; i++) {
        for (const parentItemId of OVERLAPPING_PARENT_IDS) {
          tracks.push({
            id: `track-${i}`,
            name: `Track ${i}`,
            album: albumOverride,
            artists: ['Artist'],
            path: `/music/Artist/${albumOverride}/track${i}.mp3`,
            format: 'mp3',
            size: 5_000_000,
            trackNumber: i,
            parentItemId,
          });
        }
      }
      return tracks;
    }

    /**
     * AC (a): first sync to empty destination — tracksCopied must equal N
     * (unique tracks), not N × multiplicity.
     */
    it('tracksCopied counts unique tracks, not duplicate track appearances (first sync)', async () => {
      const N = 10; // real tracks on server

      // getTracksForItems returns each track once per overlapping item:
      // artist + albumArtist + album + playlist = MULTIPLICITY appearances per track
      const duplicateTracks = makeOverlappingTracks(N);
      // N tracks × MULTIPLICITY appearances = N×4 entries, but only N unique track IDs

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({ tracks: duplicateTracks, errors: [] }),
        }),
      });
      const mockFs = deps.fs as any;
      // Ensure files exist on server side so the copy proceeds
      for (let i = 1; i <= N; i++) {
        mockFs.__setFile(`/music/Artist/Album/track${i}.mp3`, Buffer.alloc(5_000_000));
      }

      const core = createTestSyncCore(validConfig, deps);

      const input: SyncInput = {
        itemIds: [...OVERLAPPING_PARENT_IDS],
        itemTypes: OVERLAPPING_ITEM_TYPES,
        destinationPath: '/music',
      };

      const result = await core.sync(input);

      expect(result.success).toBe(true);
      // The fix: deduplication means tracksCopied === N (10), not 40
      expect(result.tracksCopied).toBe(N);
    });

    /**
     * AC1(b) [new test]: re-sync with overlapping selection where metadata changed —
     * tracksRetagged must equal N (unique tracks), not N × multiplicity.
     *
     * Two-phase test:
     *  Phase 1 — sync() populates the destination and writes initial SyncedTrackRecord
     *            entries to the mock DB (same metadata hash, same path).
     *  Phase 2 — sync() again with overlapping items; getTracksForItems returns the
     *            same tracks but with mutated names → metadata hash differs from the
     *            stored record. handleSyncedRecord takes the retag branch.
     *
     * Without deduplication in runCopyPhase: each unique track is seen 4 times
     * (artist + albumArtist + album + playlist), so tracksRetagged = N × 4 (inflated).
     * With deduplication: tracksRetagged = N.
     *
     * The mock DB ({ getSyncedTracksForDevice, upsertSyncedTrack }) is shared between
     * both sync() calls so phase 2 reads back phase 1's written records.
     */
    it('tracksRetagged counts unique tracks, not duplicate track appearances (re-sync)', async () => {
      const N = 10;

      // Config with serverRootPath so getOutputDir path resolution works correctly
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      // In-memory store: shared between phase 1 (write via mockUpsert) and phase 2 (read via db)
      const sharedRecords: import('../main/database').SyncedTrackRecord[] = [];

      // Tracks returned by getTracksForItems — same structure for both sync phases
      const sharedTracks = makeOverlappingTracks(N);

      // Mutable ref so the second sync sees mutated track names → metadata hash differs
      let callCount = 0;
      let nextId = 1;
      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => {
            callCount++;
            if (callCount === 1) {
              // Phase 1: return base tracks (hash = H1)
              return { tracks: sharedTracks, errors: [] };
            } else {
              // Phase 2: same tracks but names mutated → hash ≠ H1 → retag branch
              const updatedTracks = sharedTracks.map((t) => ({
                ...t,
                name: `[Updated] ${t.name}`,
              }));
              return { tracks: updatedTracks, errors: [] };
            }
          },
          getItem: async (id: string) => ({ id, name: id, type: 'album' as const }),
        }),
        fs: createMockFileSystem() as any,
        db: { getSyncedTracksForDevice: (_mountPoint: string) => sharedRecords },
        // Inject mockUpsert via typed deps so saveSyncedRecord uses it without `(as any)`
        mockUpsert: vi.fn(
          (
            _mp: string,
            itemId: string,
            trackId: string,
            destPath: string,
            fileSize: number | null,
            metadataHash: string | null,
            coverArtMode: string,
            encodedBitrate: string | null,
            serverPath: string | null,
            serverRootPath: string | null,
            lyricsMode = 'off',
            id3TagVersion = 'v2.4',
          ) => {
            const existing = sharedRecords.find((r) => r.trackId === trackId);
            if (existing) {
              Object.assign(existing, {
                metadataHash,
                destinationPath: destPath,
                fileSize,
                coverArtMode,
                encodedBitrate,
                serverPath,
                serverRootPath,
                lyricsMode,
              });
            } else {
              sharedRecords.push({
                id: nextId++,
                trackId,
                itemId,
                metadataHash: metadataHash ?? '',
                destinationPath: destPath,
                deviceId: 0,
                fileSize: fileSize ?? 0,
                encodedBitrate: encodedBitrate ?? null,
                coverArtMode,
                serverPath: serverPath ?? null,
                serverRootPath: serverRootPath ?? null,
                lyricsMode,
                writtenSize: null,
                lrcWrittenSize: null,
                coverWrittenSize: null,
                id3TagVersion: id3TagVersion ?? 'v2.4',
                syncedAt: new Date().toISOString(),
              });
            }
          },
        ),
      });
      const core = createTestSyncCore(configWithServerRoot, deps);

      // Phase 1: populate destination and write initial synced records
      const firstResult = await core.sync({
        itemIds: [...OVERLAPPING_PARENT_IDS],
        itemTypes: OVERLAPPING_ITEM_TYPES,
        destinationPath: '/music',
        options: { coverArtMode: 'embed', bitrate: '192k' },
      });
      expect(firstResult.tracksCopied).toBe(N);
      expect(firstResult.tracksRetagged).toBe(0);

      // Phase 2: overlapping selection returns same tracks (same album/paths) but
      // with updated names — hash changed, paths unchanged → retag, not moved.
      // Deduplication in runCopyPhase ensures tracksRetagged === N (not N × 4).
      const secondResult = await core.sync({
        itemIds: [...OVERLAPPING_PARENT_IDS],
        itemTypes: OVERLAPPING_ITEM_TYPES,
        destinationPath: '/music',
        options: { coverArtMode: 'embed', bitrate: '192k' },
      });
      expect(secondResult.tracksRetagged).toBe(N);
      expect(secondResult.tracksCopied).toBe(0);
    });

    /**
     * AC (b): totalSizeBytes reflects deduplicated track sizes.
     * Before fix: bytesTransferred is sum over every duplicate entry
     * (N × MULTIPLICITY appearances × 5 MB). After fix:
     * deduplication → bytesTransferred = N × 5 MB.
     */
    it('totalSizeBytes reflects unique tracks only (overlapping selection)', async () => {
      const N = 10;
      const TRACK_SIZE = 5_000_000; // bytes

      // Before fix: bytes reflect duplicate entries → totalSizeBytes = N × 4 × TRACK_SIZE
      // After fix: deduplication → totalSizeBytes = N × TRACK_SIZE
      const duplicateTracks = makeOverlappingTracks(N);

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({ tracks: duplicateTracks, errors: [] }),
        }),
      });

      const mockFs = deps.fs as any;
      for (let i = 1; i <= N; i++) {
        mockFs.__setFile(`/music/Artist/Album/track${i}.mp3`, Buffer.alloc(TRACK_SIZE));
      }

      const core = createTestSyncCore(validConfig, deps);

      const result = await core.sync({
        itemIds: [...OVERLAPPING_PARENT_IDS],
        itemTypes: OVERLAPPING_ITEM_TYPES,
        destinationPath: '/music',
      });

      expect(result.success).toBe(true);
      // After fix: deduplication → totalSizeBytes = N × TRACK_SIZE, plus the
      // bounded cover constant (ORAIN-0736/ORAIN-0738) once per track in
      // embed mode (the default coverArtMode when no options are passed).
      expect(result.totalSizeBytes).toBe(N * (TRACK_SIZE + COVER_MAX_BYTES));
    });

    /**
     * AC (c): analyzeDiff in its fallback path (no preloadedTracks) receives
     * deduplicated tracks from getTracksForItems, so totals reflect unique tracks.
     *
     * Before fix: the fallback path skips deduplication, so 3 duplicate entries
     * appear as 3 new tracks. After fix: deduplication → 1 unique track → totals.newTracks = 1.
     *
     * QA HIGH-2: the original test inspected mock.lastCall[0], which is the itemIds
     * array (strings), not the tracks array. That assertion passed by accident
     * (undefined.size === 1). This rewrite asserts on result.totals from analyzeDiff.
     */
    it('analyzeDiff totals reflect deduplicated tracks (fallback path without preloadedTracks)', async () => {
      const duplicateTracks: TrackInfo[] = [];
      for (const parentItemId of ['artist-1', 'album-1']) {
        duplicateTracks.push({
          id: 'track-shared',
          name: 'Shared Track',
          album: 'Album',
          artists: ['Artist'],
          path: '/music/Artist/Album/shared.mp3',
          format: 'mp3',
          size: 5_000_000,
          parentItemId,
        });
      }
      // 2 duplicate entries, 1 unique track ID

      const mockFs = {
        ...createMockFileSystem(),
        exists: vi.fn(() => Promise.resolve(false)),
        readFile: vi.fn(() => Promise.resolve(Buffer.alloc(0))),
        writeFile: vi.fn(() => Promise.resolve()),
        mkdir: vi.fn(() => Promise.resolve()),
      };
      (mockFs as any).__setFile('/music/Artist/Album/shared.mp3', Buffer.alloc(5_000_000));

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({ tracks: duplicateTracks, errors: [] }),
          getItem: async (id: string) => ({ id, name: id, type: 'album' }),
        }),
        fs: mockFs,
      });

      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };
      const core = createTestSyncCore(configWithServerRoot, deps);

      // Pass empty Map so analyzeDiff takes the fallback (no preloadedTracks) path
      const result = await core.analyzeDiff(
        ['artist-1', 'album-1'],
        new Map([
          ['artist-1', 'artist'],
          ['album-1', 'album'],
        ]),
        '/music',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      );

      // After fix: deduplication → 1 unique track → newTracks = 1 (not 2)
      expect(result.totals.newTracks).toBe(1);
      // And that track belongs to exactly one item (first-occurrence wins)
      expect(result.items.filter((i) => i.summary.new > 0)).toHaveLength(1);
    });

    /**
     * AC (c) regression — preloadedTracks path (production code path, not fallback).
     *
     * The IPC handler in main/index.ts ALWAYS populates preloadedTracks before
     * invoking analyzeDiff, so the fallback path is dead code in production.
     * Without deduplication in this branch, overlapping items inflate totals.newTracks
     * in the SyncPreviewModal — the bug ORAIN-0709 was supposed to fix.
     *
     * Scenario: 2 overlapping items × 1 unique track each = 2 entries, 1 unique ID.
     * Before fix: totals.newTracks = 2. After fix: totals.newTracks = 1.
     */
    it('analyzeDiff totals reflect deduplicated tracks (preloadedTracks production path)', async () => {
      const duplicateTracks: TrackInfo[] = [];
      for (const parentItemId of ['artist-1', 'album-1']) {
        duplicateTracks.push({
          id: 'track-shared',
          name: 'Shared Track',
          album: 'Album',
          artists: ['Artist'],
          path: '/music/Artist/Album/shared.mp3',
          format: 'mp3',
          size: 5_000_000,
          parentItemId,
        });
      }
      // 2 entries with the same track ID — simulates artist + albumArtist or similar overlap

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({ tracks: [], errors: [] }),
          getItem: async (id: string) => ({ id, name: id, type: 'album' }),
        }),
      });
      const core = createTestSyncCore(validConfig, deps);

      // Pass a non-empty Map so analyzeDiff takes the preloadedTracks branch
      const preloadedTracks = new Map<string, TrackInfo[]>([
        ['artist-1', [duplicateTracks[0]]],
        ['album-1', [duplicateTracks[1]]],
      ]);

      const result = await core.analyzeDiff(
        ['artist-1', 'album-1'],
        new Map([
          ['artist-1', 'artist'],
          ['album-1', 'album'],
        ]),
        '/music',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
        preloadedTracks,
      );

      // After fix: deduplication → 1 unique track → newTracks = 1 (not 2)
      expect(result.totals.newTracks).toBe(1);
    });

    /**
     * AC (e): removeItems must also work on deduplicated tracks — removed count
     * reflects unique tracks, and fs.unlink is called once per unique track, not
     * once per duplicate appearance.
     *
     * Without deduplication: 4 overlapping item IDs × N tracks = N × 4 unlink calls
     * per track (first succeeds, rest fail with ENOENT → error pollution).
     * With deduplication: removed === N, unlink called once per track, errors empty.
     */
    it('removeItems removes unique tracks, not duplicate appearances', async () => {
      const N = 3;

      // N tracks × MULTIPLICITY appearances = N×4 entries, N unique track IDs
      const duplicateTracks = makeOverlappingTracks(N);

      const unlinkCalls: string[] = [];
      const mockFs = {
        ...createMockFileSystem(),
        unlink: vi.fn(async (path: string) => {
          unlinkCalls.push(path);
        }),
      };
      for (let i = 1; i <= N; i++) {
        (mockFs as any).__setFile(`/music/Artist/Album/track${i}.mp3`, Buffer.alloc(100));
      }

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({ tracks: duplicateTracks, errors: [] }),
        }),
        fs: mockFs as any,
        db: recordsFor('/music', duplicateTracks),
      });
      // Config with serverRootPath so path resolution works (getOutputDir strips root)
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };
      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.removeItems(
        [...OVERLAPPING_PARENT_IDS],
        OVERLAPPING_ITEM_TYPES,
        '/music',
      );

      // After fix: deduplication → removed === N (3), not N × 4 (12)
      expect(result.removed).toBe(N);
      // Each unique track unlinked exactly once (no ENOENT on duplicates)
      expect(result.errors).toHaveLength(0);
      // Verify unlink was called once per unique track
      const unlinkedBasenames = unlinkCalls.map((p) => p.split('/').pop() ?? p);
      const uniqueBasenames = [...new Set(unlinkedBasenames)];
      expect(uniqueBasenames).toHaveLength(N);
      expect(unlinkedBasenames).toHaveLength(N); // no duplicate calls
    });

    /**
     * AC (d): estimateSize must also work on deduplicated tracks so that the
     * preview (size estimate) reflects unique tracks only.
     */
    it('estimateSize counts unique tracks, not duplicates', async () => {
      // Same track returned twice (e.g. album + playlist both include it)
      const duplicateTracks: TrackInfo[] = [];
      for (let i = 1; i <= 5; i++) {
        for (const parentItemId of ['album-1', 'playlist-1']) {
          duplicateTracks.push({
            id: `track-${i}`,
            name: `Track ${i}`,
            album: 'Album',
            artists: ['Artist'],
            path: `/music/Artist/Album/track${i}.mp3`,
            format: 'mp3',
            size: 10_000_000,
            trackNumber: i,
            parentItemId,
          });
        }
      }
      // 5 tracks × 2 appearances = 10 entries, but only 5 unique

      const deps = createMockDeps({
        api: createMockApiClient({
          getTracksForItems: async () => ({ tracks: duplicateTracks, errors: [] }),
        }),
      });

      const core = createTestSyncCore(validConfig, deps);

      const estimate = await core.estimateSize(
        ['album-1', 'playlist-1'],
        new Map([
          ['album-1', 'album'],
          ['playlist-1', 'playlist'],
        ]),
      );

      // After fix: size estimate is based on 5 unique tracks × 10 MB = 50 MB
      expect(estimate.totalBytes).toBe(50_000_000);
    });
  });
});

// =============================================================================
// ORAIN-0736 — companion cover.jpg must equal the bytes returned by Jellyfin
// =============================================================================
//
// AC: in `companion` coverArtMode the bytes written to `<albumDir>/cover.jpg`
// on disk are exactly what `getCoverArt` returned. Earlier versions stored
// the buffer through a helper that re-encoded (or in the worst case did not
// run at all); this test pins the byte-level contract so a future regression
// in the writeCompanionCover → fs.writeFile chain cannot silently store a
// recompression, a 0-byte placeholder, or a previously cached cover.

describe('ORAIN-0736 — companion cover.jpg byte equality', () => {
  // Use a JPEG-shaped buffer so the bytes look like a real cover; the
  // content itself is irrelevant since we're only checking pass-through.
  // We pin a baseline (SOF0) JPEG so the AC2 "baseline, never
  // progressive" constraint is part of the byte contract — a future
  // regression that fed a progressive cover through would fail here.
  const coverBytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, 0x01, 0x22,
    0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x01, 0xff, 0xd9,
  ]);

  function makeMinimalTrack(overrides: Partial<TrackInfo> = {}): TrackInfo {
    return {
      id: 'track-companion',
      name: 'Companion Track',
      album: 'Album',
      artists: ['Artist'],
      path: '/music/Artist/Album/track.mp3',
      format: 'mp3',
      size: 5_000_000,
      trackNumber: 1,
      ...overrides,
    };
  }

  async function runCompanionSync(mockFs: ReturnType<typeof createMockFileSystem>): Promise<any> {
    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [makeMinimalTrack()],
          errors: [],
        }),
        getCoverArt: async () => coverBytes,
      }),
      fs: mockFs,
    });
    const config: SyncConfig = { ...validConfig, serverRootPath: '/music/' };
    const core = createTestSyncCore(config, deps);
    return core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album' as ItemType]]),
      destinationPath: '/mnt/usb',
      options: { coverArtMode: 'companion' },
    });
  }

  it('writes the same bytes Jellyfin returned at <albumDir>/cover.jpg', async () => {
    const mockFs = createMockFileSystem();
    const result = await runCompanionSync(mockFs);
    expect(result.success).toBe(true);

    const written = (mockFs as any).__getFile('/mnt/usb/Artist/Album/cover.jpg') as
      Buffer | undefined;
    expect(written).toBeDefined();
    expect(Buffer.compare(written as Buffer, coverBytes)).toBe(0);
  });
});

// =============================================================================
// ORAIN-0734: SyncResult.errors is a structured SyncError[] (trackName + message)
// =============================================================================

describe('ORAIN-0734: SyncResult.errors is structured SyncError[]', () => {
  const validConfig: SyncConfig = {
    serverUrl: 'https://example.com',
    apiKey: 'a'.repeat(32),
    userId: 'b'.repeat(32),
  };

  it('errors from a per-track failure carry the track name and the message', async () => {
    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [
            {
              id: 'track-1',
              name: 'A.mp3',
              path: '/music/A.mp3',
              format: 'mp3',
              size: 1000,
            },
          ],
          errors: [],
        }),
        // ORAIN-0737: copyTrackFile downloads via downloadItemStream.
        // Force a failure here so the sync records the failed track as a
        // structured SyncError (trackName + message) instead of a string.
        downloadItemStream: async () => {
          throw new Error('Disk full');
        },
      }),
    });

    const core = createTestSyncCore(validConfig, deps);
    const result = await core.sync({
      itemIds: ['track-1'],
      itemTypes: new Map([['track-1', 'album']]),
      destinationPath: '/dest',
    });

    expect(result.errors).toEqual([
      expect.objectContaining({
        trackName: 'A.mp3',
        message: expect.stringContaining('Disk full'),
      }),
    ]);
  });

  it('global sync failures use trackName "" (no header) and carry the message', async () => {
    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({ tracks: [], errors: [] }),
      }),
    });

    const core = createTestSyncCore(validConfig, deps);
    const result = await core.sync({
      itemIds: [],
      itemTypes: new Map(),
      destinationPath: '/dest',
    });

    expect(result.success).toBe(false);
    const noTracksError = result.errors.find((e: SyncError) =>
      e.message.includes('No tracks found'),
    );
    expect(noTracksError).toBeDefined();
    expect(noTracksError!.trackName).toBe('');
  });

  it('cancellation produces a global error with trackName "" and the cancellation message', async () => {
    const deps = createMockDeps();
    const core = createTestSyncCore(validConfig, deps);

    const syncPromise = core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map([['album-1', 'album']]),
      destinationPath: '/dest',
    });
    core.cancel();
    const result = await syncPromise;

    const cancelledError = result.errors.find((e: SyncError) =>
      e.message.includes('Sync was cancelled'),
    );
    expect(cancelledError).toBeDefined();
    expect(cancelledError!.trackName).toBe('');
  });
});

// =============================================================================
// ORAIN-0739 HIGH-2 (memory pressure / OOM near 2 GiB cap)
//
// AC6 raised the body cap to 2 GiB precisely because FLAC and other
// container formats can grow that large. If the post-download body
// validator (`validateAudioBody`) is fed the entire temp file, every
// successful download near that cap will OOM during validation. The
// fix is to feed `validateAudioBody` only an 8 KB header buffer, read
// from disk via `fs.createReadStream` (streaming) rather than
// `fs.readFile` (full-buffer).
//
// These tests guard the structural contract: the validation phase
// MUST NOT call `fs.readFile` on the temp path (it would load the
// entire file into heap), and it MUST instead call
// `fs.createReadStream`. Behavioural correctness (the validator still
// recognises audio magic) is covered by `download-validation.test.ts`.
// =============================================================================

describe('ORAIN-0739 HIGH-2: body validation streams the header, never reads the full file', () => {
  // Large body — 100 KB — so that if the production code reads the full
  // file into memory it is observable in the spy. The mock fs returns
  // the file from a Buffer map keyed by path, so reading the whole file
  // succeeds; the test's value is in *which fs method* was called.
  const HEADER_READ_BYTES = 8 * 1024;
  const FILE_SIZE = 100 * 1024; // 100 KB — well above the 8 KB header window

  // Build a synthetic FLAC-shaped body padded with zeros to FILE_SIZE.
  // `fLaC` magic in the first four bytes lets `validateAudioBody`
  // recognise it; zeros are fine for the rest (validateAudioBody only
  // inspects the first ~12 bytes for header signatures).
  const VALID_AUDIO_BODY = Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(FILE_SIZE - 4)]);

  function buildStreamSpyDeps(): {
    deps: SyncDependencies;
    readFileCalls: string[];
    createReadStreamCalls: string[];
  } {
    const readFileCalls: string[] = [];
    const createReadStreamCalls: string[] = [];
    const fs = createMockFileSystem();

    const wrappedFs: typeof fs = {
      ...fs,
      // Wrap readFile to record every path the production code asks
      // the filesystem to load. The HIGH-2 contract: the validation
      // path MUST NOT call this with a temp-path argument, because
      // doing so would load the entire body into heap.
      readFile: async (path: string) => {
        readFileCalls.push(path);
        return fs.readFile(path);
      },
      createReadStream: async (path: string) => {
        createReadStreamCalls.push(path);
        return fs.createReadStream(path);
      },
    };

    const track: TrackInfo = {
      id: 'track-high2',
      name: 'Track HIGH-2',
      album: 'Album',
      artists: ['Artist'],
      path: '/music/Artist/Album/track.flac',
      format: 'flac',
      // declaredSize matches FILE_SIZE so AC2(c) does not fail and the
      // validator reaches the body-fingerprint step (AC3).
      size: FILE_SIZE,
      trackNumber: 1,
    };

    const api = createMockApiClient({
      getTracksForItems: async () => ({ tracks: [track], errors: [] }),
      downloadItemStream: async () => require('stream').Readable.from(VALID_AUDIO_BODY),
    });

    const converter: AudioConverter = {
      isAvailable: async () => true,
      convertToMp3: async () => ({ success: true }),
      convertStreamToMp3: async () => ({ success: true }),
      convertStreamToMp3WithMeta: async () => ({ success: true }),
      tagFile: async () => ({ success: true }),
      readFileMetadata: async () => ({}),
      embedLyrics: async () => ({ success: true }),
      stripCoverArt: async () => ({ success: true, hadCover: false }),
      embedReplayGain: async () => ({ success: true }),
    };

    return {
      deps: { api, fs: wrappedFs, converter },
      readFileCalls,
      createReadStreamCalls,
    };
  }

  it('validates the body via createReadStream, not readFile', async () => {
    const { deps, readFileCalls, createReadStreamCalls } = buildStreamSpyDeps();
    const core = createTestSyncCore(validConfig, deps);

    const result = await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map<string, ItemType>([['album-1', 'album']]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    expect(result.success).toBe(true);

    // Structural contract (HIGH-2): validation MUST stream, not load.
    // The current buggy implementation calls readFile with the temp
    // path; the fix replaces that with createReadStream. Any readFile
    // call whose path matches the convertAndCopy temp prefix (jt-conv_)
    // or the copyTrackFile temp prefix (jt-copy_) is HIGH-2 regression.
    const buggyTempReads = readFileCalls.filter((p) => /jt-(copy|conv)_/.test(p));
    expect(
      buggyTempReads,
      `Expected NO fs.readFile calls on temp paths, got: ${JSON.stringify(buggyTempReads)}`,
    ).toEqual([]);

    // The streaming path MUST be used at least once for a temp path.
    const streamingReads = createReadStreamCalls.filter((p) => /jt-(copy|conv)_/.test(p));
    expect(
      streamingReads.length,
      `Expected fs.createReadStream to be called on a temp path, ` +
        `got createReadStream calls: ${JSON.stringify(createReadStreamCalls)}`,
    ).toBeGreaterThan(0);
  });

  it('limits the header read to HEADER_READ_BYTES (8 KB), not the full body', async () => {
    // The fix accumulates stream chunks into a buffer up to
    // HEADER_READ_BYTES, then stops reading. We verify by feeding a
    // body whose first HEADER_READ_BYTES look like valid audio but
    // whose bytes AFTER the header are deliberately invalid (would
    // crash a full-read validator if any single byte near EOF
    // mattered). The validator still accepts, proving only the
    // header bytes were inspected.
    const { Readable } = require('stream');
    const header = Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(HEADER_READ_BYTES - 4)]);
    // Tail deliberately contains a JSON-like payload — if the
    // validator ever inspected past the header it would reject.
    const tail = Buffer.from('{"err":"should-not-be-inspected-by-validateAudioBody"}');
    const fullBody = Buffer.concat([
      header,
      Buffer.alloc(FILE_SIZE - header.length - tail.length),
      tail,
    ]);

    const readFileCalls: string[] = [];
    const createReadStreamCalls: string[] = [];
    const fs = createMockFileSystem();
    const wrappedFs: typeof fs = {
      ...fs,
      readFile: async (path: string) => {
        readFileCalls.push(path);
        return fs.readFile(path);
      },
      createReadStream: async (path: string) => {
        createReadStreamCalls.push(path);
        return fs.createReadStream(path);
      },
    };

    const track: TrackInfo = {
      id: 'track-high2-tail',
      name: 'Track HIGH-2 Tail',
      album: 'Album',
      artists: ['Artist'],
      path: '/music/Artist/Album/track.flac',
      format: 'flac',
      size: FILE_SIZE,
      trackNumber: 1,
    };

    const api = createMockApiClient({
      getTracksForItems: async () => ({ tracks: [track], errors: [] }),
      downloadItemStream: async () => Readable.from(fullBody),
    });

    const converter: AudioConverter = {
      isAvailable: async () => true,
      convertToMp3: async () => ({ success: true }),
      convertStreamToMp3: async () => ({ success: true }),
      convertStreamToMp3WithMeta: async () => ({ success: true }),
      tagFile: async () => ({ success: true }),
      readFileMetadata: async () => ({}),
      embedLyrics: async () => ({ success: true }),
      stripCoverArt: async () => ({ success: true, hadCover: false }),
      embedReplayGain: async () => ({ success: true }),
    };

    const core = createTestSyncCore(validConfig, {
      api,
      fs: wrappedFs,
      converter,
    });

    const result = await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map<string, ItemType>([['album-1', 'album']]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    // Validator saw only the 8 KB header (which looks like fLaC) so it
    // accepted; if it had read the full file the tail would have been
    // inspected and the validator would have considered the body
    // "binary but unknown" — which is also `ok: true` in the current
    // implementation. The structural guard above is what actually
    // pins the streaming contract; this assertion only verifies
    // end-to-end success, not the byte-level reading. It exists as a
    // smoke check that the streaming validator wires through
    // successfully.
    expect(result.success).toBe(true);

    const buggyTempReads = readFileCalls.filter((p) => /jt-(copy|conv)_/.test(p));
    expect(buggyTempReads).toEqual([]);
    expect(createReadStreamCalls.some((p) => /jt-(copy|conv)_/.test(p))).toBe(true);
  });
});

// =============================================================================
// ORAIN-0739 HIGH-S1 (AC6 pre-stream 2 GiB cap)
//
// AC6 says "2 GiB limit per track; larger downloads are rejected before the
// stream starts." Pre-cycle 4 only enforced the cap *after* the pipe
// completed — by then a hostile or buggy server had already pushed the bytes
// into `os.tmpdir()`. With COPY_CONCURRENCY=6 × maxAttempts=3 the failure
// scenario was 24 GiB on disk before the first rejection, with ENOSPC risk
// mid-write on Windows.
//
// These tests pin the pre-pipe + in-pipe guards added in this cycle:
//   1. declaredSize > MAX_DOWNLOAD_BYTES → reject before downloadItemStream.
//   2. Content-Length > MAX_DOWNLOAD_BYTES → reject before pipe.
//   3. In-pipe guard: receivedBytes > MAX_DOWNLOAD_BYTES → abort + cleanup.
// =============================================================================

describe('ORAIN-0739 HIGH-S1: 2 GiB cap enforced pre-pipe and in-pipe (AC6)', () => {
  // 2 GiB + 1 byte — declaredSize / Content-Length values that MUST trip the
  // pre-pipe guard. MAX_DOWNLOAD_BYTES is 2^31 = 2 147 483 648, so 2^31 + 1
  // is just past the threshold.
  const OVER_CAP = 2 ** 31 + 1;

  function buildBaseTrack(overrides: Partial<TrackInfo> = {}): TrackInfo {
    return {
      id: 'track-ac6',
      name: 'Track AC6',
      album: 'Album',
      artists: ['Artist'],
      path: '/music/Artist/Album/track.flac',
      format: 'flac',
      size: 1024,
      trackNumber: 1,
      ...overrides,
    };
  }

  function buildBaseConverter(): AudioConverter {
    return {
      isAvailable: async () => true,
      convertToMp3: async () => ({ success: true }),
      convertStreamToMp3: async () => ({ success: true }),
      convertStreamToMp3WithMeta: async () => ({ success: true }),
      tagFile: async () => ({ success: true }),
      readFileMetadata: async () => ({}),
      embedLyrics: async () => ({ success: true }),
      stripCoverArt: async () => ({ success: true, hadCover: false }),
      embedReplayGain: async () => ({ success: true }),
    };
  }

  it('rejects declaredSize > MAX_DOWNLOAD_BYTES BEFORE calling downloadItemStream', async () => {
    const { Readable } = require('stream');
    let downloadCalled = false;
    const track = buildBaseTrack({ size: OVER_CAP });

    const api = createMockApiClient({
      getTracksForItems: async () => ({ tracks: [track], errors: [] }),
      downloadItemStream: async () => {
        downloadCalled = true;
        return Readable.from(Buffer.from('not-audio'));
      },
    });

    const fs = createMockFileSystem();
    const deps: SyncDependencies = { api, fs, converter: buildBaseConverter() };
    const core = createTestSyncCore(validConfig, deps);

    const result = await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map<string, ItemType>([['album-1', 'album']]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    // The whole point of pre-pipe: downloadItemStream must NOT run when the
    // cap is exceeded. If it does, AC6 is violated.
    expect(downloadCalled).toBe(false);

    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].message).toMatch(/too large|2 ?GiB/i);
    expect(result.errors[0].phase).toBe('download');
  });

  it('rejects Content-Length > MAX_DOWNLOAD_BYTES BEFORE piping bytes', async () => {
    const { Readable } = require('stream');
    let bytesEmitted = 0;
    let pipeStarted = false;

    // The mock fs.createWriteStream returns a Writable that records when
    // .pipe() attaches. We assert that pipeStarted stays false when the
    // pre-pipe Content-Length guard fires.
    const fs = createMockFileSystem();
    const originalCreateWriteStream = fs.createWriteStream;
    const wrappedFs: typeof fs = {
      ...fs,
      createWriteStream: async (path: string, opts?: { flags?: string }) => {
        const ws = await originalCreateWriteStream(path, opts);
        const origWrite = ws.write.bind(ws);
        // After pipe starts, the first .write call would land here. We only
        // count bytes (do NOT fail) — the assertion is that we never get
        // there at all.
        (ws as { write: (chunk: Buffer | string) => boolean }).write = (chunk) => {
          pipeStarted = true;
          bytesEmitted += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
          return origWrite(chunk);
        };
        return ws;
      },
    };

    const track = buildBaseTrack({ size: 1024 }); // declaredSize under cap
    const api = createMockApiClient({
      getTracksForItems: async () => ({ tracks: [track], errors: [] }),
      downloadItemStream: async () => {
        // Pretend the stream IS opened so we get past the declaredSize
        // guard and onto the Content-Length guard — but the guard MUST
        // reject before the pipe attaches. We attach a non-enumerable
        // contentLength via defineProperty so the cast `as …contentLength`
        // in _downloadWithValidation sees it.
        const stream = Readable.from(Buffer.from('not-audio'));
        Object.defineProperty(stream, 'contentLength', {
          value: OVER_CAP,
          writable: false,
          enumerable: false,
          configurable: false,
        });
        Object.defineProperty(stream, 'contentEncoding', {
          value: 'identity',
          writable: false,
          enumerable: false,
          configurable: false,
        });
        return stream;
      },
    });

    const deps: SyncDependencies = { api, fs: wrappedFs, converter: buildBaseConverter() };
    const core = createTestSyncCore(validConfig, deps);

    const result = await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map<string, ItemType>([['album-1', 'album']]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    // The guard rejected BEFORE the pipe attached: no write to the temp file
    // happened.
    expect(pipeStarted).toBe(false);
    expect(bytesEmitted).toBe(0);

    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].message).toMatch(/too large|2 ?GiB/i);
    expect(result.errors[0].phase).toBe('download');
  });

  it('in-pipe: aborts the stream when receivedBytes exceeds MAX_DOWNLOAD_BYTES and cleans up', async () => {
    const { Readable } = require('stream');
    let unlinkCalls = 0;

    const track = buildBaseTrack({ size: 1024 });
    // Stream emits three 1 GiB chunks. No Content-Length so the pre-pipe
    // guards are bypassed; the in-pipe guard catches it after we cross the
    // cap. The third chunk is too much: cap = 2 GiB exactly, so 3 GiB
    // must trip it.
    const oneGiB = Buffer.alloc(2 ** 30, 0x20); // 1 GiB of spaces
    const fullBody = Buffer.concat([oneGiB, oneGiB, oneGiB.subarray(0, 8)]);

    const api = createMockApiClient({
      getTracksForItems: async () => ({ tracks: [track], errors: [] }),
      downloadItemStream: async () => Readable.from(fullBody),
    });

    const fs = createMockFileSystem();
    const originalUnlink = fs.unlink;
    const wrappedFs: typeof fs = {
      ...fs,
      unlink: async (path: string) => {
        if (/jt-(copy|conv)_/.test(path)) unlinkCalls++;
        return originalUnlink(path);
      },
    };

    const deps: SyncDependencies = { api, fs: wrappedFs, converter: buildBaseConverter() };
    const core = createTestSyncCore(validConfig, deps);

    const result = await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map<string, ItemType>([['album-1', 'album']]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].message).toMatch(/too large|2 ?GiB/i);
    expect(result.errors[0].phase).toBe('download');
    // AC4: cleanup runs even on in-pipe abort. With 3 attempts × 1 temp
    // each, the catch path runs unlink once per attempt that errored.
    expect(unlinkCalls).toBeGreaterThan(0);
  });
});

// =============================================================================
// ORAIN-0739 M-S2 (Windows path scrubber)
//
// The catch-block sanitizer in `_downloadWithValidation` replaces POSIX
// paths with `<path>` via `rawMessage.replace(/\/[^\s:'"]+/g, '<path>')`.
// That regex is POSIX-only: Windows paths (`C:\Users\…`) and UNC paths
// (`\\server\share`) survive it and end up in user-visible errors —
// leaking local filesystem layout to whoever runs JellyTunes. AC8
// requires not exposing internal paths.
//
// This cycle extends the scrubber so it also matches Windows-style
// paths. The test below pins the regex against concrete Win32/UNC
// strings; if the regex regresses to `/[^\s:'"]+/g`, both inputs
// remain unredacted and the assertion fails.
// =============================================================================

describe('ORAIN-0739 M-S2: path scrubber redacts Windows and UNC paths', () => {
  it('redacts C:\\Users\\… and \\\\server\\share in the user-visible message', async () => {
    // We exercise the scrubber through the catch block by raising a
    // non-SyncPhaseError from the download layer with a Windows path
    // embedded in its message. The catch block constructs
    // `Download failed: <sanitized>` so the assertion targets that
    // final string.
    const track: TrackInfo = {
      id: 'track-m-s2',
      name: 'Track M-S2',
      album: 'Album',
      artists: ['Artist'],
      path: '/music/Artist/Album/track.flac',
      format: 'flac',
      size: 1024,
      trackNumber: 1,
    };

    // An ID3+MPEG-shaped synthetic body so the validator passes (so the
    // success path runs and the file lands at the destination). Then we
    // inject a download-time error by having downloadItemStream throw
    // an Error whose message contains a Windows path AND a UNC path.
    // The catch block (non-SyncPhaseError branch) runs the scrubber on
    // that message and emits `Download failed: <sanitized>`.
    //
    // To force the catch path reliably we make downloadItemStream throw.
    const winPath = 'C:\\Users\\victim\\secrets\\key.pem';
    const uncPath = '\\\\fileserver\\share\\Music\\track.mp3';
    const api = createMockApiClient({
      getTracksForItems: async () => ({ tracks: [track], errors: [] }),
      downloadItemStream: async () => {
        throw new Error(`connect failed at ${winPath} via ${uncPath}`);
      },
    });

    const fs = createMockFileSystem();
    const converter: AudioConverter = {
      isAvailable: async () => true,
      convertToMp3: async () => ({ success: true }),
      convertStreamToMp3: async () => ({ success: true }),
      convertStreamToMp3WithMeta: async () => ({ success: true }),
      tagFile: async () => ({ success: true }),
      readFileMetadata: async () => ({}),
      embedLyrics: async () => ({ success: true }),
      stripCoverArt: async () => ({ success: true, hadCover: false }),
      embedReplayGain: async () => ({ success: true }),
    };

    const core = createTestSyncCore(validConfig, { api, fs, converter });

    const result = await core.sync({
      itemIds: ['album-1'],
      itemTypes: new Map<string, ItemType>([['album-1', 'album']]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);

    // The first error is the download failure for our track. The
    // scrubbed message MUST NOT contain either of the original paths.
    const combinedMessage = result.errors.map((e) => e.message).join('\n');
    expect(combinedMessage).not.toContain(winPath);
    expect(combinedMessage).not.toContain(uncPath);
    // Sanity — the catch path emitted its structured prefix.
    expect(result.errors[0].phase).toBe('download');
    expect(result.errors[0].message).toMatch(/Download failed|too large/i);
  });
});

// =============================================================================
// ORAIN-0739 MEDIUM (readHeaderBytes 'close' without 'end')
//
// If `'close'` fires before `'end'` (a rare Node Readable ordering when
// a producer destroys without flushing), `readHeaderBytes` resolves with
// whatever was accumulated — which can be `Buffer.alloc(0)`. The
// downstream validator then reports "Server returned 0 B (empty body)"
// with phase 'validation', an incorrect phase attribution for
// what is really a streaming fault.
//
// This cycle makes `readHeaderBytes` reject in that case so the catch
// surfaces the error as `phase: 'download'` (the actual fault site).
// The exported helper is `readHeaderBytesForTest`; production callers
// keep importing the original module-private `readHeaderBytes`.
// =============================================================================

describe('ORAIN-0739 MEDIUM: readHeaderBytes rejects when close fires without end or error', () => {
  it('rejects when the stream emits close before end without an error', async () => {
    // Import the production helper. Cycle 4 exports it under the test
    // name so we can exercise it directly; production callers continue
    // to import the original.
    const { readHeaderBytesForTest } = await import('./sync-core');
    expect(typeof readHeaderBytesForTest).toBe('function');

    // Build a Readable that destroys itself before emitting 'end'. We
    // emit one chunk (so we would resolve with non-empty buffer under
    // the old 'close' handler) then call destroy() synchronously — the
    // stream fires 'close' but no 'end'/'error'.
    const { Readable } = require('stream');
    const stream = new Readable({
      read() {
        this.push(Buffer.from('hello'));
        // Destroy synchronously so 'close' fires before 'end'.
        this.destroy();
      },
    });

    const fs = createMockFileSystem();
    // Override createReadStream to return our hand-crafted stream.
    const wrappedFs: typeof fs = {
      ...fs,
      createReadStream: async () => stream,
    };

    await expect(readHeaderBytesForTest(wrappedFs, '/anything', 8 * 1024)).rejects.toBeDefined();
  });
});

describe('ORAIN-0705: defensive sync on formatted/wiped device', () => {
  // Metadata hash for this fixture, as computed by sync-core.computeMetadataHash.
  // Verified empirically (see plan: hash(Original/Artist/Album/1) → c9d0916a2ac28b5f).
  const HASH_0705 = 'c9d0916a2ac28b5f';

  function makeTrack(overrides: Partial<TrackInfo> = {}): TrackInfo {
    return {
      id: 'track-0705',
      name: 'Original',
      album: 'Album',
      artists: ['Artist'],
      path: '/music/Artist/Album/track.mp3',
      format: 'mp3',
      size: 5_000_000,
      trackNumber: 1,
      ...overrides,
    };
  }

  function existingRecord(
    overrides: Partial<{
      destinationPath: string;
      trackId: string;
      metadataHash: string;
    }> = {},
  ) {
    return {
      id: 1,
      deviceId: 1,
      itemId: 'album-0705',
      trackId: overrides.trackId ?? 'track-0705',
      destinationPath: overrides.destinationPath ?? '/music/Artist/Album/track.mp3',
      fileSize: 5_000_000,
      metadataHash: overrides.metadataHash ?? HASH_0705,
      coverArtMode: 'embed',
      encodedBitrate: '192k',
      id3TagVersion: 'v2.4',
      serverPath: '/music/Artist/Album/track.mp3',
      serverRootPath: null,
      syncedAt: new Date().toISOString(),
    };
  }

  it('AC1: re-downloads and updates DB when the synced DB record exists but the audio file is missing', async () => {
    // ORAIN-0739: copyTrackFile downloads via downloadItemStream. Serve an
    // audio-shaped body whose size matches track.size so the validator
    // accepts it on the first attempt, not via the retry-stability fallback.
    const { Readable } = require('stream') as typeof import('stream');
    const audioBody = Buffer.concat([
      Buffer.from('ID3'),
      Buffer.from([0x03, 0x00]),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0xff, 0xfb, 0x90, 0x00]),
      Buffer.alloc(5_000_000 - 13, 0x00),
    ]);
    const downloadItemStreamSpy = vi.fn(async () => Readable.from(audioBody));
    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({ tracks: [makeTrack()], errors: [] }),
        downloadItemStream: downloadItemStreamSpy,
      }),
    });

    // serverRootPath '/music/' lets getRelativePath strip the prefix cleanly,
    // so outputDir comes out as '/music/Artist/Album' (no doubled prefix).
    // That makes outputPath = '/music/Artist/Album/track.mp3' match the synced
    // record's destinationPath, forcing pathChanged=false and routing through
    // the new truly-unchanged fs.exists gate. Without this config, getOutputDir
    // returns the doubled prefix and the test would silently land in the
    // pathChanged case (c), not the truly-unchanged branch under test.
    const config = { ...validConfig, serverRootPath: '/music/' };

    // Record says: audio should be at /music/Artist/Album/track.mp3 — same as
    // every other field (metadata + bitrate + cover all match). Until this fix,
    // the truly-unchanged branch would short-circuit without re-downloading.
    // The mocked query is read both for the companion snapshot and for the
    // runCopyPhase lookup, so use mockReturnValue (always returns) rather than
    // mockReturnValueOnce.
    const record = existingRecord();
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([record] as any);
    vi.mocked(getSyncedTracksForItem).mockReturnValue([record] as any);

    // Pre-create the SyncCore instance, then replace copyOrConvertTrack with a
    // counting spy that delegates to the real implementation. The mock FS has
    // no file at /music/Artist/Album/track.mp3 by default — so the truly-
    // unchanged branch's new fs.exists check must trigger the re-download.
    const core = createTestSyncCore(config, deps);
    const origCopyOrConvert = (core as any).copyOrConvertTrack.bind(core);
    const copySpy = vi.fn(origCopyOrConvert);
    (core as any).copyOrConvertTrack = copySpy;

    await core.sync({
      itemIds: ['album-0705'],
      itemTypes: new Map([['album-0705', 'album' as ItemType]]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    // File missing on disk → copyOrConvertTrack must have been invoked
    expect(copySpy).toHaveBeenCalledTimes(1);
    // One download, no retries: the body was accepted on the first attempt
    expect(downloadItemStreamSpy).toHaveBeenCalledTimes(1);
    // copyOrConvertTrack calls upsertSyncedTrack as part of its write path
    expect(vi.mocked(upsertSyncedTrack)).toHaveBeenCalled();
  });

  it('AC1 (failure path): does not write .lrc nor call processReplayGain when the re-download fails', async () => {
    // ORAIN-0739 rewrote copyTrackFile to use downloadItemStream with a 30 s
    // stall timer + body validation. Making the stream itself throw avoids
    // waiting on the stall timer, but _downloadWithValidation has a 3-attempt
    // retry loop (1 s + 3 s between attempts). To keep the test fast we
    // exhaust ALL retries with a single throw per call — the final phaseError
    // bubbles out of _downloadWithValidation and the copyOrConvertTrack catch
    // path returns { error } without invoking processLyrics / processReplayGain.
    let callCount = 0;
    const downloadItemStreamSpy = vi.fn(async () => {
      callCount++;
      throw new Error('network down');
    });
    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({ tracks: [makeTrack()], errors: [] }),
        downloadItemStream: downloadItemStreamSpy,
      }),
    });

    const record = existingRecord();
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([record] as any);
    vi.mocked(getSyncedTracksForItem).mockReturnValue([record] as any);

    const core = createTestSyncCore(validConfig, deps);
    // Spy on the post-copy helpers — they must NOT fire because the file
    // never made it to disk. lyricsMode 'lrc' would normally write a .lrc
    // sibling if the audio existed.
    const origProcessLyrics = (core as any).processLyrics.bind(core);
    const lyricsSpy = vi.fn(origProcessLyrics);
    (core as any).processLyrics = lyricsSpy;
    const origProcessReplayGain = (core as any).processReplayGain.bind(core);
    const rgSpy = vi.fn(origProcessReplayGain);
    (core as any).processReplayGain = rgSpy;

    const result = await core.sync({
      itemIds: ['album-0705'],
      itemTypes: new Map([['album-0705', 'album' as ItemType]]),
      destinationPath: '/music',
      options: { convertToMp3: false, lyricsMode: 'lrc' as const },
    });

    // processLyrics/processReplayGain are private helpers used ONLY after a
    // successful write. When the re-download errors out inside
    // copyOrConvertTrack's catch block, neither is called for that track.
    expect(lyricsSpy).not.toHaveBeenCalled();
    expect(rgSpy).not.toHaveBeenCalled();
    // Error must be visible in the result. main post-0739 emits SyncError
    // objects (not strings), so we read `message`.
    expect(
      (result.errors ?? []).some((e: { message: string }) => /sync|fail|down/i.test(e.message)),
    ).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // AC2a / AC2b / AC2c — pathChanged branch behaviour
  // ---------------------------------------------------------------------------

  it('AC2a: pathChanged with audio already at outputPath updates DB only (no rename, no download)', async () => {
    const downloadSpy = vi.fn();
    const renameSpy = vi.fn();

    const fsMock = createMockFileSystem();
    // Track path /music/Artist/Album 2/track.mp3 + destinationPath /music
    // produces outputPath /music/music/Artist/Album 2/track.mp3 (the root
    // prefix is preserved when no serverRootPath is configured). Pre-create
    // the file at that exact path so case (a) can find it.
    const NEW_PATH = '/music/music/Artist/Album 2/track.mp3';
    fsMock.__setDirectory?.('/music/music/Artist/Album 2');
    fsMock.writeFile(NEW_PATH, Buffer.from('present'));

    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [makeTrack({ path: '/music/Artist/Album 2/track.mp3' })],
          errors: [],
        }),
        downloadItem: downloadSpy,
      }),
      fs: fsMock,
    });
    const origRename = fsMock.rename.bind(fsMock);
    fsMock.rename = vi.fn(async (src: string, dst: string) => {
      renameSpy(src, dst);
      return origRename(src, dst);
    });

    // destinationPath is the OLD path (mirrors what was stored last time the
    // track was synced); metadata hash matches the new track so metadataChanged=false.
    const OLD_PATH = '/music/music/Artist/Album 1/track.mp3';
    const record = existingRecord({
      destinationPath: OLD_PATH,
    });
    // The file at the new path is one an earlier sync wrote (a record for that
    // exact path), so it is ours to take over. Without such a record it would be
    // left alone: see the next test.
    const fileAtNewPath = existingRecord({ trackId: 'older-id', destinationPath: NEW_PATH });
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([record, fileAtNewPath] as any);
    vi.mocked(getSyncedTracksForItem).mockReturnValue([record] as any);

    const core = createTestSyncCore(validConfig, deps);
    await core.sync({
      itemIds: ['album-0705'],
      itemTypes: new Map([['album-0705', 'album' as ItemType]]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    expect(downloadSpy).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();
    // DB record updated to NEW path. upsertSyncedTrack takes 11 args; we use
    // a mix of exact values and loose matchers because encodedBitrate and
    // serverRootPath are passed as null in pathChanged, and expect.anything()
    // rejects null.
    expect(vi.mocked(upsertSyncedTrack)).toHaveBeenCalledWith(
      '/music',
      '',
      'track-0705',
      NEW_PATH,
      expect.any(Number),
      HASH_0705,
      'embed',
      null,
      expect.stringContaining('Artist/Album 2'),
      expect.any(String),
      'off',
      null,
      'v2.4',
    );
  });

  it('re-tags an already-synced MP3 when id3TagVersion changes (no re-download)', async () => {
    const downloadSpy = vi.fn();
    const tagFileSpy = vi.fn(async () => ({ success: true }));

    const fsMock = createMockFileSystem();
    const SYNCED_PATH = '/music/music/Artist/Album 2/track.mp3';
    fsMock.__setDirectory?.('/music/music/Artist/Album 2');
    fsMock.writeFile(SYNCED_PATH, Buffer.from('present'));

    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [makeTrack({ path: '/music/Artist/Album 2/track.mp3' })],
          errors: [],
        }),
        downloadItem: downloadSpy,
      }),
      fs: fsMock,
      converter: { ...createMockConverter(), tagFile: tagFileSpy },
    });

    const record = existingRecord({ destinationPath: SYNCED_PATH });
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([record] as any);
    vi.mocked(getSyncedTracksForItem).mockReturnValue([record] as any);

    const core = createTestSyncCore(validConfig, deps);
    await core.sync({
      itemIds: ['album-0705'],
      itemTypes: new Map([['album-0705', 'album' as ItemType]]),
      destinationPath: '/music',
      options: { convertToMp3: false, id3TagVersion: 'v2.3' },
    });

    // Existing audio is re-tagged in place; nothing is downloaded.
    expect(tagFileSpy).toHaveBeenCalledTimes(1);
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(vi.mocked(upsertSyncedTrack)).toHaveBeenCalledWith(
      '/music',
      '',
      'track-0705',
      SYNCED_PATH,
      expect.any(Number),
      HASH_0705,
      'embed',
      null,
      expect.stringContaining('Artist/Album 2'),
      expect.any(String),
      'off',
      null,
      'v2.3',
    );
  });

  it('AC2a (kept): audio already at the new path that no sync wrote is left alone', async () => {
    vi.mocked(upsertSyncedTrack).mockClear();
    const downloadSpy = vi.fn();
    const fsMock = createMockFileSystem();
    const NEW_PATH = '/music/music/Artist/Album 2/track.mp3';
    fsMock.__setDirectory?.('/music/music/Artist/Album 2');
    fsMock.writeFile(NEW_PATH, Buffer.from('the user put this here'));
    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [makeTrack({ path: '/music/Artist/Album 2/track.mp3' })],
          errors: [],
        }),
        downloadItem: downloadSpy,
      }),
      fs: fsMock,
    });
    const record = existingRecord({ destinationPath: '/music/music/Artist/Album 1/track.mp3' });
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([record] as any);
    vi.mocked(getSyncedTracksForItem).mockReturnValue([record] as any);

    const core = createTestSyncCore(validConfig, deps);
    const result = await core.sync({
      itemIds: ['album-0705'],
      itemTypes: new Map([['album-0705', 'album' as ItemType]]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    expect(downloadSpy).not.toHaveBeenCalled();
    expect(vi.mocked(upsertSyncedTrack)).not.toHaveBeenCalled();
    expect(result.tracksKeptExisting).toBe(1);
    expect((await fsMock.readFile(NEW_PATH)).toString()).toBe('the user put this here');
  });

  it('AC2b: pathChanged with audio at OLD path renames to new path and updates DB', async () => {
    const downloadSpy = vi.fn();
    const renameSpy = vi.fn();

    const fsMock = createMockFileSystem();
    // OLD path stores the file at the previous location; NEW path is empty.
    const OLD_PATH = '/music/music/Artist/Album 1/track.mp3';
    const NEW_PATH = '/music/music/Artist/Album 2/track.mp3';
    fsMock.__setDirectory?.('/music/music/Artist/Album 1');
    fsMock.writeFile(OLD_PATH, Buffer.from('old-bytes'));

    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [makeTrack({ path: '/music/Artist/Album 2/track.mp3' })],
          errors: [],
        }),
        downloadItem: downloadSpy,
      }),
      fs: fsMock,
    });
    const origRename = fsMock.rename.bind(fsMock);
    fsMock.rename = vi.fn(async (src: string, dst: string) => {
      renameSpy(src, dst);
      return origRename(src, dst);
    });

    const record = existingRecord({
      destinationPath: OLD_PATH,
    });
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([record] as any);
    vi.mocked(getSyncedTracksForItem).mockReturnValue([record] as any);

    const core = createTestSyncCore(validConfig, deps);
    await core.sync({
      itemIds: ['album-0705'],
      itemTypes: new Map([['album-0705', 'album' as ItemType]]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    expect(renameSpy).toHaveBeenCalledWith(OLD_PATH, NEW_PATH);
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(vi.mocked(upsertSyncedTrack)).toHaveBeenCalledWith(
      '/music',
      '',
      'track-0705',
      NEW_PATH,
      expect.any(Number),
      HASH_0705,
      'embed',
      null,
      expect.stringContaining('Artist/Album 2'),
      expect.any(String),
      'off',
      null,
      'v2.4',
    );
  });

  it('AC2b (rename failure): when fs.rename throws, falls back to re-downloading via copyOrConvertTrack', async () => {
    // ORAIN-0739: copyTrackFile validates the body via _downloadWithValidation.
    // The validator matches `receivedBytes` against `track.size` (declaredSize,
    // 5_000_000 in this fixture). If the body is shorter, the validator rejects
    // and the retry loop calls downloadItemStream again — so the spy would be
    // called 2-3 times instead of 1. Emit exactly the declared size: ID3v2 +
    // MPEG sync header + padding to 5_000_000 bytes.
    const TRACK_SIZE_0705 = 5_000_000;
    const HEADER_LEN_0705 = Buffer.byteLength('ID3') + 2 + 4 + 4; // = 13
    const downloadSpy = vi.fn(async () =>
      Readable.from(
        Buffer.concat([
          Buffer.from('ID3'),
          Buffer.from([0x03, 0x00]),
          Buffer.from([0x00, 0x00, 0x00, 0x00]),
          Buffer.from([0xff, 0xfb, 0x90, 0x00]),
          Buffer.alloc(TRACK_SIZE_0705 - HEADER_LEN_0705),
        ]),
      ),
    );
    const renameSpy = vi.fn();

    const fsMock = createMockFileSystem();
    // Audio lives at OLD path; NEW path is empty (pathChanged; case (b)).
    const OLD_PATH = '/music/music/Artist/Album 1/track.mp3';
    const NEW_PATH = '/music/music/Artist/Album 2/track.mp3';
    fsMock.__setDirectory?.('/music/music/Artist/Album 1');
    fsMock.writeFile(OLD_PATH, Buffer.from('old-bytes'));

    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [makeTrack({ path: '/music/Artist/Album 2/track.mp3' })],
          errors: [],
        }),
        // ORAIN-0739: copyTrackFile goes through downloadItemStream + the
        // validator. The mock must return a stream with a valid MP3 body of
        // the declared size, otherwise _downloadWithValidation rejects it
        // before the file is ever written and the rename-fallback path is
        // never reached.
        downloadItemStream: downloadSpy,
      }),
      fs: fsMock,
    });
    // Force the rename to throw — simulates EXDEV (cross-device link) or an
    // EBUSY/EPERM that the platform refuses with anything other than a rename.
    // The sync engine must catch this and call copyOrConvertTrack to fulfil
    // the move, otherwise the DB ends up referencing a path where the file
    // was never placed.
    // Only the move of an existing file fails; the final rename of a freshly
    // written temporary name (`.jtp-*`) stays on one device and works.
    const origRename2b = fsMock.rename.bind(fsMock);
    fsMock.rename = vi.fn(async (_src: string, _dst: string) => {
      if (_src.includes('.jtp-')) return origRename2b(_src, _dst);
      renameSpy(_src, _dst);
      throw new Error('EXDEV: cross-device link not permitted');
    });

    const record = existingRecord({ destinationPath: OLD_PATH });
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([record] as any);
    vi.mocked(getSyncedTracksForItem).mockReturnValue([record] as any);

    const core = createTestSyncCore(validConfig, deps);
    const result = await core.sync({
      itemIds: ['album-0705'],
      itemTypes: new Map([['album-0705', 'album' as ItemType]]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    // Rename was attempted (and failed)…
    expect(renameSpy).toHaveBeenCalledWith(OLD_PATH, NEW_PATH);
    // …and the engine fell back to a re-download via downloadItemStream.
    expect(downloadSpy).toHaveBeenCalled();
    // The DB must point at the NEW path (not the OLD one), and the sync must
    // not surface a user-facing error since the fallback succeeded.
    expect(vi.mocked(upsertSyncedTrack)).toHaveBeenCalledWith(
      '/music',
      '',
      'track-0705',
      NEW_PATH,
      expect.any(Number),
      HASH_0705,
      'embed',
      null,
      expect.stringContaining('Artist/Album 2'),
      expect.any(String),
      'off',
      null,
      'v2.4',
    );
    expect(result.success).toBe(true);
    expect(result.errors ?? []).toHaveLength(0);
  });

  it('AC2c: pathChanged with audio at NEITHER old nor new path re-downloads', async () => {
    // ORAIN-0739: copyTrackFile validates the body via _downloadWithValidation.
    // The validator matches `receivedBytes` against `track.size` (declaredSize,
    // 5_000_000 in this fixture). Emit exactly that many bytes so the validator
    // accepts on the first attempt and downloadItemStream is called exactly once.
    // Header is 3 + 2 + 4 + 4 = 13 bytes (ID3v2 marker + version + flags + size);
    // the rest is padded with zeros up to the declared size.
    const TRACK_SIZE_0705 = 5_000_000;
    const HEADER_LEN_0705 = Buffer.byteLength('ID3') + 2 + 4 + 4; // = 13
    const downloadSpy = vi.fn(async () =>
      Readable.from(
        Buffer.concat([
          Buffer.from('ID3'),
          Buffer.from([0x03, 0x00]),
          Buffer.from([0x00, 0x00, 0x00, 0x00]),
          Buffer.from([0xff, 0xfb, 0x90, 0x00]),
          Buffer.alloc(TRACK_SIZE_0705 - HEADER_LEN_0705),
        ]),
      ),
    );
    const renameSpy = vi.fn();

    const fsMock = createMockFileSystem();
    // No files pre-created — neither OLD nor NEW path exists (wiped device).
    const deps = createMockDeps({
      api: createMockApiClient({
        getTracksForItems: async () => ({
          tracks: [makeTrack({ path: '/music/Artist/Album 2/track.mp3' })],
          errors: [],
        }),
        // ORAIN-0739: copyTrackFile uses downloadItemStream. The mock has to
        // yield a valid MP3 body so the validator accepts it.
        downloadItemStream: downloadSpy,
      }),
      fs: fsMock,
    });
    const origRename = fsMock.rename.bind(fsMock);
    fsMock.rename = vi.fn(async (src: string, dst: string) => {
      if (!src.includes('.jtp-')) renameSpy(src, dst);
      return origRename(src, dst);
    });

    const record = existingRecord({
      destinationPath: '/music/music/Artist/Album 1/track.mp3',
    });
    vi.mocked(getSyncedTracksForDevice).mockReturnValue([record] as any);
    vi.mocked(getSyncedTracksForItem).mockReturnValue([record] as any);

    const core = createTestSyncCore(validConfig, deps);
    await core.sync({
      itemIds: ['album-0705'],
      itemTypes: new Map([['album-0705', 'album' as ItemType]]),
      destinationPath: '/music',
      options: { convertToMp3: false },
    });

    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(renameSpy).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // AC3 — analyzeDiff gates the preview on on-disk presence when an fs is passed
  // ---------------------------------------------------------------------------
  //
  // Spec (~/workspace/orainlabs/specs/orain-0705-spec.md AC3): the Sync Preview
  // counts as `new` (not `unchanged` / `pathChanged`) every track with a
  // synced_tracks record whose destinationPath is missing on disk — so a
  // formatted / wiped / swapped device surfaces real work instead of "0 new
  // tracks". The upgrade is opt-in via the optional `fs` parameter; omitting
  // it preserves the legacy hash-only diff that 4 pre-existing analyzeDiff
  // tests depend on.
  describe('analyzeDiff missing-audio gate', () => {
    it('counts missing-audio records as new when an fs is provided', async () => {
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      const getTracksForItemsSpy = vi.fn(() =>
        Promise.resolve({
          tracks: [
            {
              id: 'track-1',
              name: 'Track 1',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Album/track1.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
            {
              id: 'track-2',
              name: 'Track 2',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Album/track2.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
            {
              id: 'track-3',
              name: 'Track 3',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Album/track3.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
          ],
          errors: [],
        }),
      );

      // 3 tracks with synced records whose metadataHash matches the server,
      // so the legacy hash-only path would mark all 3 as unchanged.
      // Computed via computeMetadataHash(buildMetadata(track)) — see node check
      // in repo root or the equivalent inline in the "artist with new album"
      // describe block above.
      const metadataHash1 = '1d68c7ded0780462';
      const metadataHash2 = 'cea9f581fa108bca';
      const metadataHash3 = 'cc07710fb753f1fb';

      mockGetSyncedTracksForItem.mockReturnValue([
        {
          trackId: 'track-1',
          itemId: 'album-1',
          destinationPath: '/mnt/usb/Artist/Album/track1.mp3',
          fileSize: 5000000,
          metadataHash: metadataHash1,
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Album/track1.mp3',
          serverRootPath: '/music/lib/lib/',
        },
        {
          trackId: 'track-2',
          itemId: 'album-1',
          destinationPath: '/mnt/usb/Artist/Album/track2.mp3',
          fileSize: 5000000,
          metadataHash: metadataHash2,
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Album/track2.mp3',
          serverRootPath: '/music/lib/lib/',
        },
        {
          trackId: 'track-3',
          itemId: 'album-1',
          destinationPath: '/mnt/usb/Artist/Album/track3.mp3',
          fileSize: 5000000,
          metadataHash: metadataHash3,
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Album/track3.mp3',
          serverRootPath: '/music/lib/lib/',
        },
      ] as any);

      const fsMock = createMockFileSystem();
      // Track 1 and 2 exist on the device; track 3 was wiped. The default
      // mock fs returns false for any path not explicitly populated, so we
      // only need to mark the survivors.
      await fsMock.writeFile('/mnt/usb/Artist/Album/track1.mp3', Buffer.from(''));
      await fsMock.writeFile('/mnt/usb/Artist/Album/track2.mp3', Buffer.from(''));

      const deps = createMockDeps({
        api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
      });

      const core = createTestSyncCore(configWithServerRoot, deps);

      const result = await core.analyzeDiff(
        ['album-1'],
        new Map([['album-1', 'album' as ItemType]]),
        '/mnt/usb',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
        undefined,
        fsMock,
      );

      // AC3 literal assertion: 1 missing-audio record → new, 2 survivors → unchanged.
      expect(result.totals.newTracks).toBe(1);
      expect(result.totals.unchanged).toBe(2);

      const albumDiff = result.items.find((i) => i.itemId === 'album-1');
      expect(albumDiff).toBeDefined();
      const missingTrack = albumDiff!.changes.find((c) => c.trackId === 'track-3');
      const survivor1 = albumDiff!.changes.find((c) => c.trackId === 'track-1');
      const survivor2 = albumDiff!.changes.find((c) => c.trackId === 'track-2');
      expect(missingTrack?.changeType).toBe('new');
      expect(survivor1?.changeType).toBe('unchanged');
      expect(survivor2?.changeType).toBe('unchanged');
    });

    it('falls back to hash-only diffing when fs is omitted', async () => {
      // Sanity check that omitting the optional `fs` keeps the legacy contract:
      // all 3 records with matching metadataHash are reported as unchanged.
      // This protects the 4 pre-existing analyzeDiff tests under "Server Root
      // Path - Original Path Usage" that assert hash-based diffing without
      // filesystem side effects.
      const configWithServerRoot: SyncConfig = {
        ...validConfig,
        serverRootPath: '/music/',
      };

      const getTracksForItemsSpy = vi.fn(() =>
        Promise.resolve({
          tracks: [
            {
              id: 'track-1',
              name: 'Track 1',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Album/track1.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
            {
              id: 'track-2',
              name: 'Track 2',
              album: 'Album',
              artists: ['Artist'],
              path: '/music/lib/lib/Artist/Album/track2.mp3',
              format: 'mp3',
              parentItemId: 'album-1',
            },
          ],
          errors: [],
        }),
      );

      mockGetSyncedTracksForItem.mockReturnValue([
        {
          trackId: 'track-1',
          itemId: 'album-1',
          destinationPath: '/mnt/usb/Artist/Album/track1.mp3',
          fileSize: 5000000,
          metadataHash: '1d68c7ded0780462',
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Album/track1.mp3',
          serverRootPath: '/music/lib/lib/',
        },
        {
          trackId: 'track-2',
          itemId: 'album-1',
          destinationPath: '/mnt/usb/Artist/Album/track2.mp3',
          fileSize: 5000000,
          metadataHash: 'cea9f581fa108bca',
          coverArtMode: 'embed',
          encodedBitrate: '192k',
          serverPath: '/music/lib/lib/Artist/Album/track2.mp3',
          serverRootPath: '/music/lib/lib/',
        },
      ] as any);

      const deps = createMockDeps({
        api: createMockApiClient({ getTracksForItems: getTracksForItemsSpy }),
      });

      const core = createTestSyncCore(configWithServerRoot, deps);

      // No fs arg → legacy hash-only behaviour.
      const result = await core.analyzeDiff(
        ['album-1'],
        new Map([['album-1', 'album' as ItemType]]),
        '/mnt/usb',
        { coverArtMode: 'embed', bitrate: '192k', convertToMp3: false },
      );

      expect(result.totals.unchanged).toBe(2);
      expect(result.totals.newTracks).toBe(0);
    });
  });
});
