// @vitest-environment node
// Runs the real migrations and SQL. better-sqlite3 is built for Electron, so a
// thin node:sqlite adapter stands in for it.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Vite's resolver does not know node:sqlite, so it is asked from Node itself
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

const userData = vi.hoisted(() => ({ path: '' }));
// Windows cannot delete a database file that is still open
const openDatabases = vi.hoisted(() => [] as { close: () => void }[]);

vi.mock('electron', () => ({ app: { getPath: () => userData.path, getVersion: () => '9.9.9' } }));

vi.mock('better-sqlite3', () => {
  const sqlite = process.getBuiltinModule('node:sqlite');
  return {
    default: class {
      private db: InstanceType<typeof sqlite.DatabaseSync>;
      constructor(file: string) {
        this.db = new sqlite.DatabaseSync(file);
        openDatabases.push(this.db);
      }
      exec(sql: string) {
        this.db.exec(sql);
      }
      pragma(statement: string) {
        this.db.exec(`PRAGMA ${statement}`);
      }
      prepare(sql: string) {
        return this.db.prepare(sql);
      }
      transaction(fn: (...args: unknown[]) => unknown) {
        return (...args: unknown[]) => fn(...args);
      }
    },
  };
});

const DEFAULTS = {
  convertToMp3: false,
  bitrate: '192k',
  coverArtMode: 'embed',
  id3TagVersion: 'v2.4',
};

const open = async () => {
  vi.resetModules();
  const database = await import('./database');
  database.initDatabase();
  return database;
};

const fromOldDatabase = (extraSql = '') => {
  const raw = new DatabaseSync(path.join(userData.path, 'jellytunes.db'));
  raw.exec(readFileSync('tests/e2e/support/old-schemas/v0.7.3.sql', 'utf-8') + extraSql);
  raw.close();
};

const track = (device: number, id: string, bitrate: string | null, cover: string, id3: string) =>
  `INSERT INTO synced_tracks (device_id, item_id, track_id, destination_path, cover_art_mode, encoded_bitrate, id3_tag_version)
   VALUES (${device}, 'i', '${id}', '${id}.mp3', '${cover}', ${bitrate ? `'${bitrate}'` : 'NULL'}, '${id3}');`;

beforeEach(() => {
  userData.path = mkdtempSync(path.join(os.tmpdir(), 'jt-settings-'));
});
afterEach(() => {
  for (const database of openDatabases.splice(0)) database.close();
  rmSync(userData.path, { recursive: true, force: true });
});

describe('device settings', () => {
  it('gives an unknown destination the app defaults', async () => {
    const db = await open();
    expect(db.getDeviceSettings('/mnt/new')).toEqual(DEFAULTS);
  });

  it('keeps what was saved across a restart, per destination', async () => {
    const first = await open();
    first.saveDeviceSettings('/mnt/a', { convertToMp3: true, bitrate: '320k' });
    first.saveDeviceSettings('/mnt/a', { coverArtMode: 'off', id3TagVersion: 'v2.3' });

    const second = await open();
    expect(second.getDeviceSettings('/mnt/a')).toEqual({
      convertToMp3: true,
      bitrate: '320k',
      coverArtMode: 'off',
      id3TagVersion: 'v2.3',
    });
    expect(second.getDeviceSettings('/mnt/b')).toEqual(DEFAULTS);
  });

  it('does not count saving a setting as a sync', async () => {
    const db = await open();
    db.saveDeviceSettings('/mnt/a', { convertToMp3: true });
    expect(db.getDeviceSyncInfo('/mnt/a')).toMatchObject({ lastSync: null, syncCount: 0 });
  });

  it('adds the columns to a 0.7.3 database and reads the settings off its records', async () => {
    fromOldDatabase();
    const db = await open();
    // usb-one holds one original FLAC, one 192k MP3 with a companion cover
    expect(db.getDeviceSettings('/media/usb-one')).toMatchObject({
      convertToMp3: true,
      bitrate: '192k',
      id3TagVersion: 'v2.4',
    });
    expect(db.getDeviceSettings('/media/usb-two')).toEqual(DEFAULTS);

    db.saveDeviceSettings('/media/usb-one', { convertToMp3: false });
    expect(db.getDeviceSettings('/media/usb-one').convertToMp3).toBe(false);
    expect(db.getDeviceSyncInfo('/media/usb-one').lastSync).toBe('2025-01-02 03:04:05');
  });

  it('infers the most common value among the records', async () => {
    const db = await open();
    db.saveDeviceSettings('/mnt/a', {});
    const raw = new DatabaseSync(path.join(userData.path, 'jellytunes.db'));
    raw.exec(
      track(1, 'a', null, 'off', 'v2.3') +
        track(1, 'b', '128k', 'off', 'v2.3') +
        track(1, 'c', '320k', 'off', 'v2.3') +
        track(1, 'd', '320k', 'embed', 'v2.4'),
    );
    raw.close();

    expect(db.getDeviceSettings('/mnt/a')).toEqual({
      convertToMp3: true,
      bitrate: '320k',
      coverArtMode: 'off',
      id3TagVersion: 'v2.3',
    });
  });

  it('ignores values it does not know', async () => {
    const db = await open();
    db.saveDeviceSettings('/mnt/a', {
      bitrate: '999k' as never,
      coverArtMode: 'huge' as never,
      convertToMp3: 'yes' as never,
    });
    expect(db.getDeviceSettings('/mnt/a')).toEqual(DEFAULTS);
  });
});
