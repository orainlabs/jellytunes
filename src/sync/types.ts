/**
 * JellyTunes Sync Module - Type Definitions
 *
 * Core interfaces for the synchronization module.
 * These types define the public API contract.
 */

// =============================================================================
// CONFIGURATION
// =============================================================================

/**
 * Required configuration to connect to Jellyfin server
 */
export interface SyncConfig {
  /** Jellyfin server URL (e.g., 'https://jellyfin.example.com') */
  serverUrl: string;
  /** Jellyfin API key with appropriate permissions */
  apiKey: string;
  /** User ID for library access */
  userId: string;
  /** Server root path to strip from track paths (e.g., '/mediamusic/lib/lib/') */
  serverRootPath?: string;
}

/**
 * Validation result for SyncConfig
 */
export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
  warnings?: string[];
}

// =============================================================================
// INPUT / OUTPUT
// =============================================================================

/**
 * Item type classification for sync operations
 */
export type ItemType = 'artist' | 'album' | 'playlist' | 'albumArtist' | 'genre';

/**
 * Input for sync operation
 */
export interface SyncInput {
  /** IDs of items to sync (artists, albums, or playlists) */
  itemIds: string[];
  /** Map of item ID to its type for efficient lookup */
  itemTypes: Map<string, ItemType>;
  /** Destination path for synced files */
  destinationPath: string;
  /** Optional conversion settings */
  options?: SyncOptions;
  /**
   * Track ids the user saw as removed on the server and accepted. A file is
   * deleted only if its id is here and the sync still finds it gone.
   */
  confirmedRemovals?: string[];
  /**
   * ORAIN-0740: correlation id emitted in `[sync-start]` and `[track-failed]`
   * log lines. Optional — SyncCore generates a random 8-char id when omitted
   * (matches the main-process pattern). Callers that already minted an id
   * (e.g. index.ts to correlate renderer progress with main.log) can pass it
   * through so the same id appears in both places.
   */
  syncId?: string;
  /**
   * ORAIN-0740 AC1: app version stamped into the `[sync-start]` line so support
   * can match a log entry against the binary that produced it. Defaults to
   * `'unknown'` when omitted (e.g. in tests).
   */
  appVersion?: string;
  /**
   * ORAIN-0740 AC1: detected destination filesystem (`exfat`, `apfs`, etc.).
   * Defaults to `'unknown'` when omitted. SyncCore does NOT re-detect; the
   * caller (index.ts) is the layer that knows about the OS volume API.
   * Wide `string` because `detectFilesystem` returns `Promise<string>`;
   * values are constrained to FilesystemType union members at runtime.
   */
  destinationFilesystem?: string;
}

/**
 * Destination filesystem type — used to apply compatibility sanitization
 */
export type FilesystemType = 'fat32' | 'exfat' | 'ntfs' | 'apfs' | 'hfs+' | 'ext4' | 'unknown';

/**
 * Cover art handling mode
 */
export type CoverArtMode = 'embed' | 'companion' | 'off';

/**
 * Lyrics sync mode
 */
export type LyricsMode = 'lrc' | 'embed' | 'off';

/**
 * ID3 tag version written into MP3 output.
 *
 * 'v2.4' is FFmpeg's default and what modern players expect. 'v2.3' is for
 * older players that cannot read ID3v2.4 at all (for example the Sony
 * NWZ-B183F, which ignores v2.4 and falls back to ID3v1 or the filename).
 */
export type Id3TagVersion = 'v2.4' | 'v2.3';

/** All valid ID3 tag versions (for iteration) */
export const Id3TagVersions: Id3TagVersion[] = ['v2.4', 'v2.3'];

/**
 * All valid lyrics modes (for iteration)
 */
export const LyricsModes: LyricsMode[] = ['lrc', 'embed', 'off'];

/**
 * Optional sync behavior settings
 */
