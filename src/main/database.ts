/**
 * SQLite database module for JellyTunes
 *
 * Tracks sync history and synced files per device.
 * Used for smart sync (show what's new vs. already synced) and history view.
 */

import { app } from 'electron';
import fs from 'fs';
import Database from 'better-sqlite3';
import path from 'path';
import log from 'electron-log';

let db: Database.Database | null = null;
/** Identity of the device at each path, as last read from its marker (#22). */
const bindings = new Map<string, string | null>();

export interface SyncHistoryEntry {
  id: number;
  deviceMountPoint: string;
  startedAt: string;
  completedAt: string | null;
  tracksSynced: number;
  bytesTransferred: number;
  status: 'success' | 'error' | 'cancelled';
}

export interface DeviceSyncInfo {
  lastSync: string | null;
  totalTracks: number;
  totalBytes: number;
  syncCount: number;
}

export interface SyncedItemInfo {
  id: string;
  name: string;
  type: 'artist' | 'album' | 'albumArtist' | 'playlist';
}

// ---------------------------------------------------------------------------
// SyncedTrackRecord — track-level sync tracking (Phase 1)
// ---------------------------------------------------------------------------

export interface SyncedTrackRecord {
  id: number;
  deviceId: number;
  itemId: string;
  trackId: string;
  destinationPath: string;
  fileSize: number | null;
  metadataHash: string | null;
  coverArtMode: string;
  /** Lyrics mode at time of sync ('lrc', 'embed', or 'off') */
  lyricsMode: string;
  encodedBitrate: string | null;
  /** ID3 tag version the MP3 was written with ('v2.4' or 'v2.3'). NULL for legacy records. */
  id3TagVersion: string | null;
  serverPath: string | null;
  serverRootPath: string | null;
  syncedAt: string;
  /** Size of the audio file as the last sync left it. null on rows from before this column. */
  writtenSize: number | null;
  /** Size of the sidecar .lrc a sync wrote for this track. null: none written (or unknown). */
  lrcWrittenSize: number | null;
  /** Size of the companion cover.jpg a sync wrote in this track's folder. null: none written. */
  coverWrittenSize: number | null;
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

export function initDatabase(): void {
  if (db) return;

  const dbPath = path.join(app.getPath('userData'), 'jellytunes.db');
  log.info(`Database: ${dbPath}`);

  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      mount_point TEXT UNIQUE NOT NULL,
      name        TEXT,
      last_sync_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sync_history (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id         INTEGER NOT NULL,
      started_at        TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at      TEXT,
      tracks_synced     INTEGER NOT NULL DEFAULT 0,
      bytes_transferred INTEGER NOT NULL DEFAULT 0,
      status            TEXT NOT NULL DEFAULT 'pending',
      FOREIGN KEY (device_id) REFERENCES devices(id)
    );

    CREATE TABLE IF NOT EXISTS synced_files (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id        INTEGER NOT NULL,
      item_id          TEXT NOT NULL,
      destination_path TEXT NOT NULL,
      file_size        INTEGER,
      synced_at        TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(device_id, item_id),
      FOREIGN KEY (device_id) REFERENCES devices(id)
    );

    CREATE TABLE IF NOT EXISTS synced_tracks (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id       INTEGER NOT NULL,
      item_id         TEXT NOT NULL,
      track_id        TEXT NOT NULL,
      destination_path TEXT NOT NULL,
      file_size       INTEGER,
      metadata_hash   TEXT,
      cover_art_mode  TEXT NOT NULL DEFAULT 'embed',
      encoded_bitrate TEXT,
      id3_tag_version TEXT,
      server_path     TEXT,
      server_root_path TEXT,
      synced_at       TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(device_id, track_id),
      FOREIGN KEY (device_id) REFERENCES devices(id)
    );
    CREATE INDEX IF NOT EXISTS idx_synced_tracks_device_item ON synced_tracks(device_id, item_id);
  `);

  // Index for device-based queries on sync_history (avoids full table scan as history grows)
  db.exec('CREATE INDEX IF NOT EXISTS idx_sync_history_device ON sync_history(device_id)');

  // Migrations: add columns if they don't exist (SQLite has no IF NOT EXISTS for ALTER TABLE)
  if (!columnExists(db, 'synced_files', 'item_name')) {
    db.exec('ALTER TABLE synced_files ADD COLUMN item_name TEXT');
  }
  if (!columnExists(db, 'synced_files', 'item_type')) {
    db.exec('ALTER TABLE synced_files ADD COLUMN item_type TEXT');
  }

  // Playlist files carry a marker since this column was added. Rows that exist
  // when it is added predate the marker and may vouch for an unmarked .m3u8;
  // every later row has 0. Runs once: the UPDATE sits inside the branch that
  // adds the column.
  if (!columnExists(db, 'synced_files', 'predates_marker')) {
    db.exec('ALTER TABLE synced_files ADD COLUMN predates_marker INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE synced_files SET predates_marker = 1');
  }

  // Migration: add server_root_path column if it doesn't exist (for stable path comparison)
  if (!columnExists(db, 'synced_tracks', 'server_root_path')) {
    db.exec('ALTER TABLE synced_tracks ADD COLUMN server_root_path TEXT');
  }

  // Migration: add lyrics_mode column for tracking lyrics sync mode per track
  if (!columnExists(db, 'synced_tracks', 'lyrics_mode')) {
    db.exec("ALTER TABLE synced_tracks ADD COLUMN lyrics_mode TEXT NOT NULL DEFAULT 'off'");
  }
  // Migration: track the ID3 version of MP3 outputs so switching between
  // modern (v2.4) and legacy (v2.3) tags re-tags already-synced tracks.
  // NULL means the column predates this setting; callers treat it as v2.4.
  if (!columnExists(db, 'synced_tracks', 'id3_tag_version')) {
    db.exec('ALTER TABLE synced_tracks ADD COLUMN id3_tag_version TEXT');
  }

  // Migration: sizes of the files a sync wrote, so a file the user changed or
  // replaced afterwards is never overwritten or deleted. Old rows keep NULL.
  for (const column of ['written_size', 'lrc_written_size', 'cover_written_size']) {
    if (!columnExists(db, 'synced_tracks', column)) {
      db.exec(`ALTER TABLE synced_tracks ADD COLUMN ${column} INTEGER`);
    }
  }

  // Migration: sync settings per destination. NULL means never chosen.
  for (const [column, type] of [
    ['convert_to_mp3', 'INTEGER'],
    ['bitrate', 'TEXT'],
    ['cover_art_mode', 'TEXT'],
    ['id3_tag_version', 'TEXT'],
  ]) {
    if (!columnExists(db, 'devices', column)) {
      db.exec(`ALTER TABLE devices ADD COLUMN ${column} ${type}`);
    }
  }

  addDeviceIdentity(db, dbPath);
  addCustomName(db);

  log.info('Database ready');
}

/**
 * `devices.uid`, and several devices on one mount point. SQLite cannot drop a
 * UNIQUE constraint, so the table is rebuilt, after a copy of the database.
 */
function addDeviceIdentity(database: Database.Database, dbPath: string): void {
  if (columnExists(database, 'devices', 'uid')) return;
  const count = () =>
    (database.prepare('SELECT COUNT(*) AS n FROM devices').get() as { n: number }).n;
  const before = count();
  if (before > 0) {
    const backup = `${dbPath}.bak-${app.getVersion()}`;
    if (!fs.existsSync(backup)) database.prepare('VACUUM INTO ?').run(backup);
  }

  const columns =
    'id, mount_point, name, last_sync_at, convert_to_mp3, bitrate, cover_art_mode, id3_tag_version';
  database.pragma('foreign_keys = OFF');
  try {
    database.transaction(() => {
      database.exec(`
        CREATE TABLE devices_new (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          mount_point     TEXT NOT NULL,
          name            TEXT,
          last_sync_at    TEXT,
          convert_to_mp3  INTEGER,
          bitrate         TEXT,
          cover_art_mode  TEXT,
          id3_tag_version TEXT,
          uid             TEXT UNIQUE
        );
        INSERT INTO devices_new (${columns}) SELECT ${columns} FROM devices;
        DROP TABLE devices;
        ALTER TABLE devices_new RENAME TO devices;
        CREATE INDEX idx_devices_mount_point ON devices(mount_point);
      `);
      if (database.prepare('PRAGMA foreign_key_check').all().length > 0 || count() !== before) {
        throw new Error('devices table rebuild does not match the original');
      }
    })();
  } finally {
    database.pragma('foreign_keys = ON');
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The name the user gave a device. `name` holds the volume label or the path. */
function addCustomName(database: Database.Database): void {
  if (!columnExists(database, 'devices', 'custom_name')) {
    database.exec('ALTER TABLE devices ADD COLUMN custom_name TEXT');
  }
}

/**
 * Checks whether a column exists in a given SQLite table using PRAGMA table_info.
 * Safer than try/catch around ALTER TABLE because it distinguishes "column missing"
 * from actual error conditions (disk full, corrupt schema, FK violations, etc.).
 */
export function columnExists(db: Database.Database, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}

function requireDb(): Database.Database {
  if (!db) throw new Error('Database not initialized — call initDatabase() first');
  return db;
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

/**
 * The row holding the state of what is at `mountPoint` now: the bound identity,
 * or the row of that path that belongs to no identified device.
 */
function findDevice(mountPoint: string): { id: number; last_sync_at: string | null } | undefined {
  const uid = bindings.get(mountPoint);
  const statement = requireDb().prepare(
    `SELECT id, last_sync_at FROM devices WHERE ${uid ? 'uid = ?' : 'mount_point = ? AND uid IS NULL'}`,
  );
  return statement.get(uid ?? mountPoint) as
    { id: number; last_sync_at: string | null } | undefined;
}

/**
 * Say which device is at `mountPoint` (null: not identified). A device last seen
 * on another path gets its records moved before anything can read them.
 */
export function bindDevice(
  mountPoint: string,
  uid: string | null,
  platform: NodeJS.Platform = process.platform,
): void {
  if (uid) moveRecords(uid, mountPoint, platform);
  bindings.set(mountPoint, uid);
}

function moveRecords(uid: string, mountPoint: string, platform: NodeJS.Platform): void {
  const database = requireDb();
  const device = database.prepare('SELECT id, mount_point FROM devices WHERE uid = ?').get(uid) as
    { id: number; mount_point: string } | undefined;
  if (!device || device.mount_point === mountPoint) return;

  const from = device.mount_point.replace(/[\\/]+$/, '');
  const to = mountPoint.replace(/[\\/]+$/, '');
  const comparable = (value: string) => {
    const slashed = value.replace(/\\/g, '/');
    return platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  const prefix = comparable(from);
  const tracks = database
    .prepare('SELECT id, destination_path AS path FROM synced_tracks WHERE device_id = ?')
    .all(device.id) as { id: number; path: string }[];
  const update = database.prepare('UPDATE synced_tracks SET destination_path = ? WHERE id = ?');

  database.transaction(() => {
    for (const track of tracks) {
      if (comparable(track.path).startsWith(`${prefix}/`)) {
        update.run(to + track.path.slice(from.length), track.id);
      }
    }
    database
      .prepare('UPDATE synced_files SET destination_path = ? WHERE device_id = ?')
      .run(mountPoint, device.id);
    database.prepare('UPDATE devices SET mount_point = ? WHERE id = ?').run(mountPoint, device.id);
  })();
}

export function isKnownDevice(uid: string): boolean {
  return requireDb().prepare('SELECT id FROM devices WHERE uid = ?').get(uid) !== undefined;
}

/**
 * The track records of the state saved for `mountPoint` that no identified
 * device has claimed; null when there is no such state.
 */
export function getUnclaimedRecords(
  mountPoint: string,
): { destinationPath: string; writtenSize: number | null }[] | null {
  const database = requireDb();
  const device = database
    .prepare('SELECT id FROM devices WHERE mount_point = ? AND uid IS NULL')
    .get(mountPoint) as { id: number } | undefined;
  if (!device) return null;
  return database
    .prepare(
      `SELECT destination_path AS destinationPath, written_size AS writtenSize
       FROM synced_tracks WHERE device_id = ?`,
    )
    .all(device.id) as { destinationPath: string; writtenSize: number | null }[];
}

/** Give that state to the device with this identity. */
export function claimDevice(mountPoint: string, uid: string): void {
  requireDb()
    .prepare('UPDATE devices SET uid = ? WHERE mount_point = ? AND uid IS NULL')
    .run(uid, mountPoint);
}

export interface KnownDevice {
  id: number;
  uid: string;
  customName: string | null;
  /** Volume label or folder name when it was last connected. */
  label: string;
  path: string;
  lastSyncAt: string | null;
}

/** Devices that carry an identity. State kept by path alone is not listed. */
export function listKnownDevices(): KnownDevice[] {
  return requireDb()
    .prepare(
      `SELECT id, uid, custom_name AS customName, name AS label, mount_point AS path,
              last_sync_at AS lastSyncAt
       FROM devices WHERE uid IS NOT NULL ORDER BY last_sync_at DESC, id`,
    )
    .all() as KnownDevice[];
}

/** An empty name goes back to the default. */
export function renameDevice(id: number, name: string): void {
  requireDb()
    .prepare('UPDATE devices SET custom_name = ? WHERE id = ?')
    .run(name.trim() || null, id);
}

export function setDeviceLabel(id: number, label: string): void {
  requireDb().prepare('UPDATE devices SET name = ? WHERE id = ?').run(label, id);
}

/** Drop what is recorded about a device. Nothing on the device itself changes. */
export function forgetDevice(id: number): void {
  const database = requireDb();
  database.transaction(() => {
    for (const table of ['synced_tracks', 'synced_files', 'sync_history']) {
      database.prepare(`DELETE FROM ${table} WHERE device_id = ?`).run(id);
    }
    database.prepare('DELETE FROM devices WHERE id = ?').run(id);
  })();
}

function insertDevice(mountPoint: string, name?: string): number {
  const result = requireDb()
    .prepare('INSERT INTO devices (mount_point, name, uid) VALUES (?, ?, ?)')
    .run(mountPoint, name ?? mountPoint, bindings.get(mountPoint) ?? null);
  return Number(result.lastInsertRowid);
}

function upsertDevice(mountPoint: string, name?: string): number {
  const database = requireDb();
  const existing = findDevice(mountPoint);

  if (existing) {
    database
      .prepare(
        "UPDATE devices SET last_sync_at = datetime('now'), name = COALESCE(?, name) WHERE id = ?",
      )
      .run(name ?? null, existing.id);
    return existing.id;
  }

  return insertDevice(mountPoint, name);
}

// ---------------------------------------------------------------------------
// Device settings
// ---------------------------------------------------------------------------

const BITRATES = ['128k', '192k', '320k'] as const;
const COVER_ART_MODES = ['embed', 'companion', 'off'] as const;
const ID3_TAG_VERSIONS = ['v2.4', 'v2.3'] as const;

export interface DeviceSettings {
  convertToMp3: boolean;
  bitrate: (typeof BITRATES)[number];
  coverArtMode: (typeof COVER_ART_MODES)[number];
  id3TagVersion: (typeof ID3_TAG_VERSIONS)[number];
}

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  return allowed.find((a) => a === value);
}

/** The value most tracks of a device were written with, newest first on a tie. */
function mostCommon(
  deviceId: number,
  column: 'encoded_bitrate' | 'cover_art_mode' | 'id3_tag_version',
): unknown {
  const row = requireDb()
    .prepare(
      `SELECT ${column} AS value FROM synced_tracks
       WHERE device_id = ? AND ${column} IS NOT NULL
       GROUP BY ${column} ORDER BY COUNT(*) DESC, MAX(synced_at) DESC LIMIT 1`,
    )
    .get(deviceId) as { value: string } | undefined;
  return row?.value;
}

/**
 * The settings of one destination: what was chosen for it, otherwise what its
 * synced tracks show, otherwise the app defaults. Never another destination's.
 */
export function getDeviceSettings(mountPoint: string): DeviceSettings {
  const found = findDevice(mountPoint);
  const device = requireDb()
    .prepare(
      `SELECT id, convert_to_mp3, bitrate, cover_art_mode, id3_tag_version
       FROM devices WHERE id = ?`,
    )
    .get(found?.id ?? -1) as
    | {
        id: number;
        convert_to_mp3: number | null;
        bitrate: string | null;
        cover_art_mode: string | null;
        id3_tag_version: string | null;
      }
    | undefined;

  // A bitrate is only recorded for converted tracks
  const recordedBitrate = device && oneOf(BITRATES, mostCommon(device.id, 'encoded_bitrate'));

  return {
    convertToMp3:
      typeof device?.convert_to_mp3 === 'number'
        ? device.convert_to_mp3 === 1
        : recordedBitrate !== undefined,
    bitrate: oneOf(BITRATES, device?.bitrate) ?? recordedBitrate ?? '192k',
    coverArtMode:
      oneOf(COVER_ART_MODES, device?.cover_art_mode) ??
      (device && oneOf(COVER_ART_MODES, mostCommon(device.id, 'cover_art_mode'))) ??
      'embed',
    id3TagVersion:
      oneOf(ID3_TAG_VERSIONS, device?.id3_tag_version) ??
      (device && oneOf(ID3_TAG_VERSIONS, mostCommon(device.id, 'id3_tag_version'))) ??
      'v2.4',
  };
}

/** Stores the given settings of a destination; unknown values are ignored. */
export function saveDeviceSettings(mountPoint: string, patch: Partial<DeviceSettings>): void {
  const database = requireDb();
  const deviceId = findDevice(mountPoint)?.id ?? insertDevice(mountPoint);
  database
    .prepare(
      `UPDATE devices SET
         convert_to_mp3 = COALESCE(?, convert_to_mp3),
         bitrate = COALESCE(?, bitrate),
         cover_art_mode = COALESCE(?, cover_art_mode),
         id3_tag_version = COALESCE(?, id3_tag_version)
       WHERE id = ?`,
    )
    .run(
      typeof patch.convertToMp3 === 'boolean' ? Number(patch.convertToMp3) : null,
      oneOf(BITRATES, patch.bitrate) ?? null,
      oneOf(COVER_ART_MODES, patch.coverArtMode) ?? null,
      oneOf(ID3_TAG_VERSIONS, patch.id3TagVersion) ?? null,
      deviceId,
    );
}

// ---------------------------------------------------------------------------
// Sync history
// ---------------------------------------------------------------------------

export function recordSyncCompleted(
  mountPoint: string,
  tracksSynced: number,
  bytesTransferred: number,
  status: 'success' | 'error' | 'cancelled',
  items: SyncedItemInfo[],
): void {
  const database = requireDb();
  const deviceId = upsertDevice(mountPoint);

  // Record aggregate history
  database
    .prepare(
      `
      INSERT INTO sync_history (device_id, completed_at, tracks_synced, bytes_transferred, status)
      VALUES (?, datetime('now'), ?, ?, ?)
    `,
    )
    .run(deviceId, tracksSynced, bytesTransferred, status);

  // Record individual synced files (upsert so we update synced_at and name/type on re-sync)
  if (items.length > 0 && status !== 'error') {
    const stmt = database.prepare(`
      INSERT INTO synced_files (device_id, item_id, destination_path, item_name, item_type, synced_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(device_id, item_id) DO UPDATE SET
        synced_at = excluded.synced_at,
        item_name = excluded.item_name,
        item_type = excluded.item_type
    `);
    const insertMany = database.transaction((infos: SyncedItemInfo[]) => {
      for (const info of infos) stmt.run(deviceId, info.id, mountPoint, info.name, info.type);
    });
    insertMany(items);
  }
}

export function getSyncedItemIds(mountPoint: string): Set<string> {
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return new Set();

  const rows = database
    .prepare('SELECT item_id FROM synced_files WHERE device_id = ?')
    .all(device.id) as { item_id: string }[];
  return new Set(rows.map((r) => r.item_id));
}

/** Items recorded before playlist files carried a marker (see the migration). */
export function getItemIdsPredatingPlaylistMarker(mountPoint: string): Set<string> {
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return new Set();
  const rows = database
    .prepare('SELECT item_id FROM synced_files WHERE device_id = ? AND predates_marker = 1')
    .all(device.id) as { item_id: string }[];
  return new Set(rows.map((r) => r.item_id));
}

export function getSyncedItems(mountPoint: string): SyncedItemInfo[] {
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return [];

  const rows = database
    .prepare('SELECT item_id, item_name, item_type FROM synced_files WHERE device_id = ?')
    .all(device.id) as { item_id: string; item_name: string | null; item_type: string | null }[];
  return rows.map((r) => ({
    id: r.item_id,
    name: r.item_name ?? r.item_id,
    type: (r.item_type ?? 'artist') as 'artist' | 'album' | 'albumArtist' | 'playlist',
  }));
}

export function getDeviceSyncInfo(mountPoint: string): DeviceSyncInfo {
  const database = requireDb();
  const device = findDevice(mountPoint);

  if (!device) return { lastSync: null, totalTracks: 0, totalBytes: 0, syncCount: 0 };

  const stats = database
    .prepare(
      `
      SELECT
        COUNT(*)          AS sync_count,
        SUM(tracks_synced)     AS total_tracks,
        SUM(bytes_transferred) AS total_bytes
      FROM sync_history
      WHERE device_id = ? AND status = 'success'
    `,
    )
    .get(device.id) as { sync_count: number; total_tracks: number; total_bytes: number };

  return {
    lastSync: device.last_sync_at,
    totalTracks: stats?.total_tracks ?? 0,
    totalBytes: stats?.total_bytes ?? 0,
    syncCount: stats?.sync_count ?? 0,
  };
}

export function getRecentSyncHistory(limit = 10): SyncHistoryEntry[] {
  const database = requireDb();
  return database
    .prepare(
      `
      SELECT
        sh.id,
        d.mount_point AS deviceMountPoint,
        sh.started_at AS startedAt,
        sh.completed_at AS completedAt,
        sh.tracks_synced AS tracksSynced,
        sh.bytes_transferred AS bytesTransferred,
        sh.status
      FROM sync_history sh
      JOIN devices d ON d.id = sh.device_id
      ORDER BY sh.started_at DESC
      LIMIT ?
    `,
    )
    .all(limit) as SyncHistoryEntry[];
}

/**
 * Drop the item rows (what the UI lists as synced) without touching the
 * per-track records, which stay until their file is gone.
 */
export function removeSyncedItemRows(mountPoint: string, itemIds: string[]): void {
  if (itemIds.length === 0) return;
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return;
  const stmt = database.prepare('DELETE FROM synced_files WHERE device_id = ? AND item_id = ?');
  database.transaction((ids: string[]) => {
    for (const id of ids) stmt.run(device.id, id);
  })(itemIds);
}

/**
 * Drop the records of tracks whose file is gone.
 */
export function removeSyncedTracks(mountPoint: string, trackIds: string[]): void {
  if (trackIds.length === 0) return;
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return;
  const stmt = database.prepare('DELETE FROM synced_tracks WHERE device_id = ? AND track_id = ?');
  database.transaction((ids: string[]) => {
    for (const id of ids) stmt.run(device.id, id);
  })(trackIds);
}

export function removeSyncedItems(mountPoint: string, itemIds: string[]): void {
  if (itemIds.length === 0) return;
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return;

  const stmtFiles = database.prepare(
    'DELETE FROM synced_files WHERE device_id = ? AND item_id = ?',
  );
  const stmtTracks = database.prepare(
    'DELETE FROM synced_tracks WHERE device_id = ? AND item_id = ?',
  );
  const deleteMany = database.transaction((ids: string[]) => {
    for (const id of ids) {
      stmtFiles.run(device.id, id);
      stmtTracks.run(device.id, id);
    }
  });
  deleteMany(itemIds);
}

export function clearDestinationRecords(mountPoint: string): void {
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return;
  database.transaction(() => {
    database.prepare('DELETE FROM synced_files WHERE device_id = ?').run(device.id);
    database.prepare('DELETE FROM synced_tracks WHERE device_id = ?').run(device.id);
    database.prepare('DELETE FROM sync_history WHERE device_id = ?').run(device.id);
    database.prepare('DELETE FROM devices WHERE id = ?').run(device.id);
  })();
}

// ---------------------------------------------------------------------------
// SyncedTracks — track-level sync tracking (Phase 1)
// ---------------------------------------------------------------------------

/**
 * Upsert a synced track record.
 * Updates existing record if (device_id, track_id) conflict.
 */
export function upsertSyncedTrack(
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
  writtenSize: number | null = null,
  id3TagVersion: string = 'v2.4',
): void {
  const database = requireDb();
  // Auto-register device if not yet in DB — must exist before we can insert tracks
  const deviceId = upsertDevice(mountPoint);

  database
    .prepare(
      `
      INSERT INTO synced_tracks (device_id, item_id, track_id, destination_path, file_size, metadata_hash, cover_art_mode, encoded_bitrate, server_path, server_root_path, lyrics_mode, written_size, id3_tag_version, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(device_id, track_id) DO UPDATE SET
        destination_path = excluded.destination_path,
        file_size = excluded.file_size,
        metadata_hash = excluded.metadata_hash,
        cover_art_mode = excluded.cover_art_mode,
        encoded_bitrate = excluded.encoded_bitrate,
        server_path = excluded.server_path,
        server_root_path = excluded.server_root_path,
        lyrics_mode = excluded.lyrics_mode,
        written_size = COALESCE(excluded.written_size, written_size),
        id3_tag_version = excluded.id3_tag_version,
        synced_at = datetime('now')
    `,
    )
    .run(
      deviceId,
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

export interface SyncedTrackSizes {
  /** undefined leaves the column as it is; null clears it. */
  writtenSize?: number | null;
  lrcWrittenSize?: number | null;
  coverWrittenSize?: number | null;
}

/**
 * Record the size of what a sync wrote for a track (audio, .lrc, cover.jpg).
 * Only the keys given are changed.
 */
export function updateSyncedTrackSizes(
  mountPoint: string,
  trackId: string,
  sizes: SyncedTrackSizes,
): void {
  const columns: [string, number | null][] = [];
  if (sizes.writtenSize !== undefined) columns.push(['written_size', sizes.writtenSize]);
  if (sizes.lrcWrittenSize !== undefined) columns.push(['lrc_written_size', sizes.lrcWrittenSize]);
  if (sizes.coverWrittenSize !== undefined) {
    columns.push(['cover_written_size', sizes.coverWrittenSize]);
  }
  if (columns.length === 0) return;
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return;
  database
    .prepare(
      `UPDATE synced_tracks SET ${columns.map(([c]) => `${c} = ?`).join(', ')}
       WHERE device_id = ? AND track_id = ?`,
    )
    .run(...columns.map(([, v]) => v), device.id, trackId);
}

/**
 * Get all synced track records for a device.
 */
export function getSyncedTracksForDevice(mountPoint: string): SyncedTrackRecord[] {
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return [];

  const rows = database
    .prepare(
      `
      SELECT id, device_id AS deviceId, item_id AS itemId, track_id AS trackId,
             destination_path AS destinationPath, file_size AS fileSize,
             metadata_hash AS metadataHash, cover_art_mode AS coverArtMode,
             lyrics_mode AS lyricsMode,
             id3_tag_version AS id3TagVersion,
             encoded_bitrate AS encodedBitrate, server_path AS serverPath,
             server_root_path AS serverRootPath, synced_at AS syncedAt,
             written_size AS writtenSize, lrc_written_size AS lrcWrittenSize,
             cover_written_size AS coverWrittenSize
      FROM synced_tracks
      WHERE device_id = ?
    `,
    )
    .all(device.id) as SyncedTrackRecord[];
  return rows;
}

/**
 * Get synced track records for a specific item on a device.
 */
export function getSyncedTracksForItem(mountPoint: string, itemId: string): SyncedTrackRecord[] {
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return [];

  return database
    .prepare(
      `
      SELECT id, device_id AS deviceId, item_id AS itemId, track_id AS trackId,
             destination_path AS destinationPath, file_size AS fileSize,
             metadata_hash AS metadataHash, cover_art_mode AS coverArtMode,
             lyrics_mode AS lyricsMode,
             id3_tag_version AS id3TagVersion,
             encoded_bitrate AS encodedBitrate, server_path AS serverPath,
             server_root_path AS serverRootPath, synced_at AS syncedAt,
             written_size AS writtenSize, lrc_written_size AS lrcWrittenSize,
             cover_written_size AS coverWrittenSize
      FROM synced_tracks
      WHERE device_id = ? AND item_id = ?
    `,
    )
    .all(device.id, itemId) as SyncedTrackRecord[];
}

/**
 * Remove all synced track records for an item on a device.
 */
export function removeSyncedTracksForItem(mountPoint: string, itemId: string): void {
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return;

  database
    .prepare('DELETE FROM synced_tracks WHERE device_id = ? AND item_id = ?')
    .run(device.id, itemId);
}

/**
 * Remove a single synced track record.
 */
export function removeSyncedTrack(mountPoint: string, trackId: string): void {
  const database = requireDb();
  const device = findDevice(mountPoint);
  if (!device) return;

  database
    .prepare('DELETE FROM synced_tracks WHERE device_id = ? AND track_id = ?')
    .run(device.id, trackId);
}

export function closeDatabase(): void {
  db?.close();
  db = null;
}
