// @vitest-environment node
// Runs the real migrations and SQL. better-sqlite3 is built for Electron, so a
// thin node:sqlite adapter stands in for it.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

const userData = vi.hoisted(() => ({ path: '' }));
// Windows cannot delete a database file that is still open
const openDatabases = vi.hoisted(() => [] as { close: () => void }[]);

vi.mock('electron', () => ({
  app: { getPath: () => userData.path, getVersion: () => '9.9.9' },
}));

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
        return (...args: unknown[]) => {
          this.db.exec('BEGIN');
          try {
            const result = fn(...args);
            this.db.exec('COMMIT');
            return result;
          } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
          }
        };
      }
    },
  };
});

const open = async () => {
  vi.resetModules();
  const database = await import('./database');
  database.initDatabase();
  return database;
};
type Db = Awaited<ReturnType<typeof open>>;

const dbFile = () => path.join(userData.path, 'jellytunes.db');
const query = (sql: string, file = dbFile()) => {
  const raw = new DatabaseSync(file);
  const rows = raw.prepare(sql).all() as Record<string, unknown>[];
  raw.close();
  return rows.map((r) => ({ ...r }));
};

/** Record one synced track of `mount`, as a sync would. */
const addTrack = (db: Db, mount: string, id: string, file: string, size: number | null = 10) =>
  db.upsertSyncedTrack(mount, 'item', id, file, size, 'h', 'embed', null, null, null, 'off', size);

const paths = (db: Db, mount: string) =>
  db
    .getSyncedTracksForDevice(mount)
    .map((t) => t.destinationPath)
    .sort();

beforeEach(() => {
  userData.path = mkdtempSync(path.join(os.tmpdir(), 'jt-identity-'));
});
afterEach(() => {
  for (const database of openDatabases.splice(0)) database.close();
  rmSync(userData.path, { recursive: true, force: true });
});

describe('devices table rebuild', () => {
  const rows = () => ({
    devices: query('SELECT id, mount_point, name, last_sync_at FROM devices ORDER BY id'),
    tracks: query('SELECT * FROM synced_tracks ORDER BY id').length,
    history: query('SELECT * FROM sync_history ORDER BY id').length,
  });
  const fromSchema = (extraSql = '') => {
    const raw = new DatabaseSync(dbFile());
    raw.exec(readFileSync('tests/e2e/support/old-schemas/v0.7.3.sql', 'utf-8') + extraSql);
    raw.close();
  };

  it.each([
    ['a 0.7.3 database', ''],
    [
      'a database with per-device settings',
      `ALTER TABLE devices ADD COLUMN convert_to_mp3 INTEGER;
       ALTER TABLE devices ADD COLUMN bitrate TEXT;
       ALTER TABLE devices ADD COLUMN cover_art_mode TEXT;
       ALTER TABLE devices ADD COLUMN id3_tag_version TEXT;
       UPDATE devices SET bitrate = '320k';`,
    ],
  ])('keeps every row of %s and leaves a backup', async (_, extraSql) => {
    fromSchema(extraSql);
    const before = rows();

    await open();
    await open();

    expect(rows()).toEqual(before);
    expect(query('PRAGMA foreign_key_check')).toEqual([]);
    expect(query('SELECT uid FROM devices WHERE uid IS NOT NULL')).toEqual([]);
    const backup = `${dbFile()}.bak-9.9.9`;
    expect(query('SELECT COUNT(*) AS n FROM devices', backup)).toEqual([
      { n: before.devices.length },
    ]);
    expect(query("SELECT name FROM pragma_table_info('devices')", backup)).not.toContainEqual({
      name: 'uid',
    });
  });

  it('makes no backup of a new database', async () => {
    await open();
    expect(existsSync(`${dbFile()}.bak-9.9.9`)).toBe(false);
  });
});

