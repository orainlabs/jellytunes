/**
 * Sync Core Module
 *
 * Main orchestration module that coordinates API calls,
 * file operations, and progress reporting.
 */

import type {
  SyncConfig,
  SyncInput,
  SyncResult,
  SyncPhase,
  ProgressCallback,
  SizeEstimate,
  ItemType,
  DestinationValidation,
  SyncLogger,
  TrackInfo,
  TrackMetadata,
  CoverArtMode,
  TrackChange,
  ItemDiff,
  SyncDiffResult,
  FilesystemType,
  LyricsMode,
  SyncError,
  FetchFailure,
  RemovedOnServer,
} from './types';

import path from 'path';
import { randomUUID } from 'node:crypto';

import { ALL_AUDIO_EXTENSIONS, CONVERT_CONCURRENCY, COPY_CONCURRENCY } from './audio-formats';
import { buildConvertTempPath, buildCopyTrackTempPath } from './temp-path';
import { isPartFileName, partTempPath } from './part-name';
import { formatTrackFailed, logSyncStart, logSyncEnd, scrubPath } from '../main/log-scrub';
import { COVER_MAX_BYTES } from './cover-image';
import { validateAudioBody, validateDownloadSize, MAX_DOWNLOAD_BYTES } from './download-validation';

import {
  validateSyncConfig,
  resolveSyncOptions,
  getRelativePath,
  getFilenameFromPath,
  sanitizePathComponent,
  hasTraversalSegment,
  CONVERTIBLE_FORMATS,
} from './sync-config';
import { deduplicateTracks } from './track-dedup';
import {
  upsertSyncedTrack,
  getSyncedTracksForDevice,
  getSyncedTracksForItem,
  getItemIdsPredatingPlaylistMarker,
  getSyncedItems,
  updateSyncedTrackSizes,
  type SyncedTrackRecord,
  removeSyncedTracks,
} from '../main/database';

import {
  createApiClient,
  ApiError,
  type SyncApi,
  detectServerRootPath,
  isWindowsServerPath,
  toPosixServerPath,
} from './sync-api';

import {
  createNodeFileSystem,
  createFFmpegConverter,
  validateDestination,
  ensureDirectory,
  type FileSystem,
  type AudioConverter,
  mergeMetadata,
  syncErrorMessage,
} from './sync-files';

import {
  createProgressEmitter,
  createCancellationController,
  createProgressStats,
  PhaseManager,
  type ProgressEmitter,
  type CancellationController,
  SyncCancelledError,
} from './sync-progress';

/**
 * Validate that a path stays within allowed boundaries (prevent path traversal)
 */
function validatePathTraversal(basePath: string, relativePath: string): void {
  if (hasTraversalSegment(relativePath)) {
    throw new Error(
      `Path traversal attempt detected: "${relativePath}" would escape "${basePath}"`,
    );
  }

  // Normalize and verify the final path is still within base
  const normalizedBase = basePath.replace(/\/+$/, '');
  const normalizedFull = `${normalizedBase}/${relativePath}`.replace(/\/+/g, '/');

  if (!normalizedFull.startsWith(normalizedBase + '/') && normalizedFull !== normalizedBase) {
    throw new Error(
      `Path traversal attempt detected: final path "${normalizedFull}" escapes base "${basePath}"`,
    );
  }
}

// ─── Sync engine constants ───────────────────────────────────────────────────
/** Number of hex characters to keep from the metadata hash for change detection */
const METADATA_HASH_LENGTH = 16;

// ─── Sync engine helpers ─────────────────────────────────────────────────────

/**
 * Compute a truncated SHA-256 hash of normalized metadata fields.
 * Used to detect metadata changes without storing full metadata.
 * Hash is truncated to 16 chars — sufficient for change detection.
 */
function computeMetadataHash(meta: TrackMetadata): string {
  // Use Node's crypto module (available in Electron main process)

  const { createHash } = require('crypto');
  const normalized = JSON.stringify({
    title: meta.title ?? '',
    artist: meta.artist ?? '',
    albumArtist: meta.albumArtist ?? '',
    album: meta.album ?? '',
    year: meta.year ?? '',
    trackNumber: meta.trackNumber ?? '',
    discNumber: meta.discNumber ?? '',
    genres: (meta.genres ?? []).sort().join(','),
  });
  return createHash('sha256').update(normalized).digest('hex').slice(0, METADATA_HASH_LENGTH);
}

/**
 * Run `fn` over `items` with at most `concurrency` tasks in-flight at once.
 * Safe for single-threaded JS: index increment and queue pop are synchronous
 * between awaits, so no actual race conditions occur.
 */
async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let i = 0;
  async function worker(): Promise<void> {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

/**
 * Returns true when a track should be run through FFmpeg conversion.
 *
 * Rules:
 * - Non-MP3 lossless/incompatible formats → always convert
 * - Other non-MP3 formats (m4a, aac, ogg, opus, wma) → always convert
 * - MP3 → only convert if the source bitrate is KNOWN and exceeds the target
 *   (unknown bitrate = safe default: copy as-is to avoid unnecessary re-encoding)
 */
function needsConversion(
  track: { format: string; bitrate?: number },
  targetBitrateKbps: number,
): boolean {
  const fmt = track.format.toLowerCase();
  if (fmt === 'mp3') {
    // Re-encode only when we know the source is higher than the target
    return track.bitrate !== undefined && track.bitrate > targetBitrateKbps * 1000;
  }
  return true; // all non-MP3 formats need conversion
}

/** Parse bitrate option string to kbps number (e.g. '192k' → 192) */
function bitrateStringToKbps(bitrate: '128k' | '192k' | '320k'): number {
  return parseInt(bitrate, 10);
}

/**
 * Estimate MP3 size after re-encoding.
 * Uses ratio of target/source bitrate as size estimator.
 * Falls back to assuming 900kbps for lossless sources.
 */
function estimatedMp3Size(
  originalBytes: number,
  sourceBitrateKbps: number,
  targetBitrateKbps: number,
): number {
  const effectiveSource = sourceBitrateKbps > 0 ? sourceBitrateKbps : 900;
  return Math.floor(originalBytes * (targetBitrateKbps / effectiveSource));
}

/** Parse arbitrary bitrate string to kbps (e.g. '192k' → 192, '320k' → 320) */
function parseBitrateKbps(bitrate: string): number {
  return parseInt(bitrate.replace(/k$/i, ''), 10) || 192;
}

/**
 * ORAIN-0738: single per-track output-size estimator shared by the storage
 * bar (`estimateSize`) and the progress bar's numerator.
 *
 * Replaces the two previous ad-hoc calculations:
 *  - `totalBytesEstimate` summed `track.size` blindly (sync-core.ts:599),
 *    ignoring conversion AND the cover contribution.
 *  - `estimateSize` re-implemented `needsConversion` (sync-core.ts:1122) and
 *    ignored covers entirely.
 *
 * The conversion rule defers to {@link needsConversion}: an MP3 without
 * `track.bitrate` returns false, so the estimator falls through to
 * `track.size` — matching what the copy path does for that track. The
 * cover contribution is the caller's responsibility (`addCover`) because
 * "embed" applies per-track and "companion" applies once per album — the
 * caller has the album-grouping context.
 *
 * The total can deviate up to ~10 % from the bytes actually written
 * (cover bytes vary, bitrate-ratio is a coarse estimator); the real
 * destination size is reported separately at `[sync-end]` (ORAIN-0740).
 */
// =============================================================================
// ORAIN-0501 — github#27 / MAX_PATH handling
// =============================================================================

/** Windows MAX_PATH: usable characters = 260 minus the trailing NUL. */
export const WINDOWS_MAX_PATH = 259;

/**
 * Platform/filesystem combinations that trigger MAX_PATH truncation. Matches
 * the same gate `sanitizePathComponent` uses for character sanitization
 * (ORAIN-0725 — Win11 24H2+ can return `'unknown'` so we must gate on
 * `platform === 'win32'` directly when `filesystemType === 'unknown'`).
 */
function isMaxPathTarget(platform: NodeJS.Platform, filesystemType: FilesystemType): boolean {
  if (platform === 'win32') return true;
  return filesystemType === 'fat32' || filesystemType === 'exfat' || filesystemType === 'ntfs';
}

/**
 * Compute the final basename for `track` against the given sync options.
 * Pure: no fs, no network, no globals. Behaviour order:
 *
 *   1. Take `getFilenameFromPath(track.path)` if available (preserves the
 *      server's folder structure; this is the same shape
 *      `resolveCanonicalFilename` / `resolveFilenameFromPath` produce).
 *   2. Apply per-component sanitization when the target platform/filesystem
 *      requires it (matches `sanitizePathComponent`'s gate).
 *   3. Swap the extension to `.mp3` when `convertToMp3` is on and the
 *      source is in `CONVERTIBLE_FORMATS` — same predicate as
 *      `needsConversion`.
 *   4. If the resulting basename + the on-disk parent directory still
 *      overflows `WINDOWS_MAX_PATH`, shrink the basename in 8-char steps,
 *      always keeping the extension and the leading track-number prefix
 *      (`01 `, `02 `, …) when present so the player's track-number sort
 *      keeps working. Stops when the basename is 16 chars + extension.
 *
 * Pure helper; exported so `generateM3u8Files` and the file write paths
 * share one source of truth (AC6).
 */
export function buildTrackBasename(
  track: { name: string; path: string; format: string; trackNumber?: number },
  options: {
    convertToMp3: boolean;
    platform: NodeJS.Platform;
    filesystemType: FilesystemType;
  },
): string {
  // Step 1: seed the basename from the server-side path. We only fall
  // back to `name` when the path is missing (legacy callers / metadata-only
  // tracks).
  let base = track.path ? getFilenameFromPath(track.path) : track.name;
  if (!base) return base;

  // Step 2: per-component sanitization for windows-y targets. Platform is
  // injected so win32 sanitizes even when filesystemType is 'unknown'
  // (ORAIN-0725). On non-windows targets, this is a no-op.
  const sanitize = (s: string): string =>
    sanitizePathComponent(s, { platform: options.platform, filesystem: options.filesystemType });

  base = sanitize(base);

  // Step 3: extension swap for conversion. The predicate mirrors
  // `needsConversion` (config-driven, options.convertToMp3 + format check).
  if (
    options.convertToMp3 &&
    CONVERTIBLE_FORMATS.includes(
      track.format.toLowerCase() as (typeof CONVERTIBLE_FORMATS)[number],
    ) &&
    !base.toLowerCase().endsWith('.mp3')
  ) {
    base = base.replace(/\.[^.]+$/, '.mp3');
  }

  return base;
}

/**
 * Pick a basename whose `dir + sep + basename` length is `<= WINDOWS_MAX_PATH`.
 * Strategy:
 *   1. Always keep the file extension (`.mp3`).
 *   2. Always keep the trailing "track-number + title" segment when the
 *      filename contains ` - NN ` anywhere — that pattern matches the
 *      Jellyfin library filename shape (`Album - NN Title.flac`). The
 *      NN is what the player sorts by, so it must survive.
 *   3. Otherwise cut the stem to what fits, KEEPING ITS START (a leading
 *      track number must survive), and end the cut name with a short tag
 *      (`~` + 4 hex) derived from the full original name, so titles that
 *      begin the same way still get different names. Never lengthen a
 *      stem that already fits.
 *
 * If the directory alone already exceeds the budget, returns the basename
 * unchanged — the caller surfaces a `path > MAX_PATH` error rather than
 * silently producing a half-broken filename.
 */
export function shrinkBasenameToMaxPath(basename: string, dirWithSep: string): string {
  const fullPathLength = dirWithSep.length + basename.length;
  if (fullPathLength <= WINDOWS_MAX_PATH) return basename;

  const extMatch = basename.match(/(\.[^.]+)$/);
  const ext = extMatch ? extMatch[1] : '';

  // Look for the Jellyfin-style " - NN " track-number anchor anywhere in
  // the stem. The stem may legitimately begin with the album name; what
  // the player needs is the trailing " - NN Title" tail.
  const stem = extMatch ? basename.slice(0, basename.length - ext.length) : basename;
  const trackNumMatch = stem.match(/(?:^|\s-\s)(\d{1,3} [^/\\]+)$/);
  const trackNumTail = trackNumMatch ? trackNumMatch[1] : '';

  const available = WINDOWS_MAX_PATH - dirWithSep.length - ext.length;
  if (available <= 1) return basename; // dir is already too long; bail.

  if (trackNumTail && trackNumTail.length <= available) {
    // The track-number tail fits — keep it verbatim, and put as much of the
    // album prefix before it as the budget has room for, ended by the tag
    // of the full name so two albums in one folder cannot collide.
    const prefixBudget = available - trackNumTail.length - 1;
    if (prefixBudget >= NAME_TAG_LENGTH) {
      return `${cutWithTag(stem, basename, prefixBudget)} ${trackNumTail}${ext}`;
    }
    // No room for a prefix and its tag. When a prefix was dropped, two albums
    // can share this tail, so the tail itself carries the tag.
    if (stem === trackNumTail) return `${trackNumTail}${ext}`;
    return `${cutWithTag(trackNumTail, basename, available)}${ext}`;
  }

  // Fallback shrink: the name is cut to what fits and the START is kept, so a
  // leading track number survives. Never cut below the room that is free, and
  // never lengthen a stem that already fits. Cutting loses information, so
  // the cut name ends with a short tag derived from the full original name:
  // two titles that begin the same way stay two different files.
  const source = trackNumTail || stem;
  if (source.length <= available) return `${source}${ext}`;
  return `${cutWithTag(source, basename, available)}${ext}`;
}

const NAME_TAG_LENGTH = 5;

/** Short deterministic tag (`~` + 4 hex) from the full original name. */
function nameTag(original: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < original.length; i++) {
    h ^= original.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `~${h.toString(16).padStart(8, '0').slice(0, 4)}`;
}

/**
 * Cut `text` to `room` characters from the start and end it with the tag of
 * `original`. When even the tag does not fit, as much of the tag as fits.
 */
function cutWithTag(text: string, original: string, room: number): string {
  const tag = nameTag(original);
  if (room <= NAME_TAG_LENGTH) {
    // Hardly any room: the leading track number matters more than the tag.
    const lead = text.match(/^\d{1,3}/)?.[0] ?? '';
    if (lead && room <= lead.length) return lead.slice(0, Math.max(1, room));
    return `${lead}${tag.slice(0, Math.max(1, room - lead.length))}`;
  }
  const lead = text.match(/^\d{1,3}/)?.[0] ?? '';
  if (room - NAME_TAG_LENGTH < lead.length) {
    // Never cut into the track number: keep it whole and shorten the tag.
    return `${lead}${tag.slice(0, room - lead.length)}`;
  }
  return `${text.slice(0, room - NAME_TAG_LENGTH).trimEnd()}${tag}`;
}

/**
 * Format of the file that is on disk: its extension. Lyrics and ReplayGain are
 * written into that file, so the source format is wrong after a conversion
 * (a FLAC converted to MP3 is an MP3). Falls back to the track's format when
 * the path has no extension.
 */
function outputFormat(outputPath: string, trackFormat: string): string {
  const ext = outputPath.match(/\.([A-Za-z0-9]+)$/)?.[1];
  return (ext ?? trackFormat).toLowerCase();
}

export interface ResolveTrackDestinationPathInput {
  track: {
    id: string;
    name: string;
    path: string;
    format: string;
    trackNumber?: number;
  };
  /** Destination root (e.g. `W:\Music MP3s`). Pre-sanitized by `getOutputDir`. */
  outputDir: string;
  /** Server-side root to strip when computing the relative path. */
  serverRootPath: string;
  options: {
    convertToMp3: boolean;
    bitrate: '128k' | '192k' | '320k';
    filesystemType: FilesystemType;
    coverArtMode: CoverArtMode;
    lyricsMode: LyricsMode;
    embedMetadata: boolean;
    preserveStructure: boolean;
    platform: NodeJS.Platform;
    skipExisting: boolean;
  };
  /** Per-track segment root. When omitted, falls back to `options.platform`. */
  platform?: NodeJS.Platform;
  /** Per-track filesystem. When omitted, falls back to `options.filesystemType`. */
  filesystemType?: FilesystemType;
}

export interface ResolveTrackDestinationPathResult {
  /** Absolute path the file is written to. */
  outputPath: string;
  /** Final basename (already sanitized, extension swapped if needed). */
  outputFilename: string;
  /**
   * Path the m3u8 file writes — relative to `outputDir` so portable across
   * mounts. Empty string when the track has no serverRootPath (m3u8
   * generation already skips those entries).
   */
  relativePath: string;
  /**
   * `true` when `shrinkBasenameToMaxPath` actually shortened the basename.
   * AC3's "did not re-download" path is keyed off the rename logic in
   * `handleSyncedRecord`, which compares `synced.destinationPath` against
   * `outputPath` — no special-casing needed.
   */
  shortened: boolean;
}

/**
 * Single source of truth for "where does this track go?". Used by:
 *   - the file write path (`processTrack` → `copyOrConvertTrack`)
 *   - the rename path (`handleSyncedRecord` — same call, then diff against
 *     the previously-stored `syncedRecord.destinationPath`)
 *   - the diff preview (`analyzeDiff` — same call, then diff against DB)
 *   - the m3u8 entry path (`generateM3u8Files` — uses `relativePath`)
 *
 * All five callers MUST go through here, so the on-disk filename and the
 * m3u8 entry always agree (AC2 / AC6).
 */
export function resolveTrackDestinationPath(
  input: ResolveTrackDestinationPathInput,
): ResolveTrackDestinationPathResult {
  const platform = input.platform ?? input.options.platform;
  const filesystemType = input.filesystemType ?? input.options.filesystemType;
  const options = { ...input.options, platform, filesystemType };

  const basename = buildTrackBasename(input.track, {
    convertToMp3: options.convertToMp3,
    platform,
    filesystemType,
  });

  const isMaxPath = isMaxPathTarget(platform, filesystemType);
  const dirWithSep = input.outputDir.endsWith('/') ? input.outputDir : `${input.outputDir}/`;
  const finalBasename = isMaxPath ? shrinkBasenameToMaxPath(basename, dirWithSep) : basename;
  const shortened = finalBasename !== basename;

  const outputPath = `${dirWithSep}${finalBasename}`;

  // relativePath mirrors the on-disk filename inside the same directory
  // tree the file write uses. Re-derive the tree from `track.path` and
  // `serverRootPath`, then swap the LAST segment (the basename) for the
  // (possibly shortened) one above. The m3u8 generation MUST consume
  // this verbatim — no extension swap, no per-component sanitize of its
  // own — so AC2 "m3u8 entry points at an existing file" holds.
  //
  // Empty `serverRootPath` matches the `generateM3u8Files` skip-the-entry
  // behaviour: legacy records with `serverRootPath = NULL` cannot produce
  // a meaningful m3u8 entry.
  let computedRelative = '';
  if (input.serverRootPath && input.track.path) {
    const rawRelative = getRelativePath(input.track.path, input.serverRootPath);
    if (rawRelative) {
      const segments = rawRelative.split('/');
      // Per-component sanitization is already inside buildTrackBasename, so
      // the directory segments only need `name`-level cleanup to stay
      // matching `getOutputDir`'s output.
      const dirSegments = segments
        .slice(0, -1)
        .map((s) => sanitizePathComponent(s, { platform, filesystem: filesystemType }));
      computedRelative = [...dirSegments, finalBasename].join('/');
    }
  }

  return {
    outputPath,
    outputFilename: finalBasename,
    relativePath: computedRelative,
    shortened,
  };
}

export function estimateOutputBytes(
  track: { format: string; size?: number; bitrate?: number },
  options: {
    convertToMp3: boolean;
    bitrate: '128k' | '192k' | '320k';
    targetBitrateKbps: number;
    coverArtMode: CoverArtMode;
    addCover: boolean;
  },
): number {
  const audioSize =
    options.convertToMp3 && needsConversion(track, options.targetBitrateKbps)
      ? estimatedMp3Size(track.size ?? 0, (track.bitrate ?? 0) / 1000, options.targetBitrateKbps)
      : (track.size ?? 0);
  const coverSize = options.coverArtMode !== 'off' && options.addCover ? COVER_MAX_BYTES : 0;
  return audioSize + coverSize;
}

/** No-op logger used when no logger is injected (keeps module testable) */
const noopLogger: SyncLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trackFailed: () => {},
};

/**
 * ORAIN-0739 AC7: typed phase-tagged error raised from the download /
 * validation pipeline. `copyOrConvertTrack` catches it, reads `phase`, and
 * emits a structured `SyncError` with the same `message`. Non-sync errors
 * (FFmpeg, tag, write) bubble up as plain `Error` and the existing catch
 * block fills `phase: 'conversion' | 'tagging' | 'write'` based on the
 * failing method (kept by convention, no extra signal needed).
 */
export class SyncPhaseError extends Error {
  readonly phase: 'download' | 'validation';
  constructor(phase: 'download' | 'validation', message: string) {
    super(message);
    this.name = 'SyncPhaseError';
    this.phase = phase;
  }
}

/**
 * ORAIN-0739 rework: dedicated error class for stall-aborted downloads.
 * The previous implementation tagged the stall via a `stallTimeout`
 * boolean field on a plain `Error` set/read through unsafe casts
 * (`(err as Error & { stallTimeout?: boolean }).stallTimeout = true`).
 * That was fragile: any future `Error` with a truthy `stallTimeout`
 * field would trip the branch. `instanceof DownloadStalledError` makes
 * the classification exact and lets TS prove the relationship.
 *
 * This commit only adds the class. A follow-up commit wires the stall
 * timer to throw it and the catch block to recognise it via instanceof.
 */
export class DownloadStalledError extends Error {
  readonly stallTimeoutMs: number;
  constructor(stallTimeoutMs: number) {
    super(`No data from server for ${stallTimeoutMs / 1000} s`);
    this.name = 'DownloadStalledError';
    this.stallTimeoutMs = stallTimeoutMs;
  }
}

// ORAIN-0739 AC4: retry delays in milliseconds between download attempts
// (after the first). 2 retries → wait 1 s, then 3 s before re-issuing.
const DOWNLOAD_RETRY_DELAYS_MS = [1000, 3000] as const;
// ORAIN-0739 AC5: abort a download that sits idle for this long. The
// timeout fires from the LAST data event on the stream, so a slow track
// that consistently trickles bytes is unaffected; a stalled connection is
// killed promptly. The abort tears down the stream pipe and bubbles into
// the existing error handling.
const DOWNLOAD_STALL_TIMEOUT_MS = 30_000;