export interface SyncOptions {
  /** Convert FLAC to MP3 during sync */
  convertToMp3?: boolean;
  /** MP3 bitrate for conversion (ignored if convertToMp3 is false) */
  bitrate?: '128k' | '192k' | '320k';
  /** Skip existing files with same size */
  skipExisting?: boolean;
  /** Preserve folder structure (e.g., Artist/Album/Track) */
  preserveStructure?: boolean;
  /** Destination filesystem — enables compatibility sanitization for FAT32/exFAT/NTFS */
  filesystemType?: FilesystemType;
  /**
   * Target platform — injected so the path sanitizer can run on win32 even
   * when the detected filesystem is `'unknown'`. Defaults to `process.platform`.
   * ORAIN-0725: Win11 24H2+ removed the pre-24H2 Windows volume binary,
   * so filesystem detection can return
   * `'unknown'` while the destination is still a Windows volume that forbids
   * `<>:"/\|?*`. The sanitizer must therefore gate on platform, not just
   * filesystem.
   */
  platform?: NodeJS.Platform;
  /** Embed metadata from Jellyfin (default: true) */
  embedMetadata?: boolean;
  /** Cover art mode (default: 'embed') */
  coverArtMode?: CoverArtMode;
  /** Lyrics sync mode (default: 'off') */
  lyricsMode?: LyricsMode;
  /**
   * ID3 tag version for MP3 output (default: 'v2.4').
   * 'v2.3' is the legacy-compatible mode for players that ignore ID3v2.4.
   * Applies to every MP3 JellyTunes writes: converted tracks, copied MP3s
   * that get re-tagged, and the lyrics/ReplayGain follow-up passes.
   */
  id3TagVersion?: Id3TagVersion;
}

/**
 * Metadata fields to write to audio files via FFmpeg.
 * Jellyfin takes priority in all fields; missing fields are skipped (not cleared).
 */
export interface TrackMetadata {
  title?: string;
  artist?: string;
  albumArtist?: string;
  album?: string;
  year?: string;
  trackNumber?: string;
  discNumber?: string;
  genres?: string[];
  /** Additional fields preserved from original file (not from Jellyfin) */
  composer?: string;
  isrc?: string;
  copyright?: string;
  comment?: string;
}

/**
 * Individual track information for sync
 */
export interface TrackInfo {
  /** Jellyfin track ID */
  id: string;
  /** Track name */
  name: string;
  /** Album name */
  album?: string;
  /** Artist name(s) */
  artists?: string[];
  /** Album artist */
  albumArtist?: string;
  /** Production year */
  year?: number;
  /** Genre(s) */
  genres?: string[];
  /** Album ID on Jellyfin server (used for cover art caching) */
  albumId?: string;
  /** Parent item ID this track belongs to (artist/album/playlist) — set by getTracksForItems */
  parentItemId?: string;
  /** File path on Jellyfin server */
  path: string;
  /** Audio format (mp3, flac, m4a, etc.) */
  format: string;
  /** File size in bytes */
  size?: number;
  /** Bitrate in bits per second (e.g. 320000 for 320 kbps), as reported by Jellyfin */
  bitrate?: number;
  /** Track number */
  trackNumber?: number;
  /** Disc number */
  discNumber?: number;
  /** Track duration in seconds (parsed from RunTimeTicks) */
  durationSeconds?: number;
}

// =============================================================================
// PROGRESS & EVENTS
// =============================================================================

/**
 * Sync phase enumeration
 */
export type SyncPhase =
  'fetching' | 'copying' | 'converting' | 'validating' | 'complete' | 'cancelled' | 'error';

/**
 * Per-track phase — a strict subset of SyncPhase used for SyncError.phase
 * tagging (ORAIN-0739). Different from the lifecycle SyncPhase because a
 * track error only ever happens inside a stable operation phase, never
 * in 'fetching' / 'complete' / 'cancelled' / 'error' which are wrapper
 * states, not track-level work. This split between lifecycle and
 * per-track phases was intentional — keeping them separate is a way to
 * document "you can't fail a track in 'complete'".
 *
 * ORAIN-0740 cycle 2 (LOW): previously re-declared inline as a literal
 * union inside `SyncError.phase`. That duplicated the source of truth
 * and made it easy to drift when a new track-level phase is added
 * (e.g. ORAIN-0739 added 'conversion' twice in different casts). The
 * named alias `TrackFailurePhase` keeps the literal-union shape while
 * naming it once, and `SyncError['phase']` reuses it via union with
 * 'unknown' for "we don't know which phase this error came from".
 */
export type TrackFailurePhase = 'download' | 'validation' | 'conversion' | 'tagging' | 'write';

/**
 * Progress event data
 */
