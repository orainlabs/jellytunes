-- Schema as left by src/main/database.ts at tag v0.7.3 (adds predates_marker and the sizes of the
-- written files), plus synthetic rows. Frozen on purpose: do not edit to follow the current schema.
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
  server_path     TEXT,
  server_root_path TEXT,
  synced_at       TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(device_id, track_id),
  FOREIGN KEY (device_id) REFERENCES devices(id)
);
CREATE INDEX IF NOT EXISTS idx_synced_tracks_device_item ON synced_tracks(device_id, item_id);

CREATE INDEX IF NOT EXISTS idx_sync_history_device ON sync_history(device_id);
ALTER TABLE synced_files ADD COLUMN item_name TEXT;
ALTER TABLE synced_files ADD COLUMN item_type TEXT;

ALTER TABLE synced_tracks ADD COLUMN lyrics_mode TEXT NOT NULL DEFAULT 'off';
ALTER TABLE synced_files ADD COLUMN predates_marker INTEGER NOT NULL DEFAULT 0;
ALTER TABLE synced_tracks ADD COLUMN written_size INTEGER;
ALTER TABLE synced_tracks ADD COLUMN lrc_written_size INTEGER;
ALTER TABLE synced_tracks ADD COLUMN cover_written_size INTEGER;

-- Synthetic rows (invented ids and paths, not anyone's data).
INSERT INTO devices (id, mount_point, name, last_sync_at) VALUES
  (1, '/media/usb-one', 'Player One', '2025-01-02 03:04:05'),
  (2, '/media/usb-two', NULL, NULL);
INSERT INTO sync_history (id, device_id, started_at, completed_at, tracks_synced, bytes_transferred, status) VALUES
  (1, 1, '2025-01-02 03:00:00', '2025-01-02 03:04:05', 12, 123456789, 'completed'),
  (2, 2, '2025-02-03 04:00:00', NULL, 0, 0, 'pending');
INSERT INTO synced_files (id, device_id, item_id, destination_path, file_size, synced_at, item_name, item_type) VALUES
  (1, 1, 'item-aaa', 'Artist One/Album One', 987654, '2025-01-02 03:01:00', 'Album One', 'album'),
  (2, 1, 'item-bbb', 'Artist Two/Album Two', NULL, '2025-01-02 03:02:00', NULL, NULL);


INSERT INTO synced_tracks (id, device_id, item_id, track_id, destination_path, file_size, metadata_hash, cover_art_mode, encoded_bitrate, server_path, server_root_path, synced_at, lyrics_mode) VALUES
  (1, 1, 'item-aaa', 'trk-001', 'Artist One/Album One/01 - First.flac', 31457280, 'hash-1', 'embed', NULL, '/music/Artist One/Album One/01 - First.flac', '/music', '2025-01-02 03:01:10', 'off'),
  (2, 1, 'item-aaa', 'trk-002', 'Artist One/Album One/02 - Second.mp3', 5242880, 'hash-2', 'companion', '192k', '/music/Artist One/Album One/02 - Second.flac', '/music', '2025-01-02 03:01:20', 'embed'),
  (3, 2, 'item-ccc', 'trk-003', 'Loose/track.mp3', NULL, NULL, 'embed', NULL, NULL, NULL, '2025-02-03 04:01:00', 'off');

UPDATE synced_tracks SET written_size = 31457301, lrc_written_size = 812 WHERE id = 1;
UPDATE synced_tracks SET written_size = 5242999, cover_written_size = 40960 WHERE id = 2;