// ORAIN-0755: deduplicateTracks lives in ./track-dedup (pure module, shared with
// the renderer). Replaces the local copy that ORAIN-0709 introduced.

/**
 * Mock database interface for testing.
 */
interface MockDatabase {
  getSyncedTracksForDevice: (mountPoint: string) => SyncedTrackRecord[];
  removeSyncedTracks?: (mountPoint: string, trackIds: string[]) => void;
  updateSyncedTrackSizes?: (
    mountPoint: string,
    trackId: string,
    sizes: {
      writtenSize?: number | null;
      lrcWrittenSize?: number | null;
      coverWrittenSize?: number | null;
    },
  ) => void;
}

/**
 * Dependencies container (for dependency injection).
 */
export interface SyncDependencies {
  api: SyncApi;
  fs: FileSystem;
  converter: AudioConverter;
  logger?: SyncLogger;
  /**
   * Override for `process.platform`. Used by tests to inject `win32` /
   * `linux` / `darwin` without monkey-patching the global. Defaults to
   * `process.platform` at construction time. ORAIN-0725: the path sanitizer
   * gates on platform, so the platform the SyncCore runs under matters.
   */
  platform?: NodeJS.Platform;
  /** Mock database for testing. If provided, overrides getSyncedTracksForDevice. */
  db?: MockDatabase;
  /**
   * Test-only hook: if provided, `saveSyncedRecord` calls this instead of the real
   * `upsertSyncedTrack`. Allows tests to intercept and record DB writes so that a
   * second sync() call can read back what the first call wrote.
   */
  mockUpsert?: (
    mountPoint: string,
    itemId: string,
    trackId: string,
    destPath: string,
    fileSize: number | null,
    metadataHash: string | null,
    coverArtMode: string,
    encodedBitrate: string | null,
    serverPath: string | null,
    serverRootPath: string | null,
    lyricsMode: string,
    id3TagVersion?: string,
  ) => void;
}

/**
 * Default dependencies factory
 */
function createDefaultDependencies(config: SyncConfig, logger?: SyncLogger): SyncDependencies {
  return {
    api: createApiClient({
      baseUrl: config.serverUrl,
      apiKey: config.apiKey,
      userId: config.userId,
      logger,
    }),
    fs: createNodeFileSystem(),
    converter: createFFmpegConverter(logger),
  };
}

/** Path used to compare a recorded destination path with one built at run time. */
const PLAYLIST_MARKER_PREFIX = '#JELLYTUNES';
const PLAYLIST_MARKER = '#JELLYTUNES generated playlist - safe to regenerate';

function normalizeOwnedPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** File name as FAT and NTFS compare it. */
function fileNameKey(p: string): string {
  return path.posix.basename(normalizeOwnedPath(p)).toLowerCase();
}

/**
 * SyncCore implementation
 */

/**
 * MEDIUM-4: extracted named interface to keep the return signature of
 * `_downloadWithValidation` readable and reusable across both
 * `copyTrackFile` and `convertAndCopy` call sites.
 */
interface DownloadValidationResult {
  tmpPath: string;
  receivedBytes: number;
  contentLength: number | undefined;
  contentEncoding: string | undefined;
  contentType: string | undefined;
  declaredSize: number | undefined;
}

type CopyOrConvertResult = {
  retagged: boolean;
  moved: boolean;
  processed: boolean;
  skipped: boolean;
  lyricsAdded: number;
  /** A file the user owns sits where we would write: left untouched. */
  keptExisting?: boolean;
  /** ORAIN-0740 cycle 2 (AC2): true when this track went through the
   * FFmpeg conversion path. False for skipped, errored, or pure-copy
   * tracks. */
  converted: boolean;
  error?: string;
  /** ORAIN-0739 AC7: phase where the error originated, used by the
   * outer loop to fill `SyncError.phase`. Defaults are inferred from
   * the calling path so non-download errors still carry a phase. */
  errorPhase?: SyncError['phase'];
};

class SyncCoreImpl {
  private deps: SyncDependencies;
  private log: SyncLogger;
  private progressEmitter: ProgressEmitter;
  private cancellation: CancellationController;
  private serverRootPath: string;
  /**
   * Target platform — drives whether the path sanitizer runs on segments
   * even when `filesystemType` is `'unknown'`. ORAIN-0725: Windows 11 24H2+
   * removed the pre-24H2 Windows volume binary, so filesystem detection
   * on Win32 can return `'unknown'`
   * while the volume still rejects `<>:"/\|?*`. Injected so tests don't read
   * `process.platform` at test time.
   */
  private platform: NodeJS.Platform;
  private currentPhase: SyncPhase = 'fetching';
  /** Tracks album directories that have already received a cover.jpg (for companion mode dedup) */
  private processedCoverDirs = new Set<string>();
  /** Cover art cache keyed by Jellyfin album ID — avoids N HTTP requests for the same album's cover */
  private coverArtCache = new Map<string, Buffer>();
  /**
   * ORAIN-0749: in-flight cover-art fetches, keyed by cache key (albumId or
   * trackId when no albumId). When two tracks in the same album are copied
   * concurrently (`COPY_CONCURRENCY = 6`) they share the same promise so we
   * only ever pay for one HTTP round-trip per album. On settlement the
   * result is moved into `coverArtCache` (success) or
   * `coverArtFailedAlbums` (failure) and this entry is dropped.
   */
  private coverArtInFlight = new Map<string, Promise<Buffer | undefined>>();
  /**
   * ORAIN-0749: album IDs whose cover fetch (album first, track fallback)
   * failed. Lives outside `coverArtCache` so the ORAIN-0740 `[track-failed]`
   * line keeps `hasImage = false` for tracks in albums without art. Without
   * this, `hasImage` would falsely report true whenever a failed fetch was
   * cached, masking the missing cover from the diagnostic line.
   */
  private coverArtFailedAlbums = new Set<string>();
  /** Session-level counter for cover art fetch failures — used to emit a single UI warning */
  private coverArtFailCount = 0;

  /**
   * Persists a synced-track record to the database.
   * Delegates to `mockUpsert` when provided (testing override), otherwise calls
   * the real `upsertSyncedTrack`. Centralised here so tests can intercept writes
   * and have phase 2 of a two-phase sync() re-sync see phase 1's records.
   */
  private saveSyncedRecord(
    mountPoint: string,
    itemId: string,
    trackId: string,
    destPath: string,
    fileSize: number | null,
    metadataHash: string | null,
    coverArtMode: string,
    encodedBitrate: string | null,
    serverPath: string | null,
    serverRootPath: string | null,
    lyricsMode: string = 'off',
    id3TagVersion: string = 'v2.4',
    writtenSize: number | null = null,
  ): void {
    const fn = this.deps.mockUpsert;
    if (fn) {
      fn(
        mountPoint,
        itemId,
        trackId,
        destPath,
        fileSize,
        metadataHash,
        coverArtMode,
        encodedBitrate,
        serverPath,
        serverRootPath,
        lyricsMode,
        id3TagVersion,
      );
    } else {
      upsertSyncedTrack(
        mountPoint,
        itemId,
        trackId,
        destPath,
        fileSize,
        metadataHash,
        coverArtMode,
        encodedBitrate,
        serverPath,
        serverRootPath,
        lyricsMode,
        writtenSize,
        id3TagVersion,
      );
    }
  }

  constructor(config: SyncConfig, deps?: Partial<SyncDependencies>) {
    // Validate config
    const validation = validateSyncConfig(config);
    if (!validation.valid) {
      throw new Error(`Invalid config: ${validation.errors.join(', ')}`);
    }

    // Resolve logger first so we can pass it to createApiClient for debug logging
    const logger = deps?.logger ?? noopLogger;
    const defaults = createDefaultDependencies(config, logger);
    this.deps = {
      api: deps?.api ?? defaults.api,
      fs: deps?.fs ?? defaults.fs,
      converter: deps?.converter ?? defaults.converter,
      logger,
      db: deps?.db,
      mockUpsert: deps?.mockUpsert,
    };
    this.log = logger;
    this.progressEmitter = createProgressEmitter();
    this.cancellation = createCancellationController();
    // Default server root path if not provided
    this.serverRootPath = config.serverRootPath ?? '';
    // Default platform from process.platform — overridable through deps for tests.
    this.platform = (deps?.platform as NodeJS.Platform | undefined) ?? process.platform;
  }

  /**
   * Subscribe to progress updates
   */
  onProgress(callback: ProgressCallback): () => void {
    return this.progressEmitter.subscribe(callback);
  }

  /**
   * Cancel ongoing sync operation
   */
  cancel(): void {
    this.cancellation.cancel();
  }

  /**
   * Execute sync operation
   */
  async sync(input: SyncInput, onProgress?: ProgressCallback): Promise<SyncResult> {
    const startTime = Date.now();
    const stats = createProgressStats();
    stats.startTime = startTime;

    // ORAIN-0740: use caller's syncId if provided, otherwise mint a short
    // random id. Same pattern as index.ts (`v2SyncId = randomUUID().slice(0, 8)`).
    const syncId = input.syncId ?? randomUUID().slice(0, 8);

    const unsubscribe = onProgress ? this.progressEmitter.subscribe(onProgress) : () => {};

    const phaseManager = new PhaseManager(this.progressEmitter);
    const errors: SyncError[] = [];
    const tracksFailed: string[] = [];
    let totalTracks = 0;
    let lyricsAdded = 0;
    // ORAIN-0740 cycle 2 (AC2): bumped in runCopyPhase when a track
    // completes the FFmpeg pipeline. Declared here so the catch path can
    // include the partial count in the failure SyncResult — previously
    // the failure result silently dropped the conversion counter.
    // Note: this outer binding is never reassigned in sync() itself;
    // runCopyPhase has its own LOCAL `statsConverted` which is returned
    // through copyResult.statsConverted on the success path (line ~657).
    // The catch / cancellation paths read this unused-as-placeholder `0`.
    const statsConverted = 0;
    // ORAIN-0740 cycle 2 (HIGH): capture the SyncResult produced by either
    // the success path or the catch path so the finally block can emit a
    // [sync-end] line that always pairs the [sync-start] logged post-fetch.
    // Null only when something throws BEFORE building a result (e.g. error
    // building the SyncResult itself).
    let syncResult: SyncResult | null = null;
    // ORAIN-0740 cycle 2 (HIGH): sync-start is logged AFTER fetch+validation
    // (line ~576). Two early-return paths exist before that line — destination
    // validation failure (line 559) and zero-tracks (line 595). Neither emits
    // [sync-start], so the finally block must NOT emit [sync-end] for them.
    let syncStartEmitted = false;

    try {
      this.cancellation.reset();

      // AC-1: Snapshot companion directories BEFORE sync loop mutates DB records.
      // Query at sync start captures the pre-sync state of coverArtMode.
      // This prevents the race condition where runCopyPhase updates all records to
      // the new mode before cleanup can find the old companion records.
      // dir -> sizes of the cover.jpg a sync wrote there.
      const companionDirsSnapshot = new Map<string, Set<number>>();
      // .lrc path -> size a sync wrote (exact paths, from its records).
      const lrcSidecarsSnapshot = new Map<string, number>();
      try {
        const getTracks = this.deps.db?.getSyncedTracksForDevice ?? getSyncedTracksForDevice;
        const preSyncRecords = await Promise.resolve(getTracks(input.destinationPath));
        for (const rec of preSyncRecords) {
          if (rec.coverWrittenSize != null) {
            const dir = path.dirname(rec.destinationPath);
            const sizes = companionDirsSnapshot.get(dir) ?? new Set<number>();
            sizes.add(rec.coverWrittenSize);
            companionDirsSnapshot.set(dir, sizes);
          }
          if (rec.lrcWrittenSize != null) {
            lrcSidecarsSnapshot.set(
              rec.destinationPath.replace(/\.[^.\\/]+$/, '.lrc'),
              rec.lrcWrittenSize,
            );
          }
        }
      } catch (_e) {
        this.log.warn('Failed to load pre-sync companion records');
      }

      // Phase 1: Validation
      const destValidation = await this.runValidationPhase(input.destinationPath);
      if (!destValidation.valid) {
        return this.buildFailureResult(
          startTime,
          destValidation.errors.map((message) => ({ trackName: '', message })),
          stats,
        );
      }

      // Phase 2: Fetch
      const fetchResult = await this.runFetchPhase(input.itemIds, input.itemTypes, phaseManager);
      errors.push(...fetchResult.errors.map((message) => ({ trackName: '', message })));
      totalTracks = fetchResult.tracks.length;

      // ORAIN-0740 AC1: emit [sync-start] AFTER fetch so `tracks` carries
      // the real post-fetch total (the previous index.ts placeholder used
      // `itemIds.length` which reports albums, not tracks). This is the
      // only [sync-start] emission in the codebase — index.ts delegates.
      const options = resolveSyncOptions(input.options);
      // MP3 tag version is a per-destination setting. The converter is
      // shared by every MP3-muxing pass in this sync (convert, tagFile,
      // lyrics, ReplayGain, strip), so one call here keeps them all
      // consistent — the muxer would otherwise default back to v2.4 on a
      // later pass and silently undo the setting.
      this.deps.converter.setId3TagVersion?.(options.id3TagVersion ?? 'v2.4');
      // ORAIN-0770 AC1: per-type breakdown so support can read the line
      // and know what `items=N` actually means (3 album-artists vs 3
      // albums vs a mix). Built from `input.itemTypes` which the caller
      // (index.ts) populated in the renderer.
      const itemTypeBreakdown = new Map<ItemType, number>();
      for (const t of input.itemTypes.values()) {
        itemTypeBreakdown.set(t, (itemTypeBreakdown.get(t) ?? 0) + 1);
      }
      logSyncStart(this.log, {
        appVersion: input.appVersion ?? 'unknown',
        platform: this.platform,
        arch: process.arch,
        destinationPath: input.destinationPath,
        destinationFilesystem: input.destinationFilesystem ?? 'unknown',
        serverRootPath: this.serverRootPath,
        itemCount: input.itemIds.length,
        trackCount: totalTracks,
        options: {
          convertToMp3: options.convertToMp3 === true,
          bitrate: options.bitrate,
          coverArtMode: options.coverArtMode ?? 'embed',
          lyricsMode: options.lyricsMode ?? 'off',
          embedMetadata: options.embedMetadata ?? true,
          id3TagVersion: options.id3TagVersion ?? 'v2.4',
        },
        itemTypeBreakdown,
        syncId,
      });
      syncStartEmitted = true;

      if (totalTracks === 0) {
        return this.buildFailureResult(
          startTime,
          [{ trackName: '', message: 'No tracks found for selected items' }, ...errors],
          stats,
        );
      }

      // Phase 3: Copy
      await ensureDirectory(input.destinationPath, this.deps.fs);

      const copyResult = await this.runCopyPhase(
        input.destinationPath,
        input.itemTypes,
        fetchResult.tracks,
        options,
        phaseManager,
        tracksFailed,
        errors,
        stats,
        syncId,
      );
      lyricsAdded = copyResult.lyricsAdded;

      // Phase 4: Cleanup
      await this.runCleanupPhase(input.itemIds, input.itemTypes, input.destinationPath, options);
      // After the playlists are rewritten, so only real references protect a file.
      await this.removeLeftoverFlatCopies(input.destinationPath);

      // AC-1: When switching FROM companion mode, remove stale cover.jpg files.
      // Uses companionDirsSnapshot captured before the sync loop mutated DB records.
      const currentCoverMode = options.coverArtMode ?? 'embed';
      if (currentCoverMode !== 'companion' && companionDirsSnapshot.size > 0) {
        await this.cleanCoverFilesForNonCompanionMode(companionDirsSnapshot);
      }

      // AC-2: When lyricsMode is embed, clean up stale .lrc files from prior syncs
      // Also includes tracks previously synced with lrc mode (from DB)
      if (options.lyricsMode === 'embed') {
        await this.cleanLrcFilesForEmbedMode(lrcSidecarsSnapshot);
      }

      // Last, when the new copies and the playlists are written.
      const tracksRemoved = await this.removeConfirmed(
        input,
        fetchResult.tracks,
        tracksFailed,
        errors,
      );

      phaseManager.complete(stats);

      syncResult = {
        success: errors.length === 0,
        tracksCopied: stats.itemsProcessed,
        tracksConverted: copyResult.statsConverted ?? 0,
        tracksSkipped: stats.itemsSkipped,
        tracksKeptExisting: this.keptTracks,
        tracksShortened: this.shortenedTracks.size,
        playlistsKeptExisting: this.keptPlaylists,
        tracksRetagged: copyResult.statsRetagged,
        tracksMoved: copyResult.statsMoved,
        tracksRemoved,
        lyricsAdded,
        tracksFailed,
        errors,
        totalSizeBytes: stats.bytesTransferred,
        durationMs: Date.now() - startTime,
      };
      return syncResult;
    } catch (error) {
      if (error instanceof SyncCancelledError) {
        phaseManager.cancelled(stats.itemsProcessed, totalTracks || input.itemIds.length);
        syncResult = {
          success: false,
          tracksCopied: stats.itemsProcessed,
          tracksConverted: statsConverted ?? 0,
          tracksSkipped: stats.itemsSkipped,
          tracksRetagged: 0,
          tracksMoved: 0,
          tracksRemoved: 0,
          lyricsAdded: 0,
          tracksFailed: [],
          errors: [{ trackName: '', message: 'Sync was cancelled by user' }],
          totalSizeBytes: stats.bytesTransferred,
          durationMs: Date.now() - startTime,
          cancelled: true,
        };
        return syncResult;
      }

      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      phaseManager.error(errorMsg);

      syncResult = {
        success: false,
        tracksCopied: stats.itemsProcessed,
        tracksConverted: statsConverted ?? 0,
        tracksSkipped: stats.itemsSkipped,
        tracksRetagged: 0,
        tracksMoved: 0,
        tracksRemoved: 0,
        lyricsAdded,
        tracksFailed,
        errors: [...errors, { trackName: '', message: errorMsg }],
        totalSizeBytes: stats.bytesTransferred,
        durationMs: Date.now() - startTime,
      };
      return syncResult;
    } finally {
      this.ownedRecordsCache = null;
      unsubscribe();
      // ORAIN-0740 cycle 2 (HIGH): [sync-end] must ALWAYS follow [sync-start].
      // Previously the emission lived in index.ts after `await syncCore.sync(...)`,
      // so any unhandled error from a phase (network, FFmpeg crash, OOM) left
      // a stranded [sync-start] entry on disk — support couldn't tell whether
      // a sync was still running, had crashed, or was simply silent. Moving
      // the emission into the finally block of sync() pairs the lines at
      // their lifecycle point: whenever [sync-start] is logged (line ~570
      // post-fetch), either the success path or the catch path returns a
      // SyncResult, and that result feeds [sync-end] here.
      //
      // The early-return paths BEFORE [sync-start] (destination validation,
      // zero-tracks) intentionally never emit a start line, so the finally
      // block guards on `syncStartEmitted` to avoid orphan end lines.
      //
      // On the rare path where the try/catch itself throws a non-SyncError
      // (e.g. error in phaseManager.error above), we still emit [sync-end]
      // with zero counters — only thing missing then is the final byte total.
      if (syncStartEmitted) {
        const result = syncResult ?? buildFallbackFailureResult(startTime);
        logSyncEnd(this.log, {
          syncId,
          tracksCopied: result.tracksCopied,
          tracksConverted: result.tracksConverted,
          tracksRetagged: result.tracksRetagged,
          tracksSkipped: result.tracksSkipped,
          tracksFailed: result.tracksFailed.length,
          tracksRemoved: 0,
          durationMs: result.durationMs,
          totalSizeBytes: result.totalSizeBytes,
          cancelled: result.cancelled ?? false,
        });
      }
    }
  }

  // ─── Sync phases ────────────────────────────────────────────────────────────

  private async runValidationPhase(destinationPath: string): Promise<DestinationValidation> {
    this.currentPhase = 'fetching';
    return validateDestination(destinationPath, this.deps.fs);
  }

  private async runFetchPhase(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    phaseManager: PhaseManager,
  ): Promise<{ tracks: TrackInfo[]; errors: string[] }> {
    this.cancellation.throwIfCancelled();
    phaseManager.updateFetching(1, 3);

    const { tracks: rawTracks, errors } = await this.deps.api.getTracksForItems(itemIds, itemTypes);
    const tracks = deduplicateTracks(rawTracks);

    if (!this.serverRootPath && tracks.length > 0) {
      const detectedPath = detectServerRootPath(tracks);
      if (detectedPath) {
        this.serverRootPath = detectedPath;
        this.log.info(`Detected server root path: ${detectedPath}`);
      }
    }

    return { tracks, errors };
  }