export interface SyncProgress {
  /** Current phase of sync operation */
  phase: SyncPhase;
  /** Current item number (1-indexed) */
  current: number;
  /** Total items to process */
  total: number;
  /** Currently processing track name */
  currentTrack?: string;
  /** Bytes processed so far */
  bytesProcessed?: number;
  /** Total bytes to process */
  totalBytes?: number;
  /** Error message if phase is 'error' */
  errorMessage?: string;
  /** Non-blocking warning message (e.g. cover art unavailable) */
  warning?: string;
}

/**
 * Progress callback function type
 */
export type ProgressCallback = (progress: SyncProgress) => void;

// =============================================================================
// RESULT
// =============================================================================

/**
 * Structured error from a sync operation. ORAIN-0734: previously a flat
 * `string[]`, now carries the originating track name (when known) so the
 * renderer can show a per-track list with full scroll instead of an
 * arbitrary "+N more" cut-off. `phase` is reserved for ORAIN-0739 to fill
 * in with its taxonomy without breaking the contract again — when missing
 * the renderer just shows `message`.
 */
export interface SyncError {
  /** Track name (e.g. file basename without extension). Empty for global sync failures. */
  trackName: string;
  /** Human-readable error message (e.g. FFmpeg stderr tail, "Permission denied"). */
  message: string;
  /** Optional sync phase (download | validation | conversion | tagging | write). ORAIN-0739.
   *  ORAIN-0740 cycle 2 (LOW): previously the inline union
   *  `'download' | 'validation' | 'conversion' | 'tagging' | 'write'`
   *  duplicated `TrackFailurePhase`. Now declared once and referenced
   *  here so a future phase addition updates every call site at once. */
  phase?: TrackFailurePhase;
}

/**
 * Sync operation result
 */
export interface SyncResult {
  /** Whether sync completed successfully */
  success: boolean;
  /** Number of tracks successfully copied/converted */
  tracksCopied: number;
  /** ORAIN-0740 cycle 2 (AC2): number of tracks that passed through the
   * FFmpeg conversion path (convertToMp3 && needsConversion). Distinct
   * from `tracksCopied`, which counts every track that ended up on the
   * destination regardless of conversion. Without this counter, support
   * cannot tell a sync that copied 100 MP3 originals from one that
   * transcoded 100 FLAC originals to MP3. */
  tracksConverted: number;
  /** Number of tracks skipped (already up-to-date on device) */
  tracksSkipped: number;
  /** Tracks left alone because a file of the user's was already in their place. */
  tracksKeptExisting?: number;
  /** Tracks whose file name was shortened because the destination path is very long. */
  tracksShortened?: number;
  /** Playlist files left alone because they are not ours. */
  playlistsKeptExisting?: number;
  /** Number of tracks re-tagged (metadata-only update, no re-download) */
  tracksRetagged: number;
  /** Number of tracks moved/renamed (album rename detected) */
  tracksMoved: number;
  /** Number of orphaned tracks removed from device */
  tracksRemoved: number;
  /** Number of tracks that received lyrics successfully */
  lyricsAdded: number;
  /** Track IDs that failed to sync */
  tracksFailed: string[];
  /** Structured sync errors (ORAIN-0734). */
  errors: SyncError[];
  /** Total size of files synced (bytes) */
  totalSizeBytes: number;
  /** Duration in milliseconds */
  durationMs: number;
  /** Whether sync was cancelled by user */
  cancelled?: boolean;
}

/**
 * Size estimation result
 */
export interface SizeEstimate {
  /** Total size in bytes (synced + new) */
  totalBytes: number;
  /** Number of tracks */
  trackCount: number;
  /** Breakdown by format */
  formatBreakdown: Map<string, number>;
  /** Breakdown by item type */
  typeBreakdown: Map<ItemType, number>;
  /** Size of tracks already synced on device */
  syncedMusicBytes: number;
  /** Size of tracks not yet synced */
  newMusicBytes: number;
}

// =============================================================================
// VALIDATION
// =============================================================================

/**
 * Destination path validation result
 */
export interface DestinationValidation {
  /** Path is valid for writing */
  valid: boolean;
  /** Path exists */
  exists: boolean;
  /** Path is writable */
  writable: boolean;
  /** Available disk space in bytes */
  freeSpace?: number;
  /** Error messages if invalid */
  errors: string[];
}

