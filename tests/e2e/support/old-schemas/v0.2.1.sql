-- Schema as left by src/main/database.ts at tag v0.2.1 (base tables, then its two ALTERs),
-- plus synthetic rows. Frozen on purpose: do not edit to follow the current schema.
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

CREATE INDEX IF NOT EXISTS idx_sync_history_device ON sync_history(device_id);
ALTER TABLE synced_files ADD COLUMN item_name TEXT;
ALTER TABLE synced_files ADD COLUMN item_type TEXT;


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