  private async runCopyPhase(
    destinationPath: string,
    itemTypes: Map<string, ItemType>,
    tracks: TrackInfo[],
    options: ReturnType<typeof resolveSyncOptions>,
    phaseManager: PhaseManager,
    tracksFailed: string[],
    errors: SyncError[],
    stats: ReturnType<typeof createProgressStats>,
    syncId: string,
  ): Promise<{
    statsRetagged: number;
    statsMoved: number;
    lyricsAdded: number;
    syncedBasenames: string[];
    /** ORAIN-0740 cycle 2 (AC2): tracks that completed the FFmpeg path. */
    statsConverted: number;
  }> {
    this.currentPhase = 'copying';
    phaseManager.startCopying(tracks.length);

    const targetBitrateKbps = bitrateStringToKbps(options.bitrate ?? '192k');
    const anyWillConvert =
      options.convertToMp3 === true && tracks.some((t) => needsConversion(t, targetBitrateKbps));
    const concurrency = anyWillConvert ? CONVERT_CONCURRENCY : COPY_CONCURRENCY;

    // ORAIN-0738: storage and progress bars must share a single total —
    // the per-track destination-size estimate. We compute the same totals
    // for `totalBytesEstimate` (denominator) and per-track bumps
    // (numerator, inside the loop) by reusing `estimateOutputBytes` and
    // the same per-album companion-cover rule.
    const coverArtMode = options.coverArtMode ?? 'embed';
    const convertToMp3 = options.convertToMp3 === true;
    // Track which albumIds we've already counted a companion cover for, in
    // iteration order. Mirrors `processedCoverDirs` in writeCompanionCover
    // (the actual cover.jpg write dedupes by output dir; this Set mirrors
    // the per-track accounting). For the TOTAL it's only the unique
    // albumIds; for the numerator we want the same "first track of album
    // wins" rule so the two stay in sync.
    const companionCoverAlbumIds = new Set<string>();

    /** Does THIS track's destination estimate include a cover contribution? */
    const shouldAddCover = (track: TrackInfo): boolean => {
      if (coverArtMode === 'off') return false;
      if (coverArtMode === 'embed') return true;
      // companion: only the first track of each album contributes.
      if (!track.albumId) return false;
      if (companionCoverAlbumIds.has(track.albumId)) return false;
      companionCoverAlbumIds.add(track.albumId);
      return true;
    };

    let totalBytesEstimate = 0;
    for (const track of tracks) {
      totalBytesEstimate += estimateOutputBytes(track, {
        convertToMp3,
        bitrate: options.bitrate ?? '192k',
        targetBitrateKbps,
        coverArtMode,
        addCover: shouldAddCover(track),
      });
    }

    let completed = 0;
    let statsRetagged = 0;
    let statsMoved = 0;
    let lyricsAdded = 0;
    // ORAIN-0740 cycle 2 (AC2): real conversion counter — tracks that
    // completed the FFmpeg pipeline (willConvert=true && !error). The
    // previous [sync-end] line had `converted=tracksCopied`, which made
    // every sync look like it converted everything.
    let statsConverted = 0;
    const syncedBasenames: string[] = [];

    let allSyncedRecords: SyncedTrackRecord[] = [];
    try {
      const getTracks = this.deps.db?.getSyncedTracksForDevice ?? getSyncedTracksForDevice;
      allSyncedRecords = await Promise.resolve(getTracks(destinationPath));
    } catch (_e) {
      this.log.warn('Failed to load synced records, treating all tracks as new');
    }
    const syncedByTrackId = new Map<string, SyncedTrackRecord>();
    for (const rec of allSyncedRecords) {
      syncedByTrackId.set(rec.trackId, rec);
    }
    // Loaded once here; findOwnedAlternateFormats reads it per track.
    this.sweptDirs = new Map();
    this.writtenThisRun = new Map();
    this.indexOwnedRecords(allSyncedRecords);
    this.runTargets = new Map();
    for (const track of tracks) {
      const { outputPath } = this.resolveOutput(track, destinationPath, options);
      const key = outputPath.toLowerCase();
      this.runTargets.set(key, [...(this.runTargets.get(key) ?? []), track.id]);
    }

    await runWithConcurrency(tracks, concurrency, async (track) => {
      if (this.cancellation.isCancelled()) return;

      try {
        const result = await this.processTrack(
          track,
          destinationPath,
          itemTypes,
          options,
          targetBitrateKbps,
          syncedByTrackId,
        );
        if (result.processed) {
          stats.itemsProcessed++;
        }
        // ORAIN-0766 AC3: bump itemsSkipped whenever processTrack reports
        // the track was up-to-date (existing file matched size/metadata, or
        // synced record already pointed at the destination). Without this
        // line `stats.itemsSkipped` stayed at zero forever, which made the
        // renderer always show "Skipped (up-to-date): 0" — even when the
        // sync was almost entirely an up-to-date pass (ORAIN-0766 scenario:
        // 22.647 up-to-date, 535 copied, 13 failed).
        if (result.skipped) {
          stats.itemsSkipped++;
        }
        if (result.keptExisting) this.keptTracks++;
        statsRetagged += result.retagged ? 1 : 0;
        statsMoved += result.moved ? 1 : 0;
        lyricsAdded += result.lyricsAdded ?? 0;
        // ORAIN-0740 cycle 2 (AC2): only count successful conversions.
        // `converted` is true only when FFmpeg ran AND did not throw.
        statsConverted += result.converted ? 1 : 0;

        if (result.error) {
          errors.push({
            trackName: track.name,
            message: result.error,
            phase: result.errorPhase,
          });
          tracksFailed.push(track.id);

          // ORAIN-0740 AC3: one [track-failed] line per failed track,
          // scoped by syncId. The wrapper scrubs the cause string so a
          // thrown ApiError's body/headers can't leak through to main.log.
          const hasImage = this.coverArtCache.has(track.albumId ?? track.id);
          const failedLine = formatTrackFailed({
            syncId,
            trackId: track.id,
            trackName: track.name,
            phase: result.errorPhase ?? 'download',
            cause: result.error,
            format: track.format,
            bitrate: track.bitrate,
            declaredSize: track.size,
            hasImage,
          });
          // ORAIN-0740 AC3: trackFailed is REQUIRED on SyncLogger; the
          // optional chain was removed in cycle 2 because every caller had
          // to wire it (otherwise production silently dropped [track-failed]
          // lines). The line is already formatted and scrubbed upstream.
          this.log.trackFailed(failedLine);
        }

        // ORAIN-0738 AC2: bump the numerator for EVERY outcome (copied,
        // converted, skipped, failed, retagged). The estimate matches what
        // would actually be on disk for this track — same number used in
        // `totalBytesEstimate` above, so the bar lands on the total at the
        // end of the sync regardless of which paths fired.
        stats.bytesTransferred += estimateOutputBytes(track, {
          convertToMp3,
          bitrate: options.bitrate ?? '192k',
          targetBitrateKbps,
          coverArtMode,
          addCover: shouldAddCover(track),
        });

        // Collect basenames for embed-mode LRC cleanup
        // Add for both processed and skipped tracks (skipped tracks still sync lyrics)
        if (result.processed || result.skipped) {
          const basename = getFilenameFromPath(track.path ?? track.id).replace(/\.[^.]+$/, '');
          syncedBasenames.push(basename);
        }
      } finally {
        completed++;
        phaseManager.updateCopying(
          completed,
          tracks.length,
          track.name,
          totalBytesEstimate,
          stats.bytesTransferred,
        );
      }
    });

    this.cancellation.throwIfCancelled();
    return { statsRetagged, statsMoved, lyricsAdded, syncedBasenames, statsConverted };
  }

  private async runCleanupPhase(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    destinationPath: string,
    options: ReturnType<typeof resolveSyncOptions>,
  ): Promise<void> {
    const playlistIds = itemIds.filter((id) => itemTypes.get(id) === 'playlist');
    if (playlistIds.length > 0 && this.serverRootPath) {
      await this.generateM3u8Files(playlistIds, destinationPath, options);
    }
  }

  private buildFailureResult(
    startTime: number,
    errors: SyncError[],
    stats: ReturnType<typeof createProgressStats>,
  ): SyncResult {
    return {
      success: false,
      tracksCopied: stats.itemsProcessed,
      // ORAIN-0740 cycle 2 (AC2): zero on a pre-copy failure (validation
      // or empty-tracks fast-path), because no track has hit FFmpeg yet.
      tracksConverted: 0,
      tracksSkipped: stats.itemsSkipped,
      tracksRetagged: 0,
      tracksMoved: 0,
      tracksRemoved: 0,
      lyricsAdded: 0,
      tracksFailed: [],
      errors,
      totalSizeBytes: stats.bytesTransferred,
      durationMs: Date.now() - startTime,
    };
  }

  /** The folder, file name and path this sync gives a track. */
  private resolveOutput(
    track: TrackInfo,
    destinationPath: string,
    options: ReturnType<typeof resolveSyncOptions>,
  ) {
    const outputDir = this.getOutputDir(
      track,
      destinationPath,
      options.preserveStructure ?? true,
      options.filesystemType ?? 'unknown',
    );
    // ORAIN-0501: route the file write + the m3u8 entry through one
    // function so MAX_PATH truncation and per-component sanitization
    // cannot drift between them (AC2 / AC6).
    const resolved = resolveTrackDestinationPath({
      track,
      outputDir,
      serverRootPath: this.serverRootPath ?? '',
      options,
      platform: this.platform,
      filesystemType: options.filesystemType ?? 'unknown',
    });
    return { outputDir, ...resolved };
  }

  private async processTrack(
    track: TrackInfo,
    destinationPath: string,
    _itemTypes: Map<string, ItemType>,
    options: ReturnType<typeof resolveSyncOptions>,
    targetBitrateKbps: number,
    syncedByTrackId: Map<string, SyncedTrackRecord>,
  ): Promise<{
    retagged: boolean;
    moved: boolean;
    processed: boolean;
    skipped: boolean;
    lyricsAdded: number;
    /** A file the user owns sits where we would write: left untouched. */
    keptExisting?: boolean;
    /** ORAIN-0740 cycle 2 (AC2): true when the track reached the FFmpeg
     * path (convertToMp3 && needsConversion). Mirrors `willConvert` on
     * entry to processTrack so the outer loop can count conversions
     * without recomputing the conversion predicate. */
    converted: boolean;
    error?: string;
    /** ORAIN-0739 AC7: passed through from copyOrConvertTrack so the
     * outer loop can fill `SyncError.phase`. */
    errorPhase?: SyncError['phase'];
  }> {
    const { outputDir, outputFilename, outputPath, shortened } = this.resolveOutput(
      track,
      destinationPath,
      options,
    );
    await ensureDirectory(outputDir, this.deps.fs);

    const willConvert = options.convertToMp3 === true && needsConversion(track, targetBitrateKbps);
    const coverArtMode = options.coverArtMode ?? 'embed';
    if (shortened) {
      this.shortenedTracks.add(track.id);
      this.log.warn(`File name shortened to fit the path limit: ${track.id} -> ${outputFilename}`);
    }
    const trackMeta = this.buildMetadata(track);
    const currentHash = computeMetadataHash(trackMeta);
    const encodedBitrate = willConvert ? (options.bitrate ?? '192k') : null;
    const itemId = track.parentItemId ?? '';

    const syncedRecord = syncedByTrackId.get(track.id);

    if (syncedRecord) {
      return this.handleSyncedRecord(
        syncedRecord,
        track,
        outputPath,
        itemId,
        currentHash,
        coverArtMode,
        encodedBitrate,
        destinationPath,
        trackMeta,
        options,
      );
    }

    return this.copyOrConvertTrack(
      track,
      outputDir,
      outputPath,
      outputFilename,
      willConvert,
      coverArtMode,
      itemId,
      currentHash,
      encodedBitrate,
      destinationPath,
      trackMeta,
      options,
    );
  }

  private async handleSyncedRecord(
    syncedRecord: SyncedTrackRecord,
    track: TrackInfo,
    outputPath: string,
    itemId: string,
    currentHash: string,
    coverArtMode: CoverArtMode,
    encodedBitrate: string | null,
    destinationPath: string,
    trackMeta: TrackMetadata,
    options: ReturnType<typeof resolveSyncOptions>,
  ): Promise<{
    retagged: boolean;
    moved: boolean;
    processed: boolean;
    skipped: boolean;
    lyricsAdded: number;
    /** A file the user owns sits where we would write: left untouched. */
    keptExisting?: boolean;
    /** ORAIN-0740 cycle 2 (AC2): pass-through from copyOrConvertTrack when
     * the record falls through to a re-download, otherwise always false.
     * The early-return paths never invoke FFmpeg (rename / retag / skip). */
    converted: boolean;
    error?: string;
  }> {
    const metadataChanged = syncedRecord.metadataHash !== currentHash;
    // The audio on the device was encoded for another setting (another bitrate,
    // or converted where it is now copied, or the reverse): it is written again.
    const needsReencode = (syncedRecord.encodedBitrate ?? null) !== encodedBitrate;
    const coverArtChanged = syncedRecord.coverArtMode !== coverArtMode;
    const pathChanged = syncedRecord.destinationPath !== outputPath;
    // Tag version only affects files written as MP3 (converted, or an MP3
    // source copied as-is). Re-tagging is enough: the audio is untouched.
    // ID3 arguments only reach FFmpeg for an .mp3 output (see sync-files id3Args)
    const writesMp3 = path.extname(outputPath).toLowerCase() === '.mp3';
    const id3TagChanged =
      writesMp3 && (syncedRecord.id3TagVersion ?? 'v2.4') !== (options.id3TagVersion ?? 'v2.4');

    const sharesFlatPath = this.sharesFlatName(syncedRecord, destinationPath);
    // Flat copies of a Windows server: same-named tracks were written over one
    // file, and nothing on record says whose audio it holds now (not even the
    // size, after a conversion or an interrupted sync). Never rename it.
    if (pathChanged && sharesFlatPath) {
      return this.copyOrConvertTrack(
        track,
        path.dirname(outputPath),
        outputPath,
        path.basename(outputPath),
        encodedBitrate !== null,
        coverArtMode,
        itemId,
        currentHash,
        encodedBitrate,
        destinationPath,
        trackMeta,
        options,
      );
    }

    // The file changed after we wrote it (the user edited or replaced it): it is
    // theirs now. Never retag, move, re-encode or overwrite it.
    if (await this.recordFileModified(syncedRecord)) {
      if (
        !metadataChanged &&
        !needsReencode &&
        !coverArtChanged &&
        !id3TagChanged &&
        !pathChanged
      ) {
        return {
          retagged: false,
          moved: false,
          processed: false,
          skipped: true,
          lyricsAdded: 0,
          converted: false,
        };
      }
      return this.keptExistingResult();
    }

    if (needsReencode) {
      const result = await this.copyOrConvertTrack(
        track,
        path.dirname(outputPath),
        outputPath,
        path.basename(outputPath),
        encodedBitrate !== null,
        coverArtMode,
        itemId,
        currentHash,
        encodedBitrate,
        destinationPath,
        trackMeta,
        options,
        true,
      );
      if (pathChanged && result.processed && !result.skipped && !result.error) {
        await this.removeReplacedFile(syncedRecord, outputPath);
      }
      return result;
    }

    if (pathChanged) {
      return this.followRename(
        syncedRecord,
        track,
        outputPath,
        itemId,
        currentHash,
        coverArtMode,
        encodedBitrate,
        destinationPath,
        trackMeta,
        options,
      );
    }

    if (!metadataChanged && !coverArtChanged && !id3TagChanged) {
      // Truly unchanged — but if the audio file is actually missing on disk
      // (formatted device, device swap, partial wipe) the DB record is stale
      // and we must re-download. Without this gate the code below would write
      // .lrc / ReplayGain next to a non-existent audio file (ORAIN-0705).
      const fileExists = await this.deps.fs.exists(syncedRecord.destinationPath);
      if (!fileExists) {
        const copyResult = await this.copyOrConvertTrack(
          track,
          this.getOutputDir(
            track,
            destinationPath,
            options.preserveStructure ?? true,
            options.filesystemType ?? 'unknown',
          ),
          outputPath,
          this.resolveCanonicalFilename(track, options),
          encodedBitrate !== null,
          coverArtMode,
          itemId,
          currentHash,
          encodedBitrate,
          destinationPath,
          trackMeta,
          options,
        );
        return { ...copyResult };
      }

      // Truly unchanged — but still process lyrics if lyricsMode is not 'off'
      const lyricsResult = await this.processLyrics(
        track,
        syncedRecord.destinationPath,
        options.lyricsMode ?? 'off',
      );
      await this.processReplayGain(track, outputPath);
      await this.finalizeTrack(destinationPath, track.id, syncedRecord.destinationPath);
      return {
        retagged: false,
        moved: false,
        processed: false,
        skipped: true,
        lyricsAdded: lyricsResult,
        // ORAIN-0740 cycle 2 (AC2): unchanged existing copy on disk;
        // FFmpeg was NOT invoked.
        converted: false,
      };
    }

    if (metadataChanged || coverArtChanged || id3TagChanged) {
      // AC-2: Strip embedded cover when switching from embed to companion mode
      if (
        coverArtChanged &&
        syncedRecord.coverArtMode === 'embed' &&
        coverArtMode === 'companion'
      ) {
        await this.stripCoverFromTrack(syncedRecord.destinationPath, syncedRecord.destinationPath);
      }

      const embedCover =
        coverArtMode === 'embed'
          ? await this.getCoverArtBuffer(track.id, track.albumId, coverArtMode)
          : undefined;
      const tagResult = await this.deps.converter.tagFile(
        syncedRecord.destinationPath,
        syncedRecord.destinationPath,
        trackMeta,
        embedCover,
      );
      if (tagResult.success) {
        this.saveSyncedRecord(
          destinationPath,
          itemId,
          track.id,
          syncedRecord.destinationPath,
          track.size ?? null,
          currentHash,
          coverArtMode,
          encodedBitrate,
          track.path ?? null,
          this.serverRootPath || null,
          options.lyricsMode ?? 'off',
          options.id3TagVersion ?? 'v2.4',
        );
        const outputDir = path.dirname(syncedRecord.destinationPath);
        if (coverArtMode === 'companion') {
          const coverBuffer = await this.getCoverArtBuffer(track.id, track.albumId, coverArtMode);
          if (coverBuffer) await this.writeCompanionCover(outputDir, coverBuffer, track.id);
        }
        const lyricsResult = await this.processLyrics(
          track,
          syncedRecord.destinationPath,
          options.lyricsMode ?? 'off',
        );
        await this.processReplayGain(track, outputPath);
        await this.finalizeTrack(destinationPath, track.id, syncedRecord.destinationPath);
        return {
          retagged: true,
          moved: false,
          processed: false,
          skipped: false,
          lyricsAdded: lyricsResult,
          // ORAIN-0740 cycle 2 (AC2): re-tag writes metadata only,
          // FFmpeg was NOT invoked.
          converted: false,
        };
      }
      this.log.warn(`Re-tag failed for ${track.name}, falling back to re-download`);
    }

    // Fall through to copy/conversion — but mark as processed:false since retag failures
    // don't increment itemsProcessed in the original (they fall through but don't re-download)
    const copyResult = await this.copyOrConvertTrack(
      track,
      this.getOutputDir(
        track,
        destinationPath,
        options.preserveStructure ?? true,
        options.filesystemType ?? 'unknown',
      ),
      outputPath,
      this.resolveCanonicalFilename(track, options),
      encodedBitrate !== null,
      coverArtMode,
      itemId,
      currentHash,
      encodedBitrate,
      destinationPath,
      trackMeta,
      options,
    );
    return {
      ...copyResult,
      // ORAIN-0739 AC7: errorPhase is already on the spread.
    };
  }

  /**
   * A track whose path changed. Its file is moved first, and whatever else
   * changed is then applied where it lands. When it cannot be moved it is
   * written anew, and the old file removed afterwards.
   */
  private async followRename(
    syncedRecord: SyncedTrackRecord,
    track: TrackInfo,
    outputPath: string,
    itemId: string,
    currentHash: string,
    coverArtMode: CoverArtMode,
    encodedBitrate: string | null,
    destinationPath: string,
    trackMeta: TrackMetadata,
    options: ReturnType<typeof resolveSyncOptions>,
  ): ReturnType<SyncCoreImpl['handleSyncedRecord']> {
    const oldPath = syncedRecord.destinationPath;
    // Another track's audio may sit at the new name, or be about to take the
    // old one. Moving or adopting could then put one track's audio under the
    // other's title, so the file is written again. A file on record for a track
    // that left the run is still taken over when nothing else changed.
    const unchanged =
      syncedRecord.metadataHash === currentHash && syncedRecord.coverArtMode === coverArtMode;
    const crossed =
      this.isTargetOfAnother(oldPath, track.id) ||
      this.isHeldByTrackInRun(outputPath, track.id) ||
      (!unchanged && this.isRecordedForAnother(outputPath, track.id));
    const sameFormat =
      path.extname(oldPath).toLowerCase() === path.extname(outputPath).toLowerCase();

    let moved = false;
    if (!crossed && (await this.deps.fs.exists(outputPath))) {
      // Already where it should be, but only a file a sync wrote is taken over.
      if ((await this.classifyAudioPath(outputPath)) !== 'ours') return this.keptExistingResult();
      await this.removeReplacedFile(syncedRecord, outputPath);
      moved = true;
    } else if (!crossed && sameFormat && (await this.deps.fs.exists(oldPath))) {
      moved = await this.moveTrackFile(syncedRecord, outputPath, destinationPath);
    }

    if (!moved) {
      const result = await this.copyOrConvertTrack(
        track,
        path.dirname(outputPath),
        outputPath,
        path.basename(outputPath),
        encodedBitrate !== null,
        coverArtMode,
        itemId,
        currentHash,
        encodedBitrate,
        destinationPath,
        trackMeta,
        options,
        crossed,
      );
      if (result.processed && !result.skipped && !result.error) {
        await this.removeReplacedFile(syncedRecord, outputPath);
      }
      return result;
    }

    // Record the new path with what the file still is, then treat it as a track
    // that never moved: that applies new tags or cover to it.
    const record = { ...syncedRecord, destinationPath: outputPath };
    this.ownedRecordsCache?.set(normalizeOwnedPath(outputPath), record);
    this.saveSyncedRecord(
      destinationPath,
      itemId,
      track.id,
      outputPath,
      syncedRecord.fileSize,
      syncedRecord.metadataHash,
      syncedRecord.coverArtMode,
      syncedRecord.encodedBitrate,
      track.path ?? null,
      this.serverRootPath || null,
      options.lyricsMode ?? 'off',
      syncedRecord.id3TagVersion ?? 'v2.4',
      syncedRecord.writtenSize,
    );
    const result = await this.handleSyncedRecord(
      record,
      track,
      outputPath,
      itemId,
      currentHash,
      coverArtMode,
      encodedBitrate,
      destinationPath,
      trackMeta,
      options,
    );
    return { ...result, moved: true, processed: !result.error, skipped: false };
  }

  /** Renames a track's file, and its .lrc if there is one. */
  private async moveTrackFile(
    rec: SyncedTrackRecord,
    outputPath: string,
    destinationPath: string,
  ): Promise<boolean> {
    try {
      await this.deps.fs.mkdir(path.dirname(outputPath));
      await this.deps.fs.rename(rec.destinationPath, outputPath);
    } catch (renameError) {
      this.log.warn(
        `Rename ${rec.destinationPath} → ${outputPath} failed, falling back to re-download: ${renameError}`,
      );
      return false;
    }
    // Lyrics live next to the audio. Best effort: processLyrics fetches them
    // again if they are missing.
    const stripExt = (p: string): string => p.slice(0, p.length - path.extname(p).length);
    const oldLrc = `${stripExt(rec.destinationPath)}.lrc`;
    const newLrc = `${stripExt(outputPath)}.lrc`;
    if (
      !this.sharesFlatName(rec, destinationPath) &&
      (await this.deps.fs.exists(oldLrc)) &&
      !(await this.deps.fs.exists(newLrc))
    ) {
      try {
        await this.deps.fs.rename(oldLrc, newLrc);
      } catch {
        // ignore
      }
    }
    return true;
  }