// =============================================================================
// INTERNAL TYPES (for testing)
// =============================================================================

/**
 * Jellyfin API response for a track item
 * @internal
 */
export interface JellyfinTrackItem {
  Id: string;
  Name: string;
  Album?: string;
  AlbumName?: string;
  AlbumArtist?: string;
  Artists?: string[];
  Genres?: string[];
  AlbumId?: string;
  Path?: string;
  RunTimeTicks?: number;
  MediaSources?: Array<{
    Path: string;
    Container?: string;
    Size?: number;
    Bitrate?: number;
  }>;
  IndexNumber?: number;
  ParentIndexNumber?: number;
}

/**
 * Jellyfin API response for an album
 * @internal
 */
export interface JellyfinAlbumItem {
  Id: string;
  Name: string;
  ProductionYear?: number;
}

/**
 * Jellyfin API response for a playlist
 * @internal
 */
export interface JellyfinPlaylistItem {
  Id: string;
  Name: string;
  ChildCount?: number;
}

// =============================================================================
// LOGGING
// =============================================================================

/**
 * Minimal logger interface for the sync module.
 * Injected as an optional dependency so the module stays testable without electron-log.
 *
 * ORAIN-0740: `trackFailed` is the channel for one [track-failed] line per
 * failed track. Required (not optional) — making it required forces every
 * caller (production + tests) to wire it; previously the optional chain
 * `this.log.trackFailed?.(...)` silently dropped all [track-failed] lines
 * in production because the seven `logger:` blocks in src/main/index.ts
 * never defined it. The tests passed only because their capturing helpers
 * happened to define it.
 */
export interface SyncLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
  debug: (msg: string) => void;
  trackFailed: (msg: string) => void;
}

/**
 * Fetch result for tracks from various item types
 * @internal
 */
export interface FetchedTracks {
  tracks: TrackInfo[];
  sourceItemId: string;
  sourceItemType: ItemType;
  errors: string[];
}

// =============================================================================
// DIFF ENGINE (Phase 2)
// =============================================================================

/**
 * Types of changes detected during diff analysis.
 */
export type TrackChangeType =
  | 'new'
  | 'metadata_changed'
  | 'cover_art_changed'
  | 'bitrate_changed'
  | 'id3_tag_changed'
  | 'removed'
  | 'path_changed'
  | 'unchanged';

/**
 * Individual track change record.
 */
export interface TrackChange {
  trackId: string;
  trackName: string;
  changeType: TrackChangeType;
  details?: string;
}

/**
 * Diff result for a single item (artist/album/playlist).
 */
export interface ItemDiff {
  itemId: string;
  itemName: string;
  itemType: ItemType;
  changes: TrackChange[];
  summary: {
    new: number;
    metadataChanged: number;
    removed: number;
    pathChanged: number;
    unchanged: number;
  };
  /** For artist items: per-album breakdown of which albums have changes */
  subItems?: Array<{
    itemId: string;
    summary: { newTracks: number; metadataChanged: number; pathChanged: number };
  }>;
}

/** A selected item whose tracks could not be fetched from the server. */
export interface FetchFailure {
  itemId: string;
  error: string;
}

/**
 * Complete diff analysis result for a sync operation.
 */
export interface SyncDiffResult {
  items: ItemDiff[];
  totals: {
    newTracks: number;
    metadataChanged: number;
    removed: number;
    pathChanged: number;
    unchanged: number;
  };
  /** Item-level errors encountered during diff (e.g. API failures) */
  itemErrors?: { itemId: string; itemName: string; error: string }[];
}

// =============================================================================
// REPLAYGAIN
// =============================================================================

/**
 * ReplayGain normalization data for a single track.
 * Values come from Jellyfin's audio analysis when enabled.
 */
export interface ReplayGainData {
  /** Track gain in dB (e.g. "-6.0 dB"). Players apply this to normalize loudness. */
  trackGain: string;
  /** Peak amplitude as a ratio (0–1). Players use this to prevent clipping. */
  trackPeak: string;
}

/** Synced tracks that the server no longer has. */
export interface RemovedOnServer<R> {
  /** Their server folder still has tracks: a rename or a single deletion. */
  gone: R[];
  /** Nothing came back from the folder: it may only be offline. */
  held: { folder: string; records: R[] }[];
}