describe('state by device identity', () => {
  it('keeps two devices on one path apart', async () => {
    const db = await open();
    db.bindDevice('/mnt/g', 'one');
    addTrack(db, '/mnt/g', 't1', '/mnt/g/a.mp3');
    db.saveDeviceSettings('/mnt/g', { bitrate: '320k' });

    db.bindDevice('/mnt/g', 'two');
    expect(paths(db, '/mnt/g')).toEqual([]);
    expect(db.getDeviceSettings('/mnt/g').bitrate).toBe('192k');
    addTrack(db, '/mnt/g', 't2', '/mnt/g/b.mp3');
    db.clearDestinationRecords('/mnt/g');

    db.bindDevice('/mnt/g', 'one');
    expect(paths(db, '/mnt/g')).toEqual(['/mnt/g/a.mp3']);
    expect(db.getDeviceSettings('/mnt/g').bitrate).toBe('320k');
  });

  it('does not give the records of a marked device to an unmarked one', async () => {
    const db = await open();
    db.bindDevice('/mnt/g', 'one');
    addTrack(db, '/mnt/g', 't1', '/mnt/g/a.mp3');

    db.bindDevice('/mnt/g', null);
    expect(paths(db, '/mnt/g')).toEqual([]);
  });

  it('hands a device that has no identity yet the records of its path once', async () => {
    const db = await open();
    addTrack(db, '/mnt/g', 't1', '/mnt/g/a.mp3');
    expect(db.getUnclaimedRecords('/mnt/g')).toEqual([
      { destinationPath: '/mnt/g/a.mp3', writtenSize: 10 },
    ]);

    db.claimDevice('/mnt/g', 'one');
    db.bindDevice('/mnt/g', 'one');

    expect(paths(db, '/mnt/g')).toEqual(['/mnt/g/a.mp3']);
    expect(db.getUnclaimedRecords('/mnt/g')).toBeNull();
  });
});

describe('a marked device on a new path', () => {
  const moved = async (
    oldMount: string,
    newMount: string,
    files: string[],
    platform: NodeJS.Platform = 'win32',
  ) => {
    const db = await open();
    db.bindDevice(oldMount, 'one', platform);
    files.forEach((file, i) => addTrack(db, oldMount, `t${i}`, file));
    db.recordSyncCompleted(oldMount, 1, 1, 'success', [{ id: 'item', name: 'n', type: 'album' }]);
    db.bindDevice(newMount, 'one', platform);
    return db;
  };

  it.each([
    ['another drive letter', 'G:\\', 'H:\\', 'G:\\/Artist/a.mp3', 'H:\\/Artist/a.mp3'],
    ['another case', 'G:\\Music', 'H:\\Music', 'g:\\music/a.mp3', 'H:\\Music/a.mp3'],
    ['a trailing separator', 'G:\\Music\\', 'H:\\Music', 'G:\\Music/a.mp3', 'H:\\Music/a.mp3'],
  ])('moves its records to %s', async (_, from, to, file, expected) => {
    const db = await moved(from, to, [file]);

    expect(paths(db, to)).toEqual([expected]);
    expect(query('SELECT mount_point FROM devices')).toEqual([{ mount_point: to }]);
    expect(query('SELECT destination_path FROM synced_files')).toEqual([{ destination_path: to }]);
  });

  it('leaves a folder that only shares the start of the name alone', async () => {
    const db = await moved('G:\\Mu', 'H:\\Mu', ['G:\\Mu/a.mp3', 'G:\\Music2/b.mp3']);
    expect(paths(db, 'H:\\Mu')).toEqual(['G:\\Music2/b.mp3', 'H:\\Mu/a.mp3']);
  });

  it('compares case outside Windows', async () => {
    const db = await moved('/Volumes/A', '/Volumes/B', ['/Volumes/a/x.mp3'], 'darwin');
    expect(paths(db, '/Volumes/B')).toEqual(['/Volumes/a/x.mp3']);
  });

  it('touches no other device of the old path', async () => {
    const db = await open();
    db.bindDevice('G:\\', 'two');
    addTrack(db, 'G:\\', 't9', 'G:\\/z.mp3');
    db.bindDevice('G:\\', 'one');
    addTrack(db, 'G:\\', 't1', 'G:\\/a.mp3');

    db.bindDevice('H:\\', 'one', 'win32');
    db.bindDevice('G:\\', 'two', 'win32');

    expect(paths(db, 'G:\\')).toEqual(['G:\\/z.mp3']);
  });
});