  private isRecordedForAnother(p: string, trackId: string): boolean {
    const key = p.toLowerCase();
    return this.runRecords.some(
      (other) => other.trackId !== trackId && other.destinationPath.toLowerCase() === key,
    );
  }

  /** True when another track of this run has its file on record at that path. */
  private isHeldByTrackInRun(p: string, trackId: string): boolean {
    const key = p.toLowerCase();
    const inRun = new Set([...this.runTargets.values()].flat());
    return this.runRecords.some(
      (other) =>
        other.trackId !== trackId &&
        inRun.has(other.trackId) &&
        other.destinationPath.toLowerCase() === key,
    );
  }

  private isTargetOfAnother(p: string, trackId: string): boolean {
    return this.runTargets.get(p.toLowerCase())?.some((id) => id !== trackId) ?? false;
  }

  private async copyOrConvertTrack(
    track: TrackInfo,
    outputDir: string,
    outputPath: string,
    outputFilename: string,
    willConvert: boolean,
    coverArtMode: CoverArtMode,
    itemId: string,
    currentHash: string,
    encodedBitrate: string | null,
    destinationPath: string,
    trackMeta: TrackMetadata,
    options: ReturnType<typeof resolveSyncOptions>,
    /** Write the file again even if the one at the path is already ours. */
    replaceOwn = false,
  ): Promise<CopyOrConvertResult> {
    // One track at a time per output path, from the first look at the path to
    // the end of the track. Two tracks that land on one name (an FLAC and an
    // MP3 of one folder converted to MP3) would otherwise both see it absent
    // and both write. A path another track already wrote in this run is left
    // alone, in either order.
    const key = outputPath.toLowerCase();
    const previous = this.trackChains.get(key) ?? Promise.resolve();
    const run = previous.then(async () => {
      const owner = this.writtenThisRun.get(key);
      if (owner !== undefined && owner !== track.id) {
        // Two tracks on one file: the first one wrote it for both, so this
        // record must not ask for it again on the next sync.
        if (replaceOwn) {
          this.saveSyncedRecord(
            destinationPath,
            itemId,
            track.id,
            outputPath,
            track.size ?? null,
            currentHash,
            coverArtMode,
            encodedBitrate,
            track.path ?? null,
            this.serverRootPath || null,
            options.lyricsMode ?? 'off',
            options.id3TagVersion ?? 'v2.4',
          );
          await this.finalizeTrack(destinationPath, track.id, outputPath);
        }
        return {
          retagged: false,
          moved: false,
          processed: true,
          skipped: true,
          lyricsAdded: 0,
          converted: false,
        };
      }
      const result = await this.copyOrConvertTrackNow(
        track,
        outputDir,
        outputPath,
        outputFilename,
        willConvert,
        coverArtMode,
        itemId,
        currentHash,
        encodedBitrate,
        destinationPath,
        trackMeta,
        options,
        replaceOwn,
      );
      if (result.processed && !result.skipped && !result.error) {
        this.writtenThisRun.set(key, track.id);
      }
      return result;
    });
    const tail = run.then(
      () => {},
      () => {},
    );
    this.trackChains.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.trackChains.get(key) === tail) this.trackChains.delete(key);
    }
  }

  private async copyOrConvertTrackNow(
    track: TrackInfo,
    outputDir: string,
    outputPath: string,
    outputFilename: string,
    willConvert: boolean,
    coverArtMode: CoverArtMode,
    itemId: string,
    currentHash: string,
    encodedBitrate: string | null,
    destinationPath: string,
    trackMeta: TrackMetadata,
    options: ReturnType<typeof resolveSyncOptions>,
    replaceOwn: boolean,
  ): Promise<CopyOrConvertResult> {
    try {
      // A file at the output path that no sync wrote (or that changed since) is
      // the user's: keep it, record nothing, write nothing.
      const existingState = await this.classifyAudioPath(outputPath);
      if (existingState === 'foreign') return this.keptExistingResult();
      if (existingState === 'ours' && !replaceOwn) {
        if (willConvert) {
          // Cross-format: can't compare sizes meaningfully
          const existingSize = (await this.deps.fs.stat(outputPath)).size;
          this.saveSyncedRecord(
            destinationPath,
            itemId,
            track.id,
            outputPath,
            existingSize,
            currentHash,
            coverArtMode,
            encodedBitrate,
            track.path ?? null,
            this.serverRootPath || null,
            options.lyricsMode ?? 'off',
            options.id3TagVersion ?? 'v2.4',
          );
          // Skipped existing cross-format file: FFmpeg was NOT invoked.
          await this.finalizeTrack(destinationPath, track.id, outputPath);
          return {
            retagged: false,
            moved: false,
            processed: true,
            skipped: true,
            lyricsAdded: 0,
            converted: false,
          };
        }
        if (track.size && (await this.deps.fs.stat(outputPath)).size === track.size) {
          this.saveSyncedRecord(
            destinationPath,
            itemId,
            track.id,
            outputPath,
            track.size,
            currentHash,
            coverArtMode,
            encodedBitrate,
            track.path ?? null,
            this.serverRootPath || null,
            options.lyricsMode ?? 'off',
            options.id3TagVersion ?? 'v2.4',
          );
          await this.finalizeTrack(destinationPath, track.id, outputPath);
          return {
            retagged: false,
            moved: false,
            processed: true,
            skipped: true,
            lyricsAdded: 0,
            converted: false,
          };
        }
      }

      // Only a previous format that a sync recorded for this track is replaced,
      // and only once the new file is written; anything else at that path
      // belongs to the user.
      const ownedAlternates = await this.findOwnedAlternateFormats(
        destinationPath,
        outputDir,
        outputFilename,
        track.id,
      );

      if (willConvert) {
        await this.convertAndCopy(
          track,
          outputPath,
          options.bitrate ?? '192k',
          options.embedMetadata !== false,
          coverArtMode,
        );
        if (coverArtMode === 'companion') {
          const coverBuffer = await this.getCoverArtBuffer(track.id, track.albumId, coverArtMode);
          if (coverBuffer) await this.writeCompanionCover(outputDir, coverBuffer, track.id);
        }
      } else {
        await this.copyTrackFile(track, outputDir, outputPath, coverArtMode, trackMeta, options);
        // ORAIN-0738: bytesTransferred is now bumped once per track in
        // runCopyPhase (using estimateOutputBytes), uniformly for every
        // outcome — including conversion and skipped/failed tracks.
      }

      await this.deleteOwnedFiles(ownedAlternates);

      // Store the size on disk right away: it replaces the old one, so an
      // interruption before finalizeTrack does not leave a stale size behind.
      const sizeOnDisk = await this.deps.fs
        .stat(outputPath)
        .then((s) => s.size)
        .catch(() => null);
      this.saveSyncedRecord(
        destinationPath,
        itemId,
        track.id,
        outputPath,
        track.size ?? null,
        currentHash,
        coverArtMode,
        encodedBitrate,
        track.path ?? null,
        this.serverRootPath || null,
        options.lyricsMode ?? 'off',
        options.id3TagVersion ?? 'v2.4',
        sizeOnDisk,
      );

      // Handle lyrics (after file is written/copied)
      const lyricsResult = await this.processLyrics(track, outputPath, options.lyricsMode ?? 'off');
      await this.processReplayGain(track, outputPath);
      await this.finalizeTrack(destinationPath, track.id, outputPath);

      return {
        retagged: false,
        moved: false,
        processed: true,
        skipped: false,
        lyricsAdded: lyricsResult,
        // Mirror the entry-time `willConvert`: if we hit the FFmpeg branch
        // above, count it; if not, this is a pure copy and stays at zero.
        converted: willConvert,
      };
    } catch (error) {
      // ORAIN-0739 AC7: read the typed phase off `SyncPhaseError` so the
      // outer loop can fill `SyncError.phase`. For everything else
      // (FFmpeg stderr, tagger rejection, write error) we fall back to a
      // sensible phase inferred from which step threw.
      let errorPhase: SyncError['phase'];
      if (error instanceof SyncPhaseError) {
        errorPhase = error.phase;
      } else if (willConvert) {
        // Either FFmpeg rejected the body, FFmpeg itself crashed, or
        // something blew up while reading the temp file for metadata.
        // All three originate inside the conversion step.
        errorPhase = 'conversion';
      } else if (options.embedMetadata !== false) {
        // The copy+tag path runs `readFileMetadata` + `tagFile` after the
        // download; both throw plain `Error`s, neither carries a phase.
        errorPhase = 'tagging';
      } else {
        errorPhase = 'write';
      }
      // ORAIN-0752 AC3: the user-facing SyncError.message must NOT repeat
      // the track name — the modal already shows it as the list-item
      // header. The track name still reaches the [track-failed] log line
      // via `formatTrackFailed(..., trackName: track.name)`, so support
      // searches by track name are unaffected.
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return {
        retagged: false,
        moved: false,
        processed: false,
        skipped: false,
        lyricsAdded: 0,
        // ORAIN-0740 cycle 2 (AC2): if FFmpeg failed, do NOT count the
        // track as a successful conversion — `converted` reflects only
        // tracks that completed the conversion pipeline.
        converted: false,
        error: errorMsg,
        errorPhase,
      };
    }
  }

  /**
   * ORAIN-0739 — single post-download validation point shared by
   * `copyTrackFile` (no conversion) and `convertAndCopy` (FFmpeg path).
   * The unit of work is: download a track to a temp file under
   * `os.tmpdir()`, retry on transient transport failures, watch for stalls
   * mid-stream, then verify the buffered body fingerprint and length
   * before any consumer (FFmpeg, tagger, raw copy) ever touches it.
   *
   * Returns `{ tmpPath, receivedBytes, contentLength, contentEncoding,
   * contentType, declaredSize }` on success. Throws `SyncPhaseError`
   * (carrying `phase: 'download' | 'validation'`) on failure. The caller
   * is responsible for `unlink(tmpPath)` in a `finally`.
   *
   * AC1: empty / textual / unknown-signature bodies are rejected at the
   * body-validation step (FFmpeg never sees them).
   * AC2/AC6: size check runs on the raw buffered body, honouring
   * Content-Length, encoding and the declared-size stability rule.
   * AC4: 1 s + 3 s between attempts (max 2 retries); cancellation does
   * not retry.
   * AC5: a stream that goes silent for 30 s is aborted and counted as a
   * download failure (so the retry loop catches it).
   */
  private async _downloadWithValidation(
    track: TrackInfo,
    tmpPath: string,
  ): Promise<DownloadValidationResult> {
    const declaredSize =
      typeof track.size === 'number' && Number.isFinite(track.size) && track.size > 0
        ? track.size
        : undefined;

    const maxAttempts = DOWNLOAD_RETRY_DELAYS_MS.length + 1; // 3 attempts total
    let previousReceivedBytes: number | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Cancellation is global — do not retry once the user has asked to
      // stop. Throwing SyncCancelledError preserves the existing cancel
      // contract; the outer catch handles it before the structured-error
      // pipeline.
      this.cancellation.throwIfCancelled();

      let phaseError: SyncPhaseError | null = null;
      let attemptReceivedBytes: number | undefined;
      // MEDIUM-3: declared outside the try so the catch block can capture
      // partial bytes when the stream errors mid-flight.
      let receivedBytesLocal = 0;

      try {
        // HIGH-S1 / AC6 pre-pipe guard (declaredSize): if Jellyfin's
        // `track.size` already exceeds the 2 GiB cap, refuse the request
        // before issuing it. Saves the IO of a download we will never
        // accept.
        if (declaredSize !== undefined && BigInt(declaredSize) > MAX_DOWNLOAD_BYTES) {
          throw new SyncPhaseError('download', 'File too large (>2 GiB)');
        }

        const stream = await this.deps.api.downloadItemStream(track.id);
        const streamMeta = stream as NodeJS.ReadableStream & {
          contentType?: string;
          contentLength?: number;
          contentEncoding?: string;
        };
        const contentType = streamMeta.contentType;
        const contentLength = streamMeta.contentLength;
        const contentEncoding = streamMeta.contentEncoding;

        // HIGH-S1 / AC6 pre-pipe guard (Content-Length): same shape, but
        // triggered by the proxy's own Content-Length header. Runs after
        // `downloadItemStream` returns the stream object so we have access
        // to the parsed header, but BEFORE `createWriteStream` /
        // `stream.pipe(writeStream)` so we never write past the cap.
        if (
          typeof contentLength === 'number' &&
          Number.isFinite(contentLength) &&
          BigInt(contentLength) > MAX_DOWNLOAD_BYTES
        ) {
          throw new SyncPhaseError('download', 'File too large (>2 GiB)');
        }

        // AC4/AC5: open with 'wx' (refuse stale temp from prior crash)
        // and pipe, watching for stalls. The timer resets on every
        // 'data' event; if it fires we abort the stream and let the
        // outer catch classify the failure as a download error so the
        // retry loop runs.
        //
        // `deps.fs.createWriteStream` returns `NodeJS.WritableStream`
        // in the DI interface, but the real implementation returns
        // `fs.WriteStream`, which exposes `destroy(err?)`. Intersect
        // the type so the stall-abort path can call `destroy` without
        // casting through `unknown`.
        const writeStreamRaw = await this.deps.fs.createWriteStream(tmpPath, { flags: 'wx' });
        const writeStream = writeStreamRaw as NodeJS.WritableStream & {
          destroy: (e?: Error) => void;
        };

        let stallTimer: NodeJS.Timeout | null = null;
        let stallFired = false;
        let done = false;

        const armStallTimer = () => {
          if (done) return;
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            stallFired = true;
            // Build a dedicated `DownloadStalledError` so the catch
            // block can recognise stalls via `instanceof`.
            const err = new DownloadStalledError(DOWNLOAD_STALL_TIMEOUT_MS);
            (stream as unknown as { destroy: (e?: Error) => void }).destroy(err);
            (writeStream as unknown as { destroy: (e?: Error) => void }).destroy(err);
          }, DOWNLOAD_STALL_TIMEOUT_MS);
        };

        try {
          await new Promise<void>((resolve, reject) => {
            // CR-2: `cleanup` is re-entry safe. Pipe destroy can
            // re-emit `error` after the first reject, and `finish` may
            // arrive after `error` once the writeStream flushes its
            // remaining buffer. Without the `done` guard a second
            // `cleanup()` would `resolve()` a promise that already
            // rejected, hiding the failure from the awaiting catch.
            const cleanup = (err?: Error) => {
              if (done) return;
              done = true;
              // CR-3: kill the stall timer immediately so a late
              // 'data' (which can fire from buffered bytes even after
              // destroy) cannot re-arm it. The 30 s timeout would
              // otherwise keep the event loop alive after we settle.
              if (stallTimer) {
                clearTimeout(stallTimer);
                stallTimer = null;
              }
              if (err) reject(err);
              else resolve();
            };
            stream.on('data', (chunk: Buffer | string) => {
              // CR-3: gate byte counting + stall re-arm on `done` so
              // buffered bytes emitted after destroy do not extend the
              // session. `done` is also set inside `cleanup`, so a
              // 'close' re-emit cannot re-arm the timer either.
              if (done) return;
              receivedBytesLocal += Buffer.isBuffer(chunk)
                ? chunk.length
                : Buffer.byteLength(chunk);
              // HIGH-S1 / AC6 in-pipe guard: servers without Content-Length
              // (or lying about it) bypassed the pre-pipe checks. Cap the
              // stream at 2 GiB so a hostile / misconfigured proxy cannot
              // fill `os.tmpdir()`. AC4: `cleanup` runs `unlink(tmpPath)`
              // through the retry-loop teardown.
              if (BigInt(receivedBytesLocal) > MAX_DOWNLOAD_BYTES) {
                const err = new SyncPhaseError('download', 'File too large (>2 GiB)');
                // Destroy both ends; the write side may flush whatever is
                // already in its internal buffer before it sees the error.
                (stream as unknown as { destroy: (e?: Error) => void }).destroy(err);
                (writeStream as unknown as { destroy: (e?: Error) => void }).destroy(err);
                cleanup(err);
                return;
              }
              armStallTimer();
            });
            stream.on('error', (err: Error) => cleanup(err));
            writeStream.on('error', (err: Error) => cleanup(err));
            writeStream.on('finish', () => cleanup());
            // CR-3: listen for 'close' as well — it always fires (even
            // after `destroy()`) and is the only event guaranteed to
            // settle the promise if `error` is suppressed by Node
            // (a stream already in error state does not re-emit
            // `'error'`). The `done` guard makes both 'close' and
            // 'finish' safe to call in any order.
            // A source that ended normally is done when the write stream
            // finishes. Resolving on its close would read the temp file before
            // the last bytes are flushed (seen as "0 B" on Windows).
            stream.on('close', () => {
              if (!(stream as unknown as { readableEnded?: boolean }).readableEnded) cleanup();
            });
            writeStream.on('close', () => cleanup());
            armStallTimer();
            stream.pipe(writeStream);
          });
        } finally {
          if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = null;
          }
        }

        attemptReceivedBytes = receivedBytesLocal;

        if (stallFired) {
          // Stream was torn down by the stall timer. Surface as a
          // download-phase error so the retry loop catches it.
          phaseError = new SyncPhaseError(
            'download',
            `No data from server for ${DOWNLOAD_STALL_TIMEOUT_MS / 1000} s`,
          );
        } else {
          // AC2: size check on the raw buffered body. AC2(c) compares
          // against the previous attempt's byte count — every failed
          // attempt feeds its size into the next call so the stability
          // rule can accept a stable different size.
          const sizeResult = validateDownloadSize({
            contentLength,
            contentEncoding,
            declaredSize,
            receivedBytes: receivedBytesLocal,
            previousReceivedBytes,
          });
          if (!sizeResult.ok) {
            const _reason: string = (sizeResult as { ok: false; reason: string }).reason;
            phaseError = new SyncPhaseError('download', _reason);
          } else {
            if (sizeResult.warning) {
              this.log.warn(`[download-validation] ${track.name}: ${sizeResult.warning}`);
            }
            // AC3: body fingerprint. Use a fixed 8KB header buffer to
            // validate magic bytes without loading the entire file into
            // memory. AC6 enforces a 2 GiB cap, but files approaching
            // that size could cause OOM if fully buffered. The fix is
            // streaming: open the temp file via `createReadStream`,
            // accumulate chunks until we hold HEADER_READ_BYTES (or the
            // stream ends), then stop reading and validate. The
            // `subarray` pattern from earlier cycles returned a *view*
            // into a full-file buffer that was already loaded into
            // heap — it did not free memory, only narrowed the window
            // the validator saw. With streaming, the FS read itself
            // stops at 8 KB for files large enough to make the
            // difference meaningful.
            const HEADER_READ_BYTES = 8 * 1024; // 8 KB
            const header = await readHeaderBytes(this.deps.fs, tmpPath, HEADER_READ_BYTES);
            const bodyResult = validateAudioBody(header);
            if (!bodyResult.ok) {
              const _reason: string = (bodyResult as { ok: false; reason: string }).reason;
              phaseError = new SyncPhaseError('validation', _reason);
            } else {
              // SUCCESS
              return {
                tmpPath,
                receivedBytes: receivedBytesLocal,
                contentLength,
                contentEncoding,
                contentType,
                declaredSize,
              };
            }
          }
        }
      } catch (error) {
        // MEDIUM-3: capture partial bytes from a failed download so
        // AC2(c)'s stability check sees the same byte count on retry
        // even when the failure was a network error, not a size/body
        // mismatch.
        attemptReceivedBytes = receivedBytesLocal;
        // Cancellation bubbles up untouched — the user has asked us to
        // stop and we do not retry that. `instanceof SyncCancelledError`
        // is exact; the previous `error.name === 'SyncCancelledError'`
        // string match was fragile if the class name ever changed or
        // another error happened to share it.
        if (error instanceof SyncCancelledError || this.cancellation.isCancelled()) {
          await this.deps.fs.unlink(tmpPath).catch(() => {});
          throw error;
        }
        if (error instanceof SyncPhaseError) {
          phaseError = error;
        } else {
          // Any other error from the pipe layer (RST, terminated,
          // network reset, ApiError from the HTTP layer). Surface as a
          // download-phase error so the UI sees one consistent shape.
          // Stalls get their own `DownloadStalledError` class, so
          // `instanceof` provides exact classification.
          if (error instanceof DownloadStalledError) {
            phaseError = new SyncPhaseError(
              'download',
              `No data from server for ${DOWNLOAD_STALL_TIMEOUT_MS / 1000} s`,
            );
          } else {
            const rawMessage = error instanceof Error ? error.message : String(error);
            // MEDIUM-1 + M-S2: scrub filesystem paths and credentials from
            // the user-visible error message. The full `rawMessage` may
            // contain local paths surfaced by the HTTP/IO layer; AC8
            // forbids exposing them. Match POSIX (`/…`), Windows
            // (`C:\…`, `C:/…`), and UNC (`\\server\share`) styles.
            //
            // The scrub anchors at the path-start (`/` or `\`, optionally
            // preceded by a Windows drive letter) and consumes subsequent
            // segments that may themselves contain whitespace
            // (e.g. `C:\Program Files\…`, `C:\Users\John Doe\…`); only
            // `\` and `/` segment boundaries are required. The same regex
            // is reused in `sync-files.ts:ffmpegErrorMessage` so both
            // error sources converge on `<path>` substitution.
            const sanitizedMessage = rawMessage
              .replace(/(?:[a-zA-Z]:)?[\\/](?:[^\\/:"']*[\\/])*[^\\/:"']*/g, '<path>')
              .slice(0, 200);
            // ORAIN-0767 AC1: a single "Download failed:" prefix regardless
            // of source. The ApiError thrown at sync-api.ts:670 already
            // starts with that prefix; `syncErrorMessage` strips it before
            // we prepend it back. For ApiError with statusCode === 404,
            // append an actionable Jellyfin-rescan hint: the file was
            // renamed/removed server-side without Jellyfin having
            // rescanned, and JellyTunes cannot fix it — only explain it.
            const deduped = syncErrorMessage(sanitizedMessage);
            const hint =
              error instanceof ApiError && error.statusCode === 404
                ? ' The file is no longer on the Jellyfin server — rescan your Jellyfin library to refresh its file index.'
                : '';
            phaseError = new SyncPhaseError('download', `Download failed: ${deduped}${hint}`);
          }
        }
      }

      // If we got here, phaseError is set. Capture the attempt's measured
      // size BEFORE unlinking so AC2(c) can compare it on the next
      // attempt (same body, same fingerprint, just different byte count).
      if (typeof attemptReceivedBytes === 'number') {
        previousReceivedBytes = attemptReceivedBytes;
      }
      // HIGH-3: wrap unlink in try/finally so the temp file is removed
      // even if the retry path or the final throw aborts unexpectedly.
      // The catch inside `delay`/`unlink` swallows IO errors that have
      // nothing to do with the download outcome.
      try {
        await this.deps.fs.unlink(tmpPath);
      } catch {
        // Best-effort cleanup; a missing temp file should not mask the
        // real failure surfaced via phaseError.
      }
      if (attempt < maxAttempts) {
        await this.delay(DOWNLOAD_RETRY_DELAYS_MS[attempt - 1]!);
        continue;
      }
      // Exhausted retries — throw the last phase error. The fallback
      // covers the (currently impossible) case where phaseError was
      // never assigned, so we never throw `null`.
      throw phaseError ?? new SyncPhaseError('download', 'Download failed');
    }
    // Unreachable: the loop either returns or throws above. TS needs a
    // fall-through; if the for-loop body ever returns without throwing
    // (impossible today) we surface a generic failure.
    throw new SyncPhaseError('download', 'Download failed after multiple attempts');
  }

  /**
   * Promise-friendly sleep. Used by the download retry loop (AC4). Pulled
   * out so tests can monkey-patch it if they ever need to skip the wait.
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Remove temporary files that an earlier run left in `dir` (a drive pulled
   * mid-write cannot clean up after itself). Once per folder per run, and only
   * names matching the exact temporary-name pattern.
   */
  private sweepPartFiles(dir: string): Promise<void> {
    let swept = this.sweptDirs.get(dir);
    if (!swept) {
      swept = this.doSweepPartFiles(dir);
      this.sweptDirs.set(dir, swept);
    }
    return swept;
  }

  private async doSweepPartFiles(dir: string): Promise<void> {
    let names: string[];
    try {
      names = await this.deps.fs.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!isPartFileName(name)) continue;
      // Never a name this run is writing (compared without case: some drives
      // fold it).
      if (this.activePartPaths.has(path.join(dir, name).toLowerCase())) continue;
      await this.deps.fs.unlink(path.join(dir, name)).catch(() => {});
    }
  }

  /**
   * Write a file on the destination without ever leaving a partial file under
   * its real name: `write` fills a hidden temporary name in the same folder,
   * the result is checked (it exists, is not empty, and matches `expectedSize`
   * when known), and only then is it renamed over `finalPath`. On any failure
   * the temporary file is removed and `finalPath` is left exactly as it was.
   * The rename stays on one device, so it is atomic and never a second copy.
   */
  private async writeViaTempName(
    finalPath: string,
    write: (tempPath: string) => Promise<void>,
    expectedSize?: number,
  ): Promise<void> {
    // Two tracks that end up at the same final name (an FLAC and an MP3 of one
    // folder converted to MP3) must not rename onto each other at the same
    // time: Windows refuses a rename over a file that was just created. One at
    // a time per final path; the last one to finish keeps the name, as before.
    const key = finalPath.toLowerCase();
    const previous = this.writeChains.get(key) ?? Promise.resolve();
    const run = previous.then(() => this.writeViaTempNameNow(finalPath, write, expectedSize));
    const tail = run.then(
      () => {},
      () => {},
    );
    this.writeChains.set(key, tail);
    try {
      await run;
    } finally {
      if (this.writeChains.get(key) === tail) this.writeChains.delete(key);
    }
  }

  private async writeViaTempNameNow(
    finalPath: string,
    write: (tempPath: string) => Promise<void>,
    expectedSize?: number,
  ): Promise<void> {
    await this.sweepPartFiles(path.dirname(finalPath));
    const tempPath = partTempPath(finalPath);
    this.activePartPaths.add(tempPath.toLowerCase());
    try {
      await write(tempPath);
      const written = await this.deps.fs.stat(tempPath);
      if (!written.isFile || written.size === 0) {
        throw new Error('The converter reported success but wrote no data');
      }
      if (expectedSize !== undefined && written.size !== expectedSize) {
        throw new Error(`Written size ${written.size} does not match the expected ${expectedSize}`);
      }
      this.cancellation.throwIfCancelled();
      await this.deps.fs.rename(tempPath, finalPath);
    } catch (error) {
      await this.deps.fs.unlink(tempPath).catch(() => {});
      throw error;
    } finally {
      this.activePartPaths.delete(tempPath.toLowerCase());
    }
  }

  private async copyTrackFile(
    track: TrackInfo,
    outputDir: string,
    outputPath: string,
    coverArtMode: CoverArtMode,
    trackMeta: TrackMetadata,
    options: ReturnType<typeof resolveSyncOptions>,
  ): Promise<number> {
    // ORAIN-0737 AC2: stream the download through a temp file under
    // os.tmpdir() with extension iff track.format names a known audio
    // format. Mirrors convertAndCopy and reuses buildCopyTrackTempPath so
    // the rules don't drift. The download is buffered in os.tmpdir(); the
    // finished file is then written under a hidden `.jtp-*` name on the
    // device, checked, and renamed (writeViaTempName). A failed write removes
    // it, so no partial file ever carries the real name.
    const tmpPath = buildCopyTrackTempPath(track.format, Date.now());
    try {
      // ORAIN-0739: download + retry + stall + size + body validation in
      // one shot. Returns the buffered temp file (already validated) and
      // the three byte-count fields for the diagnostic log (AC8).
      await this._downloadWithValidation(track, tmpPath);

      // Check for cancellation after the download completes, mirroring the
      // convert path so cancel mid-pipe and cancel-after-pipe are handled
      // the same way.
      this.cancellation.throwIfCancelled();

      const embedMetadata = options.embedMetadata !== false;

      if (embedMetadata) {
        const embedCover =
          coverArtMode === 'embed'
            ? await this.getCoverArtBuffer(track.id, track.albumId, coverArtMode)
            : undefined;
        const originalMeta = await this.deps.converter.readFileMetadata(tmpPath);
        const mergedMeta = mergeMetadata(originalMeta, trackMeta);
        await this.writeViaTempName(outputPath, async (tempOut) => {
          const result = await this.deps.converter.tagFile(
            tmpPath,
            tempOut,
            mergedMeta,
            embedCover,
          );
          if (!result.success) throw new Error(result.error ?? 'Tagging failed');
        });

        if (coverArtMode === 'companion') {
          const coverBuffer = await this.getCoverArtBuffer(track.id, track.albumId, coverArtMode);
          if (coverBuffer) await this.writeCompanionCover(outputDir, coverBuffer, track.id);
        }
      } else {
        // No-metadata branch: copy the buffered temp directly onto the
        // destination. Use the existing fs.read+write path so the FileSystem
        // mock (which doesn't expose a true read stream) works unchanged.
        const data = await this.deps.fs.readFile(tmpPath);
        await this.writeViaTempName(
          outputPath,
          (tempOut) => this.deps.fs.writeFile(tempOut, data),
          data.length,
        );
      }
      return track.size ?? 0;
    } finally {
      // AC4: unlink on every exit — success, FFmpeg failure, stream error,
      // cancellation. The `.catch(() => {})` pattern matches convertAndCopy
      // so a missing temp at cleanup time does not propagate.
      await this.deps.fs.unlink(tmpPath).catch(() => {});
    }
  }

  /**
   * Validate destination path
   */
  async validateDestination(path: string): Promise<DestinationValidation> {
    return validateDestination(path, this.deps.fs);
  }

  /**
   * Estimate total size for items
   * If syncedIds is provided, accumulates syncedMusicBytes and newMusicBytes separately
   */
  async estimateSize(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    options?: {
      convertToMp3?: boolean;
      bitrate?: string;
      coverArtMode?: CoverArtMode;
      syncedIds?: Set<string>;
    },
  ): Promise<SizeEstimate> {
    const { tracks: rawTracks, errors: _errors } = await this.deps.api.getTracksForItems(
      itemIds,
      itemTypes,
    );
    const tracks = deduplicateTracks(rawTracks);

    // ORAIN-0738: route through estimateOutputBytes so the storage-bar total
    // matches the progress-bar total exactly. Cover bytes are counted when
    // the caller passes the same coverArtMode the sync will use, since the
    // preview's job is to show what the sync will write. In `companion` mode
    // each album's cover is counted once via `companionCoverAlbumIds`, like
    // runCopyPhase does.
    const convertToMp3 = options?.convertToMp3 === true;
    const targetBitrateKbps = parseBitrateKbps(options?.bitrate ?? '192k');
    const coverArtMode: CoverArtMode = options?.coverArtMode ?? 'off';

    const formatBreakdown = new Map<string, number>();
    const typeBreakdown = new Map<ItemType, number>();

    let totalBytes = 0;
    let syncedMusicBytes = 0;
    let newMusicBytes = 0;

    // Companion-mode deduplication: a single cover is written once per
    // album, no matter how many tracks share it. `runCopyPhase` keeps the
    // same invariant.
    const companionCoverAlbumIds = new Set<string>();
    if (coverArtMode === 'companion') {
      for (const t of tracks) {
        if (t.albumId) companionCoverAlbumIds.add(t.albumId);
      }
    }

    for (const track of tracks) {
      const addCover =
        coverArtMode === 'embed' ||
        (coverArtMode === 'companion' &&
          track.albumId !== undefined &&
          companionCoverAlbumIds.has(track.albumId));
      // Consume the per-album cover slot on the first companion track seen,
      // so only one track of an album carries the constant.
      if (coverArtMode === 'companion' && track.albumId !== undefined) {
        companionCoverAlbumIds.delete(track.albumId);
      }
      const effectiveSize = estimateOutputBytes(track, {
        convertToMp3,
        bitrate: '192k',
        targetBitrateKbps,
        coverArtMode,
        addCover,
      });

      totalBytes += effectiveSize;

      // Separate synced vs new if syncedIds provided
      if (options?.syncedIds?.has(track.id)) {
        syncedMusicBytes += effectiveSize;
      } else {
        newMusicBytes += effectiveSize;
      }

      // Format breakdown (report effective size per format)
      const fmt = (track.format ?? '').toLowerCase();
      formatBreakdown.set(fmt, (formatBreakdown.get(fmt) ?? 0) + effectiveSize);

      // Type breakdown
      const itemType = itemTypes.get(track.id);
      if (itemType) {
        typeBreakdown.set(itemType, (typeBreakdown.get(itemType) ?? 0) + effectiveSize);
      }
    }

    return {
      totalBytes,
      trackCount: tracks.length,
      formatBreakdown,
      typeBreakdown,
      syncedMusicBytes,
      newMusicBytes,
    };
  }

  /**
   * Remove synced items from destination.
   *
   * For playlist items:
   *   1. Delete the corresponding .m3u8 file.
   *   2. Only delete audio files that are NOT referenced by any remaining .m3u8
   *      on the device (to avoid breaking other playlists).
   * For artist/album items: same track-reference safety check applies.
   */
  async removeItems(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    destinationPath: string,
  ): Promise<{ removed: number; errors: string[]; removedTrackIds: string[] }> {
    if (itemIds.length === 0) return { removed: 0, errors: [], removedTrackIds: [] };

    const { tracks: rawTracks, errors: fetchErrors } = await this.deps.api.getTracksForItems(
      itemIds,
      itemTypes,
    );
    const tracks = deduplicateTracks(rawTracks);

    // Auto-detect serverRootPath if not set
    if (!this.serverRootPath && tracks.length > 0) {
      const detected = detectServerRootPath(tracks);
      if (detected) this.serverRootPath = detected;
    }

    // Items the server could not list are reported, so the caller keeps their
    // records and they can be removed later.
    const errors: string[] = fetchErrors.map((e) => `Could not list the tracks of an item: ${e}`);
    let removed = 0;
    // Tracks whose file is gone (removed now, or already missing): their
    // records can be dropped. Kept or failed files keep their record.
    const removedTrackIds: string[] = [];
    const dirsToClean = new Set<string>();

    // Step 1: Delete M3U8 files for playlist items being removed
    const playlistIds = itemIds.filter((id) => itemTypes.get(id) === 'playlist');
    for (const playlistId of playlistIds) {
      try {
        const info = await this.deps.api.getItem(playlistId);
        if (info?.name) {
          const safeName = info.name.replace(/[<>:"/\\|?*]/g, '_');
          const m3u8Path = `${destinationPath}/${safeName}.m3u8`;
          if (
            (await this.deps.fs.exists(m3u8Path)) &&
            (await this.isOurPlaylist(destinationPath, m3u8Path, playlistId))
          ) {
            await this.deps.fs.unlink(m3u8Path);
          }
        }
      } catch {
        /* non-fatal */
      }
    }

    if (tracks.length === 0) return { removed: 0, errors, removedTrackIds: [] };

    // Only files that a sync recorded for this exact track are removed. If the
    // records or a playlist on the device cannot be read, nothing is removed.
    let owned: Map<string, SyncedTrackRecord>;
    let protectedPaths: Set<string>;
    try {
      owned = await this.loadOwnedRecords(destinationPath);
      // Step 2: Collect all track paths still referenced by remaining M3U8 files.
      // This is done AFTER deleting the playlist M3U8s above, so tracks exclusive
      // to the removed playlists won't be protected.
      protectedPaths = await this.getM3u8ReferencedPaths(destinationPath);
    } catch (error) {
      return {
        removed: 0,
        removedTrackIds: [],
        errors: [
          `Nothing was removed because the sync records or a playlist on the device could not be read: ${
            error instanceof Error ? error.message : 'Unknown error'
          }`,
        ],
      };
    }
    const ownedByTrackId = new Map<string, SyncedTrackRecord>();
    for (const rec of owned.values()) ownedByTrackId.set(rec.trackId, rec);
    const coverSizes = this.coverSizesByFolder(owned.values());

    // Step 3: Delete audio files not referenced by any remaining M3U8
    for (const track of tracks) {
      try {
        if (!track.path) continue;
        const rec = ownedByTrackId.get(track.id);
        if (!rec) continue; // never synced to this device: not ours
        const outputPath = normalizeOwnedPath(rec.destinationPath);
        const outputDir = path.posix.dirname(outputPath);
        if (!(await this.deps.fs.exists(outputPath))) {
          removedTrackIds.push(track.id); // already gone: the record is stale
          continue;
        }

        if (this.isPlaylistProtected(outputPath, destinationPath, protectedPaths)) continue;

        // A file that changed after the sync wrote it belongs to the user now.
        if (
          rec.writtenSize != null &&
          (await this.deps.fs.stat(outputPath)).size !== rec.writtenSize
        ) {
          this.log.debug(`Kept a changed file: ${scrubPath(outputPath)}`);
          continue;
        }

        await this.deleteRecordedFile(rec);
        dirsToClean.add(outputDir);
        removed++;
        removedTrackIds.push(track.id);
      } catch (error) {
        errors.push(
          `Failed to remove "${track.name}": ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
      }
    }

    await this.tidyFolders(dirsToClean, coverSizes, destinationPath);

    return { removed, errors, removedTrackIds };
  }

  /** File names of the selected playlists that a sync would write again. */
  private async playlistFilesToRewrite(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    destinationPath: string,
  ): Promise<Set<string>> {
    const files = new Set<string>();
    for (const id of itemIds.filter((i) => itemTypes.get(i) === 'playlist')) {
      const info = await this.deps.api.getItem(id);
      if (!info?.name) continue;
      const file = `${info.name.replace(/[<>:"/\\|?*]/g, '_')}.m3u8`;
      if (await this.isOurPlaylist(destinationPath, `${destinationPath}/${file}`, id)) {
        files.add(file);
      }
    }
    return files;
  }

  /**
   * Delete the files of the confirmed removals that are still gone. Returns how
   * many were deleted.
   */
  private async removeConfirmed(
    input: SyncInput,
    tracks: TrackInfo[],
    tracksFailed: string[],
    errors: SyncError[],
  ): Promise<number> {
    const confirmed = new Set(input.confirmedRemovals);
    if (confirmed.size === 0 || this.cancellation.isCancelled()) return 0;
    const { destinationPath } = input;

    const found = await this.findRemovedOnServer(input.itemIds, input.itemTypes, destinationPath);
    // The search asks the server: a cancel during that time deletes nothing.
    this.cancellation.throwIfCancelled();
    // Where a new copy failed, the old one may be the only one: keep it.
    const folderOf = (serverPath: string): string =>
      path.posix.dirname(toPosixServerPath(serverPath));
    const failed = new Set(
      tracks.filter((t) => t.path && tracksFailed.includes(t.id)).map((t) => folderOf(t.path)),
    );
    const targets = [...found.gone, ...found.held.flatMap((f) => f.records)].filter(
      (rec) => confirmed.has(rec.trackId) && !failed.has(folderOf(rec.serverPath ?? '')),
    );
    if (targets.length === 0) return 0;

    const records = await this.loadRecords(destinationPath);
    const coverSizes = this.coverSizesByFolder(records);
    const lrcOf = (p: string): string => normalizeOwnedPath(p).replace(/\.[^./]+$/, '.lrc');
    const goingAway = new Set(targets.map((r) => r.trackId));
    const lrcInUse = new Set(
      records.filter((r) => !goingAway.has(r.trackId)).map((r) => lrcOf(r.destinationPath)),
    );

    const removed: string[] = [];
    const dirs = new Set<string>();
    for (const rec of targets) {
      const file = normalizeOwnedPath(rec.destinationPath);
      try {
        await this.deleteRecordedFile(rec, !lrcInUse.has(lrcOf(file)));
        removed.push(rec.trackId);
        dirs.add(path.posix.dirname(file));
      } catch (error) {
        errors.push({
          trackName: path.posix.basename(file),
          message: `Could not remove the file: ${error instanceof Error ? error.message : 'unknown error'}`,
        });
      }
    }
    await this.tidyFolders(dirs, coverSizes, destinationPath);

    try {
      (this.deps.db?.removeSyncedTracks ?? removeSyncedTracks)(destinationPath, removed);
    } catch (_e) {
      this.log.warn('Failed to drop the records of removed tracks');
    }
    return removed.length;
  }

  /** Delete a synced audio file, and its .lrc when the sync wrote it. */
  private async deleteRecordedFile(rec: SyncedTrackRecord, withLyrics = true): Promise<void> {
    const file = normalizeOwnedPath(rec.destinationPath);
    if (withLyrics && rec.lrcWrittenSize != null) {
      const lrc = file.replace(/\.[^.]+$/, '.lrc');
      if (
        (await this.deps.fs.exists(lrc)) &&
        (await this.deps.fs.stat(lrc)).size === rec.lrcWrittenSize
      ) {
        await this.deps.fs.unlink(lrc);
      }
    }
    await this.deps.fs.unlink(file);
  }

  /** Folder -> sizes of the cover.jpg a sync wrote there. */
  private coverSizesByFolder(records: Iterable<SyncedTrackRecord>): Map<string, Set<number>> {
    const coverSizes = new Map<string, Set<number>>();
    for (const rec of records) {
      if (rec.coverWrittenSize == null) continue;
      const dir = path.posix.dirname(normalizeOwnedPath(rec.destinationPath));
      const sizes = coverSizes.get(dir) ?? new Set<number>();
      sizes.add(rec.coverWrittenSize);
      coverSizes.set(dir, sizes);
    }
    return coverSizes;
  }

  /** After deleting files: the covers we wrote and the folders left empty. */
  private async tidyFolders(
    dirs: Set<string>,
    coverSizes: Map<string, Set<number>>,
    destinationPath: string,
  ): Promise<void> {
    for (const dir of dirs) {
      const sizes = coverSizes.get(dir);
      if (sizes) await this.cleanCoverIfDirEmpty(dir, sizes);
    }
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
      await this.cleanEmptyDir(dir, destinationPath);
    }
  }

  /**
   * The records of the selected items whose track the server no longer has and
   * whose file is still the one a sync wrote. Deletes nothing.
   */
  async findRemovedOnServer(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    destinationPath: string,
    { beforeSync = false }: { beforeSync?: boolean } = {},
  ): Promise<RemovedOnServer<SyncedTrackRecord>> {
    const none: RemovedOnServer<SyncedTrackRecord> = { gone: [], held: [] };
    if (itemIds.length === 0) return none;

    // Always a fresh fetch, and the raw list: deduplication would hide that a
    // track is still in another item.
    const { tracks, failedItems = [] } = await this.deps.api.getTracksForItems(itemIds, itemTypes);

    // An item that failed, or returned nothing, says nothing about its records.
    const answered = new Set(tracks.map((t) => t.parentItemId));
    for (const failed of failedItems) answered.delete(failed.itemId);
    const listed = new Set(tracks.map((t) => t.id));
    const folderOf = (serverPath: string): string =>
      path.posix.dirname(toPosixServerPath(serverPath));
    const listedFolders = new Set(tracks.filter((t) => t.path).map((t) => folderOf(t.path)));

    let records: SyncedTrackRecord[];
    let protectedPaths: Set<string>;
    try {
      records = await this.loadRecords(destinationPath);
      // Before a sync, the lines of the playlists it is about to rewrite are old.
      const rewritten = beforeSync
        ? await this.playlistFilesToRewrite(itemIds, itemTypes, destinationPath)
        : undefined;
      protectedPaths = await this.getM3u8ReferencedPaths(destinationPath, rewritten);
    } catch (error) {
      this.log.debug(
        `Skipped the search for removed tracks: ${error instanceof Error ? error.message : String(error)}`,
      );
      return none;
    }
    const uses = new Map<string, number>();
    const pathKey = (p: string): string => normalizeOwnedPath(p).toLowerCase();
    for (const rec of records) {
      const key = pathKey(rec.destinationPath);
      uses.set(key, (uses.get(key) ?? 0) + 1);
    }

    const found = await Promise.all(
      records.map(async (rec) => {
        if (!answered.has(rec.itemId) || listed.has(rec.trackId)) return null;
        if (!rec.serverPath || rec.writtenSize === null) return null;
        const file = normalizeOwnedPath(rec.destinationPath);
        if ((uses.get(pathKey(file)) ?? 0) > 1) return null;
        if (this.isPlaylistProtected(file, destinationPath, protectedPaths)) return null;
        try {
          if (!(await this.deps.fs.exists(file))) return null;
          if ((await this.deps.fs.stat(file)).size !== rec.writtenSize) return null;
        } catch {
          return null;
        }
        if (!(await this.deps.api.isItemGone(rec.trackId))) return null;
        return { rec, folder: folderOf(rec.serverPath) };
      }),
    );

    const gone: SyncedTrackRecord[] = [];
    const held = new Map<string, SyncedTrackRecord[]>();
    for (const candidate of found) {
      if (!candidate) continue;
      const { rec, folder } = candidate;
      if (listedFolders.has(folder)) gone.push(rec);
      else held.set(folder, [...(held.get(folder) ?? []), rec]);
    }
    return { gone, held: [...held].map(([folder, records]) => ({ folder, records })) };
  }

  /**
   * Whether a playlist on the device references the file. Playlist lines hold
   * the path relative to the destination.
   */
  private isPlaylistProtected(
    outputPath: string,
    destinationPath: string,
    protectedPaths: Set<string>,
  ): boolean {
    const destRoot = normalizeOwnedPath(destinationPath).replace(/\/+$/, '');
    if (outputPath.startsWith(`${destRoot}/`)) {
      return protectedPaths.has(outputPath.slice(destRoot.length + 1));
    }
    return protectedPaths.size > 0; // outside the destination: be conservative
  }

  /**
   * Read all .m3u8 files in the destination root and return the set of
   * relative track paths they reference (lines that don't start with #).
   */
  private async getM3u8ReferencedPaths(
    destinationPath: string,
    skipFiles = new Set<string>(),
  ): Promise<Set<string>> {
    const referenced = new Set<string>();
    let entries: string[];
    try {
      entries = await this.deps.fs.readdir(destinationPath);
    } catch {
      return referenced; // destination does not exist: no playlists
    }
    const playlists = entries.filter((e) => e.toLowerCase().endsWith('.m3u8') && !skipFiles.has(e));
    for (const m3u8File of playlists) {
      try {
        const content = await this.deps.fs.readFile(`${destinationPath}/${m3u8File}`);
        for (const line of content.toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith('#')) referenced.add(normalizeOwnedPath(trimmed));
        }
      } catch (error) {
        // An unreadable playlist must not silently drop its protection.
        throw new Error(
          `cannot read playlist ${m3u8File}: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    }
    return referenced;
  }

  /**
   * Test connection to Jellyfin
   */
  async testConnection(): Promise<{ success: boolean; error?: string }> {
    return this.deps.api.testConnection();
  }

  /**
   * Analyze diff between server tracks and device's synced tracks.
   * Used to show "out of sync" status in UI before confirming sync.
   *
   * @param preloadedTracks - Optional Map<itemId, TrackInfo[]> from shared cache.
   *   When provided, the method skips the internal api.getTracksForItems call,
   *   using the pre-loaded tracks instead. Eliminates redundant fetches when
   *   the caller (main process) has already populated the cache.
   * @param fs - Optional FileSystem used to gate the preview on actual on-disk
   *   presence. When provided, every track with a synced_tracks record whose
   *   `destinationPath` does not exist on disk is reclassified as `new` so the
   *   Sync Preview correctly surfaces work for a formatted / wiped / swapped
   *   device. When omitted, the method falls back to the original hash-only
   *   diff, which is what the 4 pre-existing analyzeDiff tests rely on.
   */
  async analyzeDiff(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    destinationPath: string,
    options: {
      coverArtMode: CoverArtMode;
      bitrate: '128k' | '192k' | '320k';
      convertToMp3: boolean;
      id3TagVersion?: 'v2.4' | 'v2.3';
    },
    preloadedTracks?: Map<string, TrackInfo[]>,
    fs?: FileSystem,
    preloadedFailures: FetchFailure[] = [],
  ): Promise<SyncDiffResult> {
    // Resolve options to get filesystemType for path sanitization
    const resolvedOptions = resolveSyncOptions({
      convertToMp3: options.convertToMp3,
      bitrate: options.bitrate,
    });
    const filesystemType = resolvedOptions.filesystemType ?? 'unknown';

    // Get synced tracks from device DB
    const syncedTracks = getSyncedTracksForDevice(destinationPath);

    // Build lookup map: trackId → synced record
    const syncedMap = new Map<string, SyncedTrackRecord>();
    for (const t of syncedTracks) {
      syncedMap.set(t.trackId, t);
    }

    // AC-4: Use preloadedTracks when available; otherwise fetch from API
    let allServerTracks: TrackInfo[];
    let failedItems: FetchFailure[];

    if (preloadedTracks && preloadedTracks.size > 0) {
      // Merge all preloaded tracks into a single array, grouped by parentItemId
      allServerTracks = [];
      for (const [itemId, tracks] of preloadedTracks) {
        for (const track of tracks) {
          allServerTracks.push({ ...track, parentItemId: itemId });
        }
      }
      // ORAIN-0709 (cycle 2 fix): deduplicate even when tracks come from the
      // preloaded cache — the cache may contain overlapping items (e.g. artist +
      // albumArtist + album + playlist all pointing to the same track pool).
      allServerTracks = deduplicateTracks(allServerTracks);
      failedItems = preloadedFailures;
    } else {
      // Fetch all tracks in a single batched call — no N+1
      const result = await this.deps.api.getTracksForItems(Array.from(itemIds), itemTypes);
      // ORAIN-0709: deduplicate to prevent inflated counts when selection overlaps
      allServerTracks = deduplicateTracks(result.tracks);
      failedItems = result.failedItems ?? [];
    }

    // Group tracks by parentItemId for efficient diff per item
    const tracksByItem = new Map<string, TrackInfo[]>();
    for (const track of allServerTracks) {
      const parentId = track.parentItemId ?? '';
      if (!tracksByItem.has(parentId)) {
        tracksByItem.set(parentId, []);
      }
      tracksByItem.get(parentId)!.push(track);
    }

    // Resolve playlist item names (needed because getPlaylistTracks doesn't include name)
    const playlistNames = new Map<string, string>();
    await Promise.all(
      itemIds
        .filter((id) => itemTypes.get(id) === 'playlist')
        .map(async (playlistId) => {
          const info = await this.deps.api.getItem(playlistId);
          if (info) playlistNames.set(playlistId, info.name);
        }),
    );

    const itemErrors = failedItems.map((f) => ({ ...f, itemName: f.itemId }));
    const failedItemIds = new Set(failedItems.map((f) => f.itemId));

    // Auto-detect serverRootPath from first fetch
    if (allServerTracks.length > 0) {
      const detected = detectServerRootPath(allServerTracks);
      if (detected) {
        this.serverRootPath = detected;
      }
    }

    // v1→v2 retrocompatibility: build set of item IDs synced with v1 (synced_files table).
    // Items here have no synced_tracks entries. We treat them as fully unchanged to prevent
    // false "out of sync" after an app update. Once a v2 sync runs, synced_tracks gets
    // populated and normal diff logic takes over.
    const legacySyncedItemIds = new Set(getSyncedItems(destinationPath).map((i) => i.id));

    const itemDiffs: ItemDiff[] = [];
    let totalNew = 0;
    let totalMetaChanged = 0;
    let totalRemoved = 0;
    let totalPathChanged = 0;
    let totalUnchanged = 0;

    for (const itemId of itemIds) {
      const itemType = itemTypes.get(itemId) ?? 'album';
      const itemName = itemType === 'playlist' ? (playlistNames.get(itemId) ?? itemId) : itemId;

      const serverTracks = tracksByItem.get(itemId) ?? [];

      // Get synced tracks for this specific item from DB
      const syncedItemTracks = getSyncedTracksForItem(destinationPath, itemId);
      const syncedItemMap = new Map<string, SyncedTrackRecord>();
      for (const s of syncedItemTracks) {
        syncedItemMap.set(s.trackId, s);
      }

      // v1→v2 retrocompatibility: if this item was synced with v1 (present in synced_files)
      // but has no track-level records in synced_tracks, treat all server tracks as unchanged.
      // This prevents false "out of sync" after an app update. Once a v2 sync runs and writes
      // synced_tracks records, this early-return is no longer triggered and normal diff resumes.
      if (syncedItemTracks.length === 0 && legacySyncedItemIds.has(itemId)) {
        const unchangedChanges: TrackChange[] = serverTracks.map((t) => ({
          trackId: t.id,
          trackName: t.name,
          changeType: 'unchanged' as const,
        }));
        totalUnchanged += unchangedChanges.length;
        itemDiffs.push({
          itemId,
          itemName,
          itemType,
          changes: unchangedChanges,
          summary: {
            new: 0,
            metadataChanged: 0,
            removed: 0,
            pathChanged: 0,
            unchanged: unchangedChanges.length,
          },
        });
        continue;
      }

      const changes: TrackChange[] = [];

      // For artists: track changes grouped by album (parentItemId)
      const albumChanges = new Map<
        string,
        { newTracks: number; metadataChanged: number; pathChanged: number }
      >();

      // Detect new / changed / unchanged server tracks
      for (const track of serverTracks) {
        // A track has one record per device, under the first item that synced it.
        const synced = syncedItemMap.get(track.id) ?? syncedMap.get(track.id);

        // Mirror the sync engine's conversion rule exactly. An MP3 at or
        // below the target bitrate (or with an unknown bitrate) is copied
        // as-is and stores no encoded_bitrate; comparing that null against
        // the target made every such track look permanently out of sync the
        // moment conversion was enabled.
        const targetBitrateKbps = parseBitrateKbps(options.bitrate);
        const willConvert =
          options.convertToMp3 === true && needsConversion(track, targetBitrateKbps);

        // ORAIN-0705 AC3: when an `fs` is provided, gate the preview on actual
        // on-disk presence. A synced_tracks record whose destinationPath no
        // longer exists (formatted device, swap to a different volume mounted
        // at the same letter, partial wipe, manual deletion) is stale and must
        // be surfaced as `new` so the Sync Preview does not under-report work.
        // The real re-download logic lives in handleSyncedRecord; this branch
        // only reclassifies the change type. When `fs` is omitted we fall back
        // to hash-only diffing, which keeps the 4 pre-existing analyzeDiff
        // tests that do not touch the filesystem green.
        if (fs && synced && !(await fs.exists(synced.destinationPath))) {
          changes.push({ trackId: track.id, trackName: track.name, changeType: 'new' });
          totalNew++;
          if (track.parentItemId) {
            const prev = albumChanges.get(track.parentItemId) ?? {
              newTracks: 0,
              metadataChanged: 0,
              pathChanged: 0,
            };
            albumChanges.set(track.parentItemId, {
              newTracks: prev.newTracks + 1,
              metadataChanged: prev.metadataChanged,
              pathChanged: prev.pathChanged,
            });
          }
          continue;
        }

        const trackMeta = this.buildMetadata(track);
        const currentHash = computeMetadataHash(trackMeta);

        if (!synced) {
          changes.push({ trackId: track.id, trackName: track.name, changeType: 'new' });
          totalNew++;
          // Track new status in albumChanges if parentItemId available
          if (track.parentItemId) {
            const prev = albumChanges.get(track.parentItemId) ?? {
              newTracks: 0,
              metadataChanged: 0,
              pathChanged: 0,
            };
            albumChanges.set(track.parentItemId, {
              newTracks: prev.newTracks + 1,
              metadataChanged: prev.metadataChanged,
              pathChanged: prev.pathChanged,
            });
          }
        } else if (synced.metadataHash !== currentHash) {
          changes.push({
            trackId: track.id,
            trackName: track.name,
            changeType: 'metadata_changed',
          });
          totalMetaChanged++;
          if (track.parentItemId) {
            const prev = albumChanges.get(track.parentItemId) ?? {
              newTracks: 0,
              metadataChanged: 0,
              pathChanged: 0,
            };
            albumChanges.set(track.parentItemId, {
              newTracks: prev.newTracks,
              metadataChanged: prev.metadataChanged + 1,
              pathChanged: prev.pathChanged,
            });
          }
        } else if (
          (synced.encodedBitrate ?? null) !== (willConvert ? (options.bitrate ?? '192k') : null)
        ) {
          changes.push({ trackId: track.id, trackName: track.name, changeType: 'bitrate_changed' });
          totalMetaChanged++;
          if (track.parentItemId) {
            const prev = albumChanges.get(track.parentItemId) ?? {
              newTracks: 0,
              metadataChanged: 0,
              pathChanged: 0,
            };
            albumChanges.set(track.parentItemId, {
              newTracks: prev.newTracks,
              metadataChanged: prev.metadataChanged + 1,
              pathChanged: prev.pathChanged,
            });
          }
        } else if (
          buildTrackBasename(track, {
            convertToMp3: options.convertToMp3 === true,
            platform: this.platform,
            filesystemType: 'unknown',
          })
            .toLowerCase()
            .endsWith('.mp3') &&
          (synced.id3TagVersion ?? 'v2.4') !== (options.id3TagVersion ?? 'v2.4')
        ) {
          changes.push({
            trackId: track.id,
            trackName: track.name,
            changeType: 'id3_tag_changed',
          });
          totalMetaChanged++;
          if (track.parentItemId) {
            const prev = albumChanges.get(track.parentItemId) ?? {
              newTracks: 0,
              metadataChanged: 0,
              pathChanged: 0,
            };
            albumChanges.set(track.parentItemId, {
              newTracks: prev.newTracks,
              metadataChanged: prev.metadataChanged + 1,
              pathChanged: prev.pathChanged,
            });
          }
        } else if (synced.coverArtMode !== options.coverArtMode) {
          changes.push({
            trackId: track.id,
            trackName: track.name,
            changeType: 'cover_art_changed',
          });
          totalMetaChanged++;
          if (track.parentItemId) {
            const prev = albumChanges.get(track.parentItemId) ?? {
              newTracks: 0,
              metadataChanged: 0,
              pathChanged: 0,
            };
            albumChanges.set(track.parentItemId, {
              newTracks: prev.newTracks,
              metadataChanged: prev.metadataChanged + 1,
              pathChanged: prev.pathChanged,
            });
          }
        } else {
          // Legacy records (serverRootPath = NULL) cannot be reliably path-compared:
          // we don't know what root was in effect at original sync time, and
          // detectServerRootPath may produce a different or empty root for the batch.
          // Hash comparison above already catches real content changes (bitrate, metadata,
          // cover art). Mark as unchanged to prevent false path_changed on v1→v2 migration.
          // Once the track is re-synced with v2 code, a proper serverRootPath is stored
          // and path comparison resumes correctly.
          // Records of a Windows server from before its paths were understood
          // have no root either, and their files do move.
          const windowsRecord = isWindowsServerPath(synced.serverPath ?? '');
          if (synced.serverRootPath === null && !windowsRecord) {
            changes.push({ trackId: track.id, trackName: track.name, changeType: 'unchanged' });
            totalUnchanged++;
          } else {
            const rootPathForDiff = synced.serverRootPath ?? this.serverRootPath;
            const serverPathForDiff = toPosixServerPath(synced.serverPath ?? track.path);
            const outputDir = this.getOutputDir(
              { ...track, path: serverPathForDiff },
              destinationPath,
              true,
              filesystemType,
              rootPathForDiff,
            );
            // ORAIN-0501: route through the same single function the
            // file write uses, so the diff stays coherent with the
            // on-disk file after MAX_PATH truncation (AC3 — the rename
            // path picks up the diff rather than re-downloading).
            const { outputPath: expectedPath } = resolveTrackDestinationPath({
              track: { ...track, path: serverPathForDiff },
              outputDir,
              serverRootPath: rootPathForDiff,
              options: resolvedOptions,
              platform: this.platform,
              filesystemType,
            });
            if (synced.destinationPath !== expectedPath) {
              changes.push({
                trackId: track.id,
                trackName: track.name,
                changeType: 'path_changed',
              });
              totalPathChanged++;
              if (track.parentItemId) {
                const prev = albumChanges.get(track.parentItemId) ?? {
                  newTracks: 0,
                  metadataChanged: 0,
                  pathChanged: 0,
                };
                albumChanges.set(track.parentItemId, {
                  newTracks: prev.newTracks,
                  metadataChanged: prev.metadataChanged,
                  pathChanged: prev.pathChanged + 1,
                });
              }
            } else {
              changes.push({ trackId: track.id, trackName: track.name, changeType: 'unchanged' });
              totalUnchanged++;
            }
          }
        }
      }

      // Detect removed tracks: in synced DB for this item but not on server.
      // An item that could not be fetched says nothing about what the server has.
      for (const synced of failedItemIds.has(itemId) ? [] : syncedItemTracks) {
        if (!serverTracks.find((t) => t.id === synced.trackId)) {
          changes.push({
            trackId: synced.trackId,
            trackName: synced.trackId,
            changeType: 'removed',
          });
          totalRemoved++;
        }
      }

      // For artist items, compute sub-items (per-album breakdown)
      // albumChanges tracks metadata/path changes by parentItemId (album ID)
      const subItems: ItemDiff['subItems'] =
        itemType === 'artist' && albumChanges.size > 0
          ? [...albumChanges.entries()].map(([id, s]) => ({ itemId: id, summary: s }))
          : undefined;

      itemDiffs.push({
        itemId,
        itemName,
        itemType,
        changes,
        summary: {
          new: changes.filter((c) => c.changeType === 'new').length,
          metadataChanged: changes.filter((c) =>
            [
              'metadata_changed',
              'cover_art_changed',
              'bitrate_changed',
              'id3_tag_changed',
            ].includes(c.changeType),
          ).length,
          removed: changes.filter((c) => c.changeType === 'removed').length,
          pathChanged: changes.filter((c) => c.changeType === 'path_changed').length,
          unchanged: changes.filter((c) => c.changeType === 'unchanged').length,
        },
        ...(subItems && { subItems }),
      });
    }

    return {
      items: itemDiffs,
      totals: {
        newTracks: totalNew,
        metadataChanged: totalMetaChanged,
        removed: totalRemoved,
        pathChanged: totalPathChanged,
        unchanged: totalUnchanged,
      },
      itemErrors: itemErrors.length > 0 ? itemErrors : undefined,
    };
  }

  // Private helpers

  /**
   * Get output directory path.
   * Preserves original server path structure when available; falls back to metadata.
   *
   * @param track - Track with path used to compute relative path
   * @param basePath - Destination base path
   * @param preserveStructure - Whether to preserve folder structure
   * @param filesystemType - Filesystem type for sanitization
   * @param serverRootPathOverride - Optional serverRootPath override. When provided,
   *   this overrides the instance serverRootPath. This is used during diff analysis
   *   where per-track serverRootPath (stored at sync time) must be respected instead
   *   of the current instance value (which may have been auto-detected differently).
   */
  private getOutputDir(
    track: { path: string; artists?: string[]; album?: string; year?: number },
    basePath: string,
    preserveStructure: boolean,
    filesystemType: FilesystemType = 'unknown',
    serverRootPathOverride?: string,
  ): string {
    // Prefer per-track override (from sync-time storage), fall back to instance value
    const effectiveRootPath = serverRootPathOverride ?? this.serverRootPath;
    const serverRelativePath = effectiveRootPath
      ? getRelativePath(track.path, effectiveRootPath)
      : preserveStructure && track.path
        ? track.path
        : null;

    if (serverRelativePath) {
      validatePathTraversal(basePath, serverRelativePath);
      const parts = serverRelativePath.split('/');
      if (parts.length > 1) {
        parts.pop(); // remove filename
        const sanitized = parts.map((p) =>
          sanitizePathComponent(p, { platform: this.platform, filesystem: filesystemType }),
        );
        return `${basePath}/${sanitized.join('/')}`;
      }
      return basePath;
    }

    // Metadata fallback when no path available
    const parts = [basePath, 'lib'];

    if (track.artists?.[0]) {
      const artist = sanitizePathComponent(
        track.artists[0].replace(/[<>:"/\\|?*]/g, '_').slice(0, 100),
        { platform: this.platform, filesystem: filesystemType },
      );
      parts.push(artist);
    }

    if (track.album) {
      let folder = track.album.replace(/[<>:"/\\|?*]/g, '_').slice(0, 100);
      if (track.year) folder += ` (${track.year})`;
      parts.push(
        sanitizePathComponent(folder, { platform: this.platform, filesystem: filesystemType }),
      );
    }

    return parts.join('/');
  }

  /**
   * Get output filename
   * Uses original filename from server path if available, otherwise reconstructs from metadata
   */
  /**
   * Resolve the canonical (non-suffixed) output filename for a track.
   * This is used to check if the file already exists before deciding
   * whether to skip, overwrite, or download.
   */
  private resolveCanonicalFilename(
    track: {
      name: string;
      path: string;
      format: string;
      trackNumber?: number;
      artists?: string[];
      album?: string;
    },
    options: ReturnType<typeof resolveSyncOptions>,
  ): string {
    if (track.path) {
      return this.resolveFilenameFromPath(track, options);
    }
    return this.buildFilenameFromMetadata(track, options);
  }

  private resolveFilenameFromPath(
    track: { path: string; format: string },
    options: ReturnType<typeof resolveSyncOptions>,
  ): string {
    let filename = getFilenameFromPath(track.path);

    if (hasTraversalSegment(filename) || filename.includes('/') || filename.includes('\\')) {
      throw new Error(`Invalid filename: path traversal detected in "${filename}"`);
    }

    // Apply filesystem-specific sanitization (handles FAT32/exFAT/NTFS invalid chars,
    // trailing dots/spaces, reserved names, length limits). Platform is injected
    // so win32 sanitizes even when filesystemType is 'unknown' (ORAIN-0725).
    filename = sanitizePathComponent(filename, {
      platform: this.platform,
      filesystem: options.filesystemType,
    });

    // Fallback: replace any remaining forbidden chars for non-Windows filesystems
    filename = filename.replace(/[<>:"|?*]/g, '_');

    if (options.convertToMp3 && !filename.toLowerCase().endsWith('.mp3')) {
      filename = filename.replace(/\.[^.]+$/, '.mp3');
    }

    return filename;
  }

  private buildFilenameFromMetadata(
    track: {
      name: string;
      format: string;
      trackNumber?: number;
      artists?: string[];
      album?: string;
    },
    options: ReturnType<typeof resolveSyncOptions>,
  ): string {
    const extension = options.convertToMp3 ? 'mp3' : track.format.toLowerCase();
    const baseName = track.name.replace(/[<>:"/\\|?*]/g, '_');
    const artistName = track.artists?.[0]?.replace(/[<>:"/\\|?*]/g, '_') ?? 'Unknown Artist';
    const albumName = track.album?.replace(/[<>:"/\\|?*]/g, '_') ?? 'Unknown Album';

    if (track.trackNumber && options.preserveStructure) {
      const trackNum = String(track.trackNumber).padStart(2, '0');
      return `${artistName} - ${albumName} - ${trackNum} - ${baseName}.${extension}`;
    }

    return `${baseName}.${extension}`;
  }

  /**
   * Generate M3U8 playlist files in the destination root.
   * Each file uses relative paths to audio files under lib/.
   */
  /**
   * A playlist file is ours when it is absent, carries our marker on its
   * second line, or predates the marker and a sync recorded this playlist for
   * the destination. Anything else is the user's.
   */
  private async isOurPlaylist(
    destinationPath: string,
    m3u8Path: string,
    playlistId: string,
  ): Promise<boolean> {
    if (!(await this.deps.fs.exists(m3u8Path))) return true;
    try {
      const content = (await this.deps.fs.readFile(m3u8Path)).toString('utf8');
      const secondLine = content.split(/\r?\n/)[1] ?? '';
      if (secondLine.startsWith(PLAYLIST_MARKER_PREFIX)) return true;
    } catch {
      return false;
    }
    try {
      return getItemIdsPredatingPlaylistMarker(destinationPath).has(playlistId);
    } catch {
      return false;
    }
  }

  private async generateM3u8Files(
    playlistIds: string[],
    destinationPath: string,
    options: ReturnType<typeof resolveSyncOptions>,
  ): Promise<void> {
    for (const playlistId of playlistIds) {
      try {
        const [info, tracks] = await Promise.all([
          this.deps.api.getItem(playlistId),
          this.deps.api.getPlaylistTracks(playlistId),
        ]);

        const playlistName = info?.name ?? `Playlist_${playlistId.slice(0, 8)}`;
        const safeName = playlistName.replace(/[<>:"/\\|?*]/g, '_');
        const m3u8Path = `${destinationPath}/${safeName}.m3u8`;

        // An existing playlist with this name that no sync wrote is the user's.
        if (!(await this.isOurPlaylist(destinationPath, m3u8Path, playlistId))) {
          this.keptPlaylists++;
          this.log.info(`Kept an existing playlist file: ${safeName}.m3u8`);
          continue;
        }

        const lines = ['#EXTM3U', PLAYLIST_MARKER];
        for (const track of tracks) {
          if (!track.path || !this.serverRootPath) continue;

          // ORAIN-0501 AC6: route the m3u8 entry through the SAME function
          // the file write uses (`resolveTrackDestinationPath`). The m3u8
          // code MUST NOT call `sanitizePathComponent` or do its own
          // extension swap — that was the source of the AC2 drift (long
          // filename in file, long path in m3u8). Compute the per-track
          // outputDir the same way the file write does (`getOutputDir`),
          // then defer filename + sanitization + truncation to the shared
          // helper. The `relativePath` field is what the m3u8 line writes.
          const outputDir = this.getOutputDir(
            track,
            destinationPath,
            options.preserveStructure ?? true,
            options.filesystemType ?? 'unknown',
          );
          const { relativePath } = resolveTrackDestinationPath({
            track,
            outputDir,
            serverRootPath: this.serverRootPath ?? '',
            options,
            platform: this.platform,
            filesystemType: options.filesystemType ?? 'unknown',
          });
          if (!relativePath) continue;

          const artistLabel = track.artists?.join(', ') ?? track.albumArtist ?? '';
          const displayName = artistLabel ? `${artistLabel} - ${track.name}` : track.name;
          lines.push(`#EXTINF:-1,${displayName}`);
          lines.push(relativePath);
        }

        const m3u8Data = Buffer.from(lines.join('\n') + '\n', 'utf8');
        await this.writeViaTempName(
          m3u8Path,
          (tempOut) => this.deps.fs.writeFile(tempOut, m3u8Data),
          m3u8Data.length,
        );
        this.log.info(`M3U8 written: ${safeName}.m3u8 (${lines.length - 2} tracks)`);
      } catch (error) {
        this.log.warn(
          `M3U8 generation failed for playlist ${playlistId}: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    }
  }

  private readonly SYSTEM_FILES = new Set([
    '.DS_Store',
    'Thumbs.db',
    'desktop.ini',
    '.Spotlight-V100',
    '.Trashes',
  ]);

  private isMusicFile(name: string): boolean {
    // Any non-system, non-hidden file counts as content
    return !name.startsWith('.') && !this.SYSTEM_FILES.has(name);
  }

  private async cleanEmptyDir(dir: string, basePath: string): Promise<void> {
    // Recorded paths may use either separator (Windows): compare one form.
    dir = normalizeOwnedPath(dir);
    basePath = normalizeOwnedPath(basePath);
    if (dir === basePath || !dir.startsWith(basePath + '/')) return;
    try {
      const contents = await this.deps.fs.readdir(dir);
      const meaningfulContents = contents.filter((f) => this.isMusicFile(f));
      if (meaningfulContents.length === 0) {
        // Delete OS junk files first so rmdir can succeed. Other hidden
        // files are the user's: they stay, and so does the folder.
        for (const f of contents.filter((name) => this.SYSTEM_FILES.has(name))) {
          try {
            await this.deps.fs.unlink(`${dir}/${f}`);
          } catch {
            /* ignore */
          }
        }
        await this.deps.fs.rmdir(dir);
        const parent = path.posix.dirname(dir);
        await this.cleanEmptyDir(parent, basePath);
      }
    } catch {
      // Ignore errors during cleanup
    }
  }

  /**
   * Records of what earlier syncs wrote to this destination, keyed by
   * normalised path. Throws when the database cannot be read: callers treat
   * that as "nothing is known to be ours" and delete nothing.
   */
  private sweptDirs = new Map<string, Promise<void>>();
  private activePartPaths = new Set<string>();
  private writeChains = new Map<string, Promise<void>>();
  private trackChains = new Map<string, Promise<void>>();
  private writtenThisRun = new Map<string, string>();
  private ownedRecordsCache: Map<string, SyncedTrackRecord> | null = null;
  private ownedByTrackId = new Map<string, SyncedTrackRecord>();
  /** Every record of this device as the run started, several per path included. */
  private runRecords: SyncedTrackRecord[] = [];
  /** Output path (lower case) of each track in the copy phase, to the tracks going there. */
  private runTargets = new Map<string, string[]>();
  private keptTracks = 0;
  /** Tracks whose file name was shortened to fit the path limit this run. */
  private shortenedTracks = new Set<string>();
  private keptPlaylists = 0;
  /** Per folder: sizes of the cover.jpg that earlier syncs wrote there. */
  private coverSizesByDir = new Map<string, Set<number>>();
  /** Folders whose cover.jpg this run wrote or confirmed, with its size. */
  private coverOfThisRun = new Map<string, number>();
  /** Sizes of side files written during this run, saved with the track. */
  private pendingSizes = new Map<string, { lrc?: number; cover?: number }>();

  private indexOwnedRecords(records: SyncedTrackRecord[]): void {
    this.ownedRecordsCache = new Map(
      records.map((rec) => [normalizeOwnedPath(rec.destinationPath), rec]),
    );
    this.ownedByTrackId = new Map(records.map((rec) => [rec.trackId, rec]));
    this.runRecords = records;
    this.coverSizesByDir = new Map();
    this.coverOfThisRun = new Map();
    this.pendingSizes = new Map();
    this.keptTracks = 0;
    this.shortenedTracks = new Set();
    this.keptPlaylists = 0;
    for (const rec of records) {
      if (rec.coverWrittenSize == null) continue;
      const dir = path.posix.dirname(normalizeOwnedPath(rec.destinationPath));
      const sizes = this.coverSizesByDir.get(dir) ?? new Set<number>();
      sizes.add(rec.coverWrittenSize);
      this.coverSizesByDir.set(dir, sizes);
    }
  }

  /**
   * Whether the file at `p` is one a sync wrote and nobody changed since:
   * 'absent' (nothing there), 'ours' (a record for this exact path, and the
   * size is still the one written) or 'foreign' (anything else).
   */
  private async classifyAudioPath(p: string): Promise<'absent' | 'ours' | 'foreign'> {
    if (!(await this.deps.fs.exists(p))) return 'absent';
    const rec = this.ownedRecordsCache?.get(normalizeOwnedPath(p));
    if (!rec) return 'foreign';
    if (rec.writtenSize == null) return 'ours'; // record from before sizes were stored
    return (await this.deps.fs.stat(p)).size === rec.writtenSize ? 'ours' : 'foreign';
  }

  /** True when the file a record points at exists but is no longer the size we wrote. */
  private async recordFileModified(rec: SyncedTrackRecord): Promise<boolean> {
    if (rec.writtenSize == null) return false;
    if (!(await this.deps.fs.exists(rec.destinationPath))) return false;
    return (await this.deps.fs.stat(rec.destinationPath)).size !== rec.writtenSize;
  }

  /**
   * After a track was written at a new path: remove the file at its old one,
   * and its .lrc, if they are still what a sync wrote and nothing else uses them.
   */
  private async removeReplacedFile(rec: SyncedTrackRecord, newPath: string): Promise<void> {
    const old = rec.destinationPath;
    // Differing only in case is the same file on the devices we write to.
    const key = old.toLowerCase();
    if (key === newPath.toLowerCase()) return;
    const shared =
      this.isRecordedForAnother(old, rec.trackId) || this.isTargetOfAnother(old, rec.trackId);
    if (shared || this.writtenThisRun.has(key) || this.trackChains.has(key)) return;

    try {
      if (await this.recordFileModified(rec)) return;
      if (await this.deps.fs.exists(old)) await this.deps.fs.unlink(old);

      const lrcOf = (p: string): string => p.replace(/\.[^.\\/]+$/, '.lrc');
      const lrc = lrcOf(old);
      if (lrc.toLowerCase() === lrcOf(newPath).toLowerCase()) return;
      if (!(await this.deps.fs.exists(lrc))) return;
      if ((await this.deps.fs.stat(lrc)).size === rec.lrcWrittenSize) {
        await this.deps.fs.unlink(lrc);
      }
    } catch {
      // non-fatal: the old file stays next to the new one
    }
  }

  /** A record of a Windows server's track whose file sits in the destination root. */
  private isFlatWindowsRecord(rec: SyncedTrackRecord, destinationPath: string): boolean {
    const root = normalizeOwnedPath(destinationPath).replace(/\/+$/, '');
    return (
      isWindowsServerPath(rec.serverPath ?? '') &&
      path.posix.dirname(normalizeOwnedPath(rec.destinationPath)) === root
    );
  }

  /** Whether another track has a file of the same name as this flat record. */
  private sharesFlatName(rec: SyncedTrackRecord, destinationPath: string): boolean {
    if (!this.isFlatWindowsRecord(rec, destinationPath)) return false;
    const name = fileNameKey(rec.destinationPath);
    return this.runRecords.some(
      (other) => other.trackId !== rec.trackId && fileNameKey(other.destinationPath) === name,
    );
  }

  /**
   * Older releases wrote every track of a Windows server into the root, where
   * same-named tracks overwrote each other. Once no record points at such a
   * file, remove it and its .lrc if they are still what a sync wrote.
   */
  private async removeLeftoverFlatCopies(destinationPath: string): Promise<void> {
    const flat = this.runRecords.filter((rec) => this.sharesFlatName(rec, destinationPath));
    if (flat.length === 0) return;

    try {
      const current = await this.loadOwnedRecords(destinationPath);
      const referenced = await this.getM3u8ReferencedPaths(destinationPath);
      const all = [...this.runRecords, ...current.values()];
      for (const target of new Set(flat.map((r) => normalizeOwnedPath(r.destinationPath)))) {
        if (current.has(target) || referenced.has(path.posix.basename(target))) continue;

        const name = fileNameKey(target);
        const sameName = all.filter((r) => fileNameKey(r.destinationPath) === name);
        if (await this.deps.fs.exists(target)) {
          const { size } = await this.deps.fs.stat(target);
          const noSizes = flat
            .filter((r) => normalizeOwnedPath(r.destinationPath) === target)
            .every((r) => r.writtenSize == null);
          // Otherwise it changed since a sync wrote it: the user's now.
          if (!noSizes && !sameName.some((r) => r.writtenSize === size)) continue;
          await this.deps.fs.unlink(target);
        }

        const lrcPath = target.replace(/\.[^.]+$/, '.lrc');
        if (!(await this.deps.fs.exists(lrcPath))) continue;
        const { size } = await this.deps.fs.stat(lrcPath);
        if (sameName.some((r) => r.lrcWrittenSize === size)) await this.deps.fs.unlink(lrcPath);
      }
    } catch (error) {
      // Whatever could not be checked or removed stays on the device.
      this.log.warn(
        `Old copies left in the destination root: ${scrubPath(
          error instanceof Error ? error.message : 'unknown error',
        )}`,
      );
    }
  }

  private notePending(trackId: string, sizes: { lrc?: number; cover?: number }): void {
    this.pendingSizes.set(trackId, { ...this.pendingSizes.get(trackId), ...sizes });
  }

  private keptExistingResult() {
    return {
      retagged: false,
      moved: false,
      processed: false,
      skipped: false,
      lyricsAdded: 0,
      converted: false,
      keptExisting: true,
    };
  }

  private updateSizes(
    destinationPath: string,
    trackId: string,
    sizes: {
      writtenSize?: number | null;
      lrcWrittenSize?: number | null;
      coverWrittenSize?: number | null;
    },
  ): void {
    try {
      const fn =
        this.deps.db?.updateSyncedTrackSizes ??
        (this.deps.mockUpsert || this.deps.db ? undefined : updateSyncedTrackSizes);
      fn?.(destinationPath, trackId, sizes);
    } catch (error) {
      // A missing size only makes the next sync more careful with the file.
      void error;
    }
  }

  /**
   * Call after the LAST change to a track's files in this run (tags, lyrics,
   * ReplayGain): stores the size on disk so the next sync can tell our file
   * from one the user changed.
   */
  private async finalizeTrack(
    destinationPath: string,
    trackId: string,
    audioPath: string,
  ): Promise<void> {
    const sizes: { writtenSize?: number; lrcWrittenSize?: number; coverWrittenSize?: number } = {};
    try {
      sizes.writtenSize = (await this.deps.fs.stat(audioPath)).size;
    } catch {
      /* file gone: leave the size alone */
    }
    const pending = this.pendingSizes.get(trackId);
    if (pending?.lrc !== undefined) sizes.lrcWrittenSize = pending.lrc;
    if (pending?.cover !== undefined) sizes.coverWrittenSize = pending.cover;
    this.pendingSizes.delete(trackId);
    this.updateSizes(destinationPath, trackId, sizes);
  }

  private async loadRecords(destinationPath: string): Promise<SyncedTrackRecord[]> {
    const getTracks = this.deps.db?.getSyncedTracksForDevice ?? getSyncedTracksForDevice;
    return Promise.resolve(getTracks(destinationPath));
  }

  private async loadOwnedRecords(destinationPath: string): Promise<Map<string, SyncedTrackRecord>> {
    const records = await this.loadRecords(destinationPath);
    return new Map(records.map((rec) => [normalizeOwnedPath(rec.destinationPath), rec]));
  }

  /**
   * Paths of the same track in another audio format that a previous sync
   * recorded for `trackId`. A file of another format with no such record is
   * not ours and is never returned.
   */
  private async findOwnedAlternateFormats(
    destinationPath: string,
    outputDir: string,
    targetFilename: string,
    trackId: string,
  ): Promise<string[]> {
    let owned: Map<string, SyncedTrackRecord>;
    try {
      owned = this.ownedRecordsCache ?? (await this.loadOwnedRecords(destinationPath));
    } catch {
      return [];
    }
    const baseName = targetFilename.replace(/\.[^.]+$/, '');
    const targetExt = (targetFilename.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase();
    const found: string[] = [];
    for (const ext of ALL_AUDIO_EXTENSIONS) {
      if (ext === targetExt) continue;
      const altPath = `${outputDir}/${baseName}.${ext}`;
      const rec = owned.get(normalizeOwnedPath(altPath));
      if (rec && rec.trackId === trackId && (await this.deps.fs.exists(altPath))) {
        found.push(altPath);
      }
    }
    return found;
  }

  private async deleteOwnedFiles(paths: string[]): Promise<void> {
    for (const p of paths) {
      try {
        await this.deps.fs.unlink(p);
      } catch {
        // non-fatal: the old file stays next to the new one
      }
    }
  }

  /**
   * Remove the sidecar .lrc files that an earlier sync wrote (exact paths taken
   * from its records) once lyrics are embedded instead. A .lrc that no sync
   * recorded is the user's and stays.
   */
  private async cleanLrcFilesForEmbedMode(lrcPaths: Map<string, number>): Promise<void> {
    for (const [lrcPath, writtenSize] of lrcPaths) {
      try {
        if (
          (await this.deps.fs.exists(lrcPath)) &&
          (await this.deps.fs.stat(lrcPath)).size === writtenSize
        ) {
          await this.deps.fs.unlink(lrcPath);
          this.log.debug(`Removed stale LRC: ${scrubPath(lrcPath)}`);
        }
      } catch {
        /* non-fatal */
      }
    }
  }

  /**
   * AC-3: Remove cover.jpg from a directory if it has no audio files.
   * Called after track deletion to clean up stale covers from now-empty dirs.
   */
  private async cleanCoverIfDirEmpty(dir: string, writtenSizes: Set<number>): Promise<void> {
    try {
      const entries = await this.deps.fs.readdir(dir);
      const hasAudio = ALL_AUDIO_EXTENSIONS.some((ext) =>
        entries.some((e) => e.toLowerCase().endsWith(`.${ext.toLowerCase()}`)),
      );
      if (hasAudio) return; // directory still has audio files, keep cover.jpg

      const coverPath = `${dir}/cover.jpg`;
      if (
        (await this.deps.fs.exists(coverPath)) &&
        writtenSizes.has((await this.deps.fs.stat(coverPath)).size)
      ) {
        await this.deps.fs.unlink(coverPath);
        this.log.debug(`Removed cover.jpg from empty directory: ${scrubPath(dir)}`);
      }
    } catch {
      /* non-fatal */
    }
  }

  /**
   * Clean up cover.jpg companion files for tracks that were synced with companion mode
   * but are now being synced with embed or off mode.
   * AC-1: Removes cover.jpg from dirs when switching from companion to non-companion mode.
   * AC-4: Scoped to DB-tracked track directories only (no global filesystem walk).
   */
  private async cleanCoverFilesForNonCompanionMode(
    coverDirs: Map<string, Set<number>>,
  ): Promise<void> {
    for (const [dir, writtenSizes] of coverDirs) {
      const coverPath = `${dir}/cover.jpg`;
      try {
        const exists =
          (await this.deps.fs.exists(coverPath)) &&
          writtenSizes.has((await this.deps.fs.stat(coverPath)).size);
        if (exists) {
          await this.deps.fs.unlink(coverPath);
          this.log.debug(`Removed stale cover.jpg: ${scrubPath(coverPath)}`);
        }
      } catch {
        /* non-fatal */
      }
    }
  }

  /**
   * Strip embedded cover art from a track file when switching to companion mode.
   * Uses the converter's stripCoverArt method with ffprobe early exit.
   * AC-2: Strip embedded cover when switching from embed to companion mode.
   */
  private async stripCoverFromTrack(inputPath: string, outputPath: string): Promise<void> {
    try {
      const result = await this.deps.converter.stripCoverArt(inputPath, outputPath);
      if (result.success) {
        this.log.debug(`Cover strip operation completed for: ${scrubPath(inputPath)}`);
      } else {
        this.log.warn(`Failed to strip cover from ${scrubPath(inputPath)}: ${result.error}`);
      }
    } catch (err) {
      this.log.warn(`Cover strip error for ${scrubPath(inputPath)}: ${err}`);
    }
  }

  /**
   * Build TrackMetadata from a TrackInfo — only fields with values are set,
   * so FFmpeg only writes non-empty fields (doesn't clear existing tags).
   */
  private buildMetadata(track: TrackInfo): TrackMetadata {
    return {
      title: track.name,
      artist: track.artists?.join('; '),
      albumArtist:
        // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- Empty string must become undefined, not empty string
        track.albumArtist || undefined,
      album: track.album,
      year: track.year?.toString(),
      trackNumber: track.trackNumber !== undefined ? String(track.trackNumber) : undefined,
      discNumber: track.discNumber !== undefined ? String(track.discNumber) : undefined,
      genres: track.genres,
    };
  }

  /**
   * Fetch cover art for a track if the mode requires it.
   *
   * ORAIN-0749: fetch the **album** image first; if that 404s, fall back
   * to the **track** image. In libraries whose cover is a `cover.jpg`/
   * `folder.jpg` folder image the track itself has no image of its own,
   * so starting with the track would burn a 404 per track. Starting with
   * the album also fixes the long-standing bug where the first track's
   * (possibly missing) image dictated the entire album.
   *
   * Caching is keyed by `albumId` (or `trackId` when `albumId` is absent).
   * Concurrent callers for the same key share a single in-flight promise
   * so `COPY_CONCURRENCY` (6) tracks in one album still make at most two
   * HTTP requests (album, then track) total.
   *
   * Failed fetches are remembered in `coverArtFailedAlbums`, which lives
   * outside `coverArtCache` so the ORAIN-0740 `[track-failed]` line keeps
   * `hasImage = false` for a track in an album without art.
   *
   * Returns undefined when coverArtMode is 'off' or on error (non-blocking).
   */
  private getCoverArtBuffer(
    trackId: string,
    albumId: string | undefined,
    mode: CoverArtMode,
  ): Promise<Buffer | undefined> {
    if (mode === 'off') return Promise.resolve(undefined);

    const cacheKey = albumId ?? trackId;

    // Successful cache hit — fast path.
    const cached = this.coverArtCache.get(cacheKey);
    if (cached) return Promise.resolve(cached);

    // Already known to be missing: skip the HTTP round-trips. The warning
    // has already been logged once per (albumId|trackId).
    if (this.coverArtFailedAlbums.has(cacheKey)) {
      return Promise.resolve(undefined);
    }

    // Concurrent dedup: if another track in the same album is already
    // fetching, just wait on the same promise.
    const inFlight = this.coverArtInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const promise = this._fetchCoverArt(trackId, albumId);
    this.coverArtInFlight.set(cacheKey, promise);
    // Always drop the in-flight entry once settled, regardless of outcome;
    // the result lives on in `coverArtCache` or `coverArtFailedAlbums`.
    void promise.finally(() => {
      this.coverArtInFlight.delete(cacheKey);
    });
    return promise;
  }

  /**
   * Worker behind {@link getCoverArtBuffer}. Tries album first, falls back
   * to track. On success caches the buffer; on failure caches the albumId
   * in `coverArtFailedAlbums` and emits a single warning per album.
   */
  private async _fetchCoverArt(
    trackId: string,
    albumId: string | undefined,
  ): Promise<Buffer | undefined> {
    const cacheKey = albumId ?? trackId;

    // Build the candidate list: album first (when we have one), then track.
    const candidates: Array<{ id: string; kind: 'album' | 'track' }> = [];
    if (albumId) candidates.push({ id: albumId, kind: 'album' });
    candidates.push({ id: trackId, kind: 'track' });

    let lastError: unknown = undefined;
    for (const { id, kind } of candidates) {
      try {
        const buffer = await this.deps.api.getCoverArt(id);

        // Discard cover art exceeding 5MB to avoid embedding bloated images.
        // Continue with the next candidate instead of returning: an oversized
        // *album* cover shouldn't poison the failure cache for the track's
        // own (potentially well-sized) image, and the loop's bottom path
        // handles the "both oversized" case by caching the failure once.
        const MAX_COVER_SIZE = 5 * 1024 * 1024; // 5 MB
        if (buffer.length > MAX_COVER_SIZE) {
          this.progressEmitter.emit({
            phase: this.currentPhase,
            current: 0,
            total: 0,
            warning: 'cover_art_too_large',
          });
          this.log.warn(
            `Cover art for ${kind} ${id} exceeds 5 MB (${buffer.length} bytes) — discarding`,
          );
          continue;
        }

        this.coverArtCache.set(cacheKey, buffer);
        return buffer;
      } catch (err) {
        lastError = err;
        // 404 → try the next candidate. A non-404 error (timeout, 5xx,
        // network) breaks the loop instead of falling through to the
        // track endpoint: each `getCoverArt` may sit on a 30s Jellyfin
        // timeout, and under COPY_CONCURRENCY=6 a second timeout per
        // track would stall the whole sync. `lastError` retains the
        // first error so the warning below still names the actual cause.
        if (err instanceof ApiError && err.statusCode !== 404) {
          break;
        }
      }
    }

    // The loop exits without a cache hit in three cases:
    //  - a non-404 error broke the loop (timeout, 5xx, network)
    //  - every candidate returned a 404
    //  - every candidate returned an oversized buffer (no exception, no `lastError`)
    // In each case we cache the failure once and skip future fetches for this
    // key. The "not available" warning is suppressed when both candidates
    // were oversized — the per-attempt `cover_art_too_large` warning already
    // names the cause and the generic warning would only add noise.
    const allOversized = lastError === undefined;
    if (!allOversized) {
      this.coverArtFailCount++;
      if (this.coverArtFailCount === 1) {
        this.progressEmitter.emit({
          phase: this.currentPhase,
          current: 0,
          total: 0,
          warning: 'cover_art_unavailable',
        });
      }
      const status = lastError instanceof ApiError ? lastError.statusCode : 0;
      if (albumId) {
        this.log.warn(
          `Cover art not available for album ${albumId} (track ${trackId}): HTTP ${status}`,
        );
      } else {
        this.log.warn(`Cover art not available for track ${trackId}: HTTP ${status}`);
      }
    }
    this.coverArtFailedAlbums.add(cacheKey);
    return undefined;
  }

  /**
   * Write cover.jpg companion file to an album directory (once per directory).
   *
   * The directory is marked as processed only after a successful write:
   * if the write fails the next track in the same directory will retry
   * instead of silently being left without a cover.jpg. Today's sync
   * pipeline is sequential so the race doesn't materialise, but adding
   * before the await would silently break a future concurrent path.
   */
  private async writeCompanionCover(
    dir: string,
    coverBuffer: Buffer,
    trackId: string,
  ): Promise<void> {
    const sizeThisRun = this.coverOfThisRun.get(dir);
    if (this.processedCoverDirs.has(dir)) {
      if (sizeThisRun !== undefined) this.notePending(trackId, { cover: sizeThisRun });
      return;
    }
    try {
      const coverPath = `${dir}/cover.jpg`;
      // An existing cover.jpg is replaced only when a sync wrote it (a record
      // holds its size); otherwise it is the user's and stays.
      if (await this.deps.fs.exists(coverPath)) {
        const sizes = this.coverSizesByDir.get(normalizeOwnedPath(dir));
        if (!sizes?.has((await this.deps.fs.stat(coverPath)).size)) {
          this.processedCoverDirs.add(dir);
          this.log.debug(`Kept existing cover.jpg: ${scrubPath(dir)}/cover.jpg`);
          return;
        }
      }
      await this.writeViaTempName(
        coverPath,
        (tempOut) => this.deps.fs.writeFile(tempOut, coverBuffer),
        coverBuffer.length,
      );
      this.coverOfThisRun.set(dir, coverBuffer.length);
      this.notePending(trackId, { cover: coverBuffer.length });
      this.processedCoverDirs.add(dir);
      this.log.debug(`Companion cover written: ${scrubPath(dir)}/cover.jpg`);
    } catch (err) {
      this.log.warn(
        `Failed to write companion cover in ${scrubPath(dir)}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Process lyrics for a track based on the lyrics mode.
   * Returns 1 if lyrics were successfully added, 0 otherwise.
   */
  private async processLyrics(
    track: TrackInfo,
    outputPath: string,
    lyricsMode: LyricsMode,
  ): Promise<number> {
    if (lyricsMode === 'off') return 0;

    try {
      const lyrics = await this.deps.api.fetchLyrics(track.id);
      if (!lyrics) return 0;

      if (lyricsMode === 'lrc') {
        // Write LRC sidecar file alongside the audio
        const lrcPath = outputPath.replace(/\.[^.]+$/, '.lrc');
        // An existing .lrc is replaced only when a sync wrote it (a record holds
        // its size); otherwise it is the user's and stays.
        if (await this.deps.fs.exists(lrcPath)) {
          const rec =
            this.ownedRecordsCache?.get(normalizeOwnedPath(outputPath)) ??
            this.ownedByTrackId.get(track.id);
          const existingSize = (await this.deps.fs.stat(lrcPath)).size;
          if (rec?.lrcWrittenSize == null || rec.lrcWrittenSize !== existingSize) {
            this.log.debug(`Kept existing LRC: ${scrubPath(lrcPath)}`);
            return 0;
          }
        }
        const lrcBuffer = Buffer.from(lyrics, 'utf8');
        await this.writeViaTempName(
          lrcPath,
          (tempOut) => this.deps.fs.writeFile(tempOut, lrcBuffer),
          lrcBuffer.length,
        );
        this.notePending(track.id, { lrc: lrcBuffer.length });
        this.log.debug(`LRC file written: ${scrubPath(lrcPath)}`);
        return 1;
      }

      if (lyricsMode === 'embed') {
        // Embed lyrics into the audio file
        // For embed mode, strip LRC timestamps — plain text works with more players
        const plainTextLyrics = lyrics.replace(/^\[\d{2}:\d{2}\.\d{2}\]/gm, '').trim();
        const format = outputFormat(outputPath, track.format);
        const result = await this.deps.converter.embedLyrics?.(
          outputPath,
          outputPath,
          plainTextLyrics,
          format,
        );
        if (result?.success) {
          this.log.debug(`Lyrics embedded in: ${scrubPath(outputPath)}`);
          return 1;
        }
        if (result?.error) {
          this.log.warn(`Failed to embed lyrics in ${scrubPath(outputPath)}: ${result.error}`);
        }
        return 0;
      }

      return 0;
    } catch (error) {
      // Non-fatal: skip lyrics for this track
      const message = `Could not process lyrics for ${track.name}: ${error instanceof Error ? error.message : 'unknown error'}`;
      // Pre-10.9 servers may return 501/405/etc. — distinguish from 404 to make production errors visible
      if (error instanceof ApiError && error.statusCode === 404) {
        this.log.debug(message);
      } else {
        this.log.warn(message);
      }
      return 0;
    }
  }

  /**
   * Embed ReplayGain tags into a track file.
   * Non-blocking: skips silently if no ReplayGain data is available.
   */
  private async processReplayGain(track: TrackInfo, outputPath: string): Promise<void> {
    try {
      const replayGain = await this.deps.api.fetchReplayGain(track.id);
      if (!replayGain) return;

      const format = outputFormat(outputPath, track.format);
      const result = await this.deps.converter.embedReplayGain?.(
        outputPath,
        outputPath,
        replayGain,
        format,
      );
      if (result?.success) {
        this.log.debug(`ReplayGain embedded in: ${scrubPath(outputPath)}`);
      } else if (result?.error) {
        this.log.warn(`Failed to embed ReplayGain in ${scrubPath(outputPath)}: ${result.error}`);
      }
    } catch (error) {
      // Non-fatal: skip ReplayGain for this track
      this.log.debug(
        `Could not process ReplayGain for ${track.name}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }
  private async convertAndCopy(
    track: TrackInfo,
    outputPath: string,
    bitrate: '128k' | '192k' | '320k',
    embedMetadata: boolean,
    coverArtMode: CoverArtMode,
  ): Promise<void> {
    // ORAIN-0732 AC4: extension is appended only when track.format names a
    // recognised audio format from ALL_AUDIO_EXTENSIONS; unknown / unsafe /
    // empty values yield a bare temp path so FFmpeg falls back to content
    // sniffing. The membership check and `os.tmpdir()` placement live in
    // `buildConvertTempPath` (tested by temp-path.test.ts).
    //
    // ORAIN-0732 AC3: the temp file lives under os.tmpdir(), NEVER next to
    // `outputPath` (USB). Reasons: USB wear on FAT32/exFAT, crash leftovers
    // surfacing as broken tracks on the player, Windows MAX_PATH on FAT32,
    // and Snap confinement blocking writes under $HOME on removable-media.
    const tmpPath = buildConvertTempPath(track.format, Date.now());

    // ORAIN-0732 AC6 (cycle 2): wrap the download pipe and the conversion in
    // a single try/finally so the temp file is unlinked on EVERY exit path —
    // download failure, cancellation, conversion failure, or success. The
    // pipe previously lived outside the try block, so a stream error
    // (network, disk full, cancelled response) rejected the promise before
    // entering the try, leaking the partial temp file in os.tmpdir().
    try {
      // ORAIN-0739: download + retry + stall + size + body validation in
      // one shot. The returned `downloadContentType` / `downloadContentLength`
      // are needed by the diagnostic log (AC8). FFmpeg only runs if the
      // buffered body passed the fingerprint check (AC1).
      const downloadResult = await this._downloadWithValidation(track, tmpPath);
      const downloadContentType = downloadResult.contentType;
      const downloadContentLength = downloadResult.contentLength;

      // Check for cancellation after download stream is buffered, before expensive conversion.
      this.cancellation.throwIfCancelled();

      let metadata: TrackMetadata = {};
      if (embedMetadata) {
        // Read original file metadata and merge with Jellyfin fields — Jellyfin wins on conflicts
        const originalMeta = await this.deps.converter.readFileMetadata(tmpPath);
        const jellyfinMeta = this.buildMetadata(track);
        metadata = mergeMetadata(originalMeta, jellyfinMeta);
      }

      const embedCover =
        coverArtMode === 'embed'
          ? await this.getCoverArtBuffer(track.id, track.albumId, coverArtMode)
          : undefined;

      // Convert directly from the buffered temp file path — no read stream.
      // ORAIN-0732 AC1: FFmpeg receives -i file:<path> and can seek/sniff
      // the original format. The temp file is unlinked in the finally
      // block below.
      await this.writeViaTempName(outputPath, async (tempOut) => {
        const result = await this.deps.converter.convertStreamToMp3WithMeta(
          tmpPath,
          tempOut,
          bitrate,
          metadata,
          embedCover,
        );
        if (!result.success) {
          // ORAIN-0729 + ORAIN-0739 AC8: emit a diagnostic log line so the
          // next failure does not require asking the reporter what FFmpeg
          // received. The five AC1 fields are logged plus the three byte
          // counts (receivedBytes vs contentLength vs declaredSize) as
          // separate fields — this is the AC8 fix the 0.7.2 release was
          // shipping wrong.
          await this.logConversionFailureDiagnostic(
            track,
            tmpPath,
            downloadContentType,
            downloadContentLength,
            downloadResult.receivedBytes,
            downloadResult.declaredSize,
            result.error,
          );
          throw new Error(result.error ?? 'Conversion failed');
        }
      });
    } finally {
      await this.deps.fs.unlink(tmpPath).catch(() => {}); // always clean up temp
    }
  }

  /**
   * ORAIN-0729: log a diagnostic line when FFmpeg conversion fails so the
   * support flow can identify what FFmpeg received without asking the
   * reporter. Five fields, one log line:
   *   - format reported by Jellyfin (track.format)
   *   - extension from the server path (track.path)
   *   - Content-Type header of the download response
   *   - size in bytes (track.size, or measured temp-file size as fallback)
   *   - first 16 bytes of the buffered temp file, in hex
   *
   * ORAIN-0739 AC8: the prior release logged `size=track.size` and called
   * it the bytes FFmpeg received — but `track.size` is what Jellyfin
   * says about the original on-disk file, NOT what the proxy delivered.
   * Now we log three separate fields:
   *   - receivedBytes: bytes actually buffered into the temp file
   *   - contentLength: the Content-Length header value
   *   - declaredSize: track.size (Jellyfin's view of the original)
   * `size=…` is kept (now sourced from the temp file's stat, falling back
   * to track.size) so the existing log scrapers still find a token by
   * that name.
   *
   * Logging happens BEFORE the throw so the existing error envelope
   * (sync-failed popup) keeps its behaviour unchanged.
   */
  private async logConversionFailureDiagnostic(
    track: TrackInfo,
    tmpPath: string,
    downloadContentType: string | undefined,
    downloadContentLength: number | undefined,
    receivedBytes: number | undefined,
    declaredSize: number | undefined,
    ffmpegError: string | undefined,
  ): Promise<void> {
    let size: number | undefined = typeof track.size === 'number' ? track.size : undefined;
    let first16Hex = 'unavailable';
    try {
      const stat = await this.deps.fs.stat(tmpPath);
      // Prefer the measured temp-file size; fall back to track.size only
      // if stat somehow fails (it shouldn't for a file we just wrote).
      size = stat.size;
      // Best-effort: read the first 16 bytes of the temp file. If the file
      // is empty or unreadable, leave the placeholder so the log line is
      // still well-formed.
      const buf = await this.deps.fs.readFile(tmpPath);
      if (buf.length > 0) {
        first16Hex = buf.subarray(0, 16).toString('hex');
      }
    } catch {
      // Don't let a diagnostic read failure mask the original conversion
      // error. Fallbacks above keep the log line well-formed.
    }

    const extension = (() => {
      const path = track.path ?? '';
      const idx = path.lastIndexOf('.');
      return idx >= 0 ? path.slice(idx).toLowerCase() : '(none)';
    })();

    this.log.warn(
      `[ffmpeg-received] trackId=${track.id} format=${track.format} extension=${extension} ` +
        `contentType=${downloadContentType ?? '(none)'} ` +
        `receivedBytes=${receivedBytes ?? '(unknown)'} ` +
        `contentLength=${downloadContentLength ?? '(unknown)'} ` +
        `declaredSize=${declaredSize ?? '(unknown)'} ` +
        `size=${size ?? '(unknown)'} first16Hex=${first16Hex} ` +
        `ffmpegError=${ffmpegError ?? '(none)'}`,
    );
  }
}

/**
 * Create SyncCore instance
 */
export function createSyncCore(config: SyncConfig, deps?: Partial<SyncDependencies>): SyncCore {
  const core = new SyncCoreImpl(config, deps);

  return {
    sync: (input, onProgress) => core.sync(input, onProgress),
    cancel: () => core.cancel(),
    validateDestination: (path) => core.validateDestination(path),
    estimateSize: (itemIds, itemTypes, options) => core.estimateSize(itemIds, itemTypes, options),
    removeItems: (itemIds, itemTypes, destinationPath) =>
      core.removeItems(itemIds, itemTypes, destinationPath),
    findRemovedOnServer: (...args) => core.findRemovedOnServer(...args),
    testConnection: () => core.testConnection(),
    analyzeDiff: (...args) => core.analyzeDiff(...args),
  };
}

/**
 * Public interface for SyncCore
 */
export interface SyncCore {
  sync(input: SyncInput, onProgress?: ProgressCallback): Promise<SyncResult>;
  cancel(): void;
  validateDestination(path: string): Promise<DestinationValidation>;
  estimateSize(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    options?: {
      convertToMp3?: boolean;
      bitrate?: string;
      coverArtMode?: CoverArtMode;
      syncedIds?: Set<string>;
    },
  ): Promise<SizeEstimate>;
  removeItems(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    destinationPath: string,
  ): Promise<{ removed: number; errors: string[]; removedTrackIds: string[] }>;
  findRemovedOnServer(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    destinationPath: string,
    options?: { beforeSync?: boolean },
  ): Promise<RemovedOnServer<SyncedTrackRecord>>;
  testConnection(): Promise<{ success: boolean; error?: string }>;
  analyzeDiff(
    itemIds: string[],
    itemTypes: Map<string, ItemType>,
    destinationPath: string,
    options: {
      coverArtMode: CoverArtMode;
      bitrate: '128k' | '192k' | '320k';
      convertToMp3: boolean;
      id3TagVersion?: 'v2.4' | 'v2.3';
    },
    preloadedTracks?: Map<string, TrackInfo[]>,
    fs?: FileSystem,
    preloadedFailures?: FetchFailure[],
  ): Promise<SyncDiffResult>;
}

/**
 * Export factory for tests
 */
export function createTestSyncCore(config: SyncConfig, deps: SyncDependencies): SyncCore {
  return new SyncCoreImpl(config, deps);
}

// =============================================================================
// readHeaderBytes — streaming header reader for post-download body
// fingerprinting (ORAIN-0739 HIGH-2)
//
// AC6 lets the body cap reach 2 GiB. Reading the full body into heap
// for AC3's magic-byte check is unsafe: every successful download near
// the cap would OOM. `readHeaderBytes` opens a stream, accumulates
// chunks until `maxBytes` is reached or the stream ends, then closes
// the stream and returns the truncated buffer. It uses `FileSystem` so
// it can be tested with the mock fs without touching real disk.
// =============================================================================

/**
 * Read up to `maxBytes` from `path` via `FileSystem.createReadStream`.
 * Returns a buffer of length `min(actualFileSize, maxBytes)`. Stops
 * reading once enough bytes are accumulated — large files never load
 * the body into heap.
 *
 * Stream errors bubble up so the caller's existing error path
 * (catch → SyncPhaseError) handles them uniformly.
 *
 * ORAIN-0739 MEDIUM: when `'close'` fires before `'end'` or `'error'`
 * (rare Node Readable ordering when a producer destroys without
 * flushing), we reject instead of resolving an empty buffer. An empty
 * buffer would otherwise be misclassified as `phase: 'validation'` by
 * the downstream `validateAudioBody`, when the real fault was the
 * download stream itself (`phase: 'download'`).
 */
async function readHeaderBytes(fs: FileSystem, path: string, maxBytes: number): Promise<Buffer> {
  const stream = await fs.createReadStream(path);
  // `FileSystem.createReadStream` returns a `NodeJS.ReadableStream`.
  // For `'data'` event payloads (Buffer | string) and `destroy()` we
  // need the concrete `Readable` API. Cast at the boundary once so the
  // event handlers below are typed end-to-end.
  const readable = stream as NodeJS.ReadableStream & {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    on(event: 'end', listener: () => void): unknown;
    on(event: 'error', listener: (err: Error) => void): unknown;
    on(event: 'close', listener: () => void): unknown;
    removeAllListeners(event?: string): unknown;
    destroy(): unknown;
  };

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      readable.removeAllListeners('data');
      readable.removeAllListeners('end');
      readable.removeAllListeners('error');
      readable.removeAllListeners('close');
    };

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Best-effort destroy so the FD does not leak while the promise
      // settles. `destroy()` on an already-ended stream is a no-op.
      try {
        readable.destroy();
      } catch {
        // ignore — we are returning the buffered result regardless
      }
      fn();
    };

    readable.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      // If a single chunk exceeds maxBytes, slice it and stop.
      if (total + buf.length >= maxBytes) {
        const remaining = maxBytes - total;
        chunks.push(remaining > 0 ? buf.subarray(0, remaining) : Buffer.alloc(0));
        total = maxBytes;
        settle(() => resolve(Buffer.concat(chunks, total)));
        return;
      }
      chunks.push(buf);
      total += buf.length;
    });

    // ORAIN-0739 MEDIUM: track whether the stream emitted 'end' or
    // 'error' before 'close'. The normal order is end/close or
    // error/close. If 'close' fires first with neither of those having
    // happened (rare producer-destroy-without-flush case), the stream
    // did not deliver its content cleanly — reject so the caller
    // classifies it as a download fault rather than a validation
    // "empty body" error.
    let endedOrErrored = false;
    readable.on('end', () => {
      endedOrErrored = true;
      settle(() => resolve(Buffer.concat(chunks, total)));
    });

    readable.on('error', (err: Error) => {
      endedOrErrored = true;
      settle(() => reject(err));
    });

    // `'close'` fires after `'end'`/`'error'` on a normal stream, and is
    // also the last observable signal when the producer destroys
    // without flushing. If we never saw end/error first, the stream did
    // not deliver content cleanly — surface it as a download error.
    readable.on('close', () => {
      if (!endedOrErrored) {
        settle(() => reject(new Error('Stream closed before content was delivered')));
        return;
      }
      // Normal path: end/error already settled the promise. Nothing to
      // do here (settle is no-op when `settled` is true).
    });
  });
}

// ORAIN-0739 MEDIUM: a thin re-export so tests can exercise the
// `'close'`-without-`'end'` path with hand-crafted Readables. Production
// callers continue to call the module-private `readHeaderBytes`.
export const readHeaderBytesForTest = readHeaderBytes;

// ORAIN-0740 cycle 2 (HIGH): fallback SyncResult for the rare path where
// sync()'s try/catch itself throws (e.g. an error inside phaseManager.error)
// before any return statement runs. The finally block needs a SyncResult to
// hand to logSyncEnd; this gives it one with zero counters and the elapsed
// duration so the [sync-end] line is well-formed and the [sync-start]
// emitted earlier is paired.
export function buildFallbackFailureResult(startTime: number): SyncResult {
  return {
    success: false,
    tracksCopied: 0,
    tracksConverted: 0,
    tracksSkipped: 0,
    tracksRetagged: 0,
    tracksMoved: 0,
    tracksRemoved: 0,
    lyricsAdded: 0,
    tracksFailed: [],
    errors: [
      {
        trackName: '',
        message: 'Sync failed before producing a result; see preceding [track-failed] lines',
      },
    ],
    totalSizeBytes: 0,
    durationMs: Date.now() - startTime,
  };
}
