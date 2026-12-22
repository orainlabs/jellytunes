// @vitest-environment node
// Runs the real migrations and SQL. better-sqlite3 is built for Electron, so a
// thin node:sqlite adapter stands in for it.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

describe('identifying the device at a path', () => {
  let root = '';
  const marker = () => path.join(root, '.jellytunes-device.json');
  beforeEach(() => {
    root = path.join(userData.path, 'drive');
    mkdirSync(root);
  });

  const identity = async () => {
    const db = await open();
    const { createDeviceIdentity } = await import('./device-identity');
    return { db, id: createDeviceIdentity(db) };
  };
  /** A record of state saved before markers, with its file on the drive if `onDrive`. */
  const legacy = (db: Db, name: string, size: number | null, onDrive: number | null) => {
    const file = path.join(root, name);
    addTrack(db, root, name, file, size);
    if (onDrive !== null) writeFileSync(file, 'x'.repeat(onDrive));
  };
  const known = (db: Db) => db.getSyncedTracksForDevice(root).length;
  const firstSync = async (id: Awaited<ReturnType<typeof identity>>['id']) => {
    await id.identify(root, { shown: true });
    const done = await id.beginWrite(root).catch(async (error: Error) => {
      // Saved state that is not this device's stops the first attempt
      if (!error.message.includes('saved history')) throw error;
      await id.identify(root, { shown: true });
      return id.beginWrite(root);
    });
    done();
  };

  it('says when another device took the path of the one that was shown', async () => {
    const { id } = await identity();
    expect(await id.changed(root)).toBe(false);
    await firstSync(id);
    expect(await id.changed(root)).toBe(false);

    rmSync(marker());

    expect(await id.changed(root)).toBe(true);
  });

  it('stops the first write when the saved history is not of this device, and says so', async () => {
    const { db, id } = await identity();
    legacy(db, 'a.mp3', 10, 9);
    await id.identify(root, { shown: true });

    await expect(id.beginWrite(root)).rejects.toThrow(
      'The files on this device do not match its saved history, so it is treated as new. Select it again.',
    );
    expect(await id.changed(root)).toBe(true);
    expect(known(db)).toBe(0);

    await id.identify(root, { shown: true });
    (await id.beginWrite(root))();
  });

  it('writes nothing to a device that is only looked at', async () => {
    const { id } = await identity();
    await id.identify(root, { shown: true });
    expect(readdirSync(root)).toEqual([]);
  });

  it.each([
    ['every file there with its size', [10, 10], [10, 10], 2],
    ['files of a sync that recorded no size', [null, null], [3, 4], 2],
    ['an empty device and records without size', [null, null], [null, null], 0],
    ['another player and records without size', [null, null], [3, null], 0],
    ['files of another size', [10, 10], [9, 9], 0],
  ])('adopts the saved state only if it fits: %s', async (_, sizes, onDrive, expected) => {
    const { db, id } = await identity();
    sizes.forEach((size, i) => legacy(db, `${i}.mp3`, size, onDrive[i]));

    await firstSync(id);

    expect(existsSync(marker())).toBe(true);
    expect(known(db)).toBe(expected);
  });

  // 0.7.3 with a Windows server and root folders of the same name wrote several
  // tracks to one path: only the last one's size is on the device
  it.each([
    ['one of the sizes is the file', [7, 8, 10], 6],
    ['a record without size next to another size', [null, 10], 4],
    ['none of the sizes is the file', [7, 8, 9], 0],
  ])('judges a file once when several records name it: %s', async (_, sizes, expected) => {
    const { db, id } = await identity();
    for (const name of ['a.mp3', 'b.mp3']) {
      sizes.forEach((size, i) => addTrack(db, root, `${name}-${i}`, path.join(root, name), size));
      writeFileSync(path.join(root, name), 'x'.repeat(10));
    }

    await firstSync(id);

    expect(known(db)).toBe(expected);
  });

  it('counts files, not records, against the threshold', async () => {
    const { db, id } = await identity();
    for (let i = 0; i < 20; i++) addTrack(db, root, `dup${i}`, path.join(root, 'a.mp3'), 10);
    writeFileSync(path.join(root, 'a.mp3'), 'x'.repeat(10));
    legacy(db, 'b.mp3', 10, null);

    await firstSync(id);

    expect(known(db)).toBe(0);
  });

  it('judges by the records with a size before the ones without', async () => {
    const { db, id } = await identity();
    for (let i = 0; i < 60; i++) legacy(db, `old${i}.mp3`, null, 1);
    for (let i = 0; i < 50; i++) legacy(db, `new${i}.mp3`, 10, 9);

    await firstSync(id);

    expect(known(db)).toBe(0);
  });

  it('adopts settings saved before the first sync', async () => {
    const { db, id } = await identity();
    db.saveDeviceSettings(root, { bitrate: '320k' });

    await firstSync(id);

    expect(db.getDeviceSettings(root).bitrate).toBe('320k');
    expect(query('SELECT COUNT(*) AS n FROM devices')).toEqual([{ n: 1 }]);
  });

  it('adopts on sight when the marker was written by another computer', async () => {
    const { db, id } = await identity();
    legacy(db, 'a.mp3', 10, 10);
    writeFileSync(marker(), JSON.stringify({ version: 1, id: 'elsewhere' }));

    await id.identify(root, { shown: true });

    expect(known(db)).toBe(1);
    expect(query('SELECT uid FROM devices')).toEqual([{ uid: 'elsewhere' }]);
  });

  it('refuses to write to another device than the one shown', async () => {
    const { db, id } = await identity();
    await firstSync(id);
    legacy(db, 'a.mp3', 10, 10);
    await id.identify(root, { shown: true });

    rmSync(marker());
    await expect(id.beginWrite(root)).rejects.toThrow('different device');
    await expect(id.check(root)).rejects.toThrow('different device');
    expect(existsSync(marker())).toBe(false);

    // Seen again, it can be written to
    await id.identify(root, { shown: true });
    (await id.beginWrite(root))();
  });

  it('keeps the identity while a write is running', async () => {
    const { db, id } = await identity();
    await id.identify(root, { shown: true });
    const done = await id.beginWrite(root);
    writeFileSync(marker(), JSON.stringify({ version: 1, id: 'swapped' }));

    await id.identify(root, { shown: true });
    legacy(db, 'a.mp3', 10, 10);
    done();

    expect(query("SELECT uid FROM devices WHERE uid = 'swapped'")).toEqual([]);
  });

  it('stops before writing when the marker cannot be written', async () => {
    const { db } = await identity();
    const { createDeviceIdentity } = await import('./device-identity');
    const id = createDeviceIdentity(db, {
      createMarker: async () => {
        throw new Error('EROFS: read-only file system');
      },
    });

    await expect(id.beginWrite(root)).rejects.toThrow('Cannot write to this device: EROFS');
  });

  it('leaves a device with an unusable marker unidentified', async () => {
    const { db, id } = await identity();
    writeFileSync(marker(), 'broken');
    legacy(db, 'a.mp3', 10, 10);

    await firstSync(id);

    expect(known(db)).toBe(1);
    expect(readFileSync(marker(), 'utf-8')).toBe('broken');
  });
});

describe('the list of known devices', () => {
  const first = '11111111-1111-4111-8111-111111111111';
  /** A device with an identity, one synced track and a finished sync. */
  const known = async (mount = '/media/PLAYER') => {
    const db = await open();
    db.bindDevice(mount, first);
    addTrack(db, mount, 't1', `${mount}/a.mp3`);
    db.recordSyncCompleted(mount, 1, 10, 'success', [{ id: 'item', name: 'A', type: 'album' }]);
    return db;
  };

  it('lists devices with an identity, not state kept by path only', async () => {
    const db = await known();
    db.saveDeviceSettings('/home/music', { bitrate: '320k' });

    expect(db.listKnownDevices()).toEqual([
      expect.objectContaining({
        uid: first,
        customName: null,
        path: '/media/PLAYER',
        lastSyncAt: expect.any(String),
      }),
    ]);
  });

  it('keeps the name given to a device, and the volume label apart from it', async () => {
    const db = await known();
    const [{ id }] = db.listKnownDevices();

    db.renameDevice(id, '  Kitchen player ');
    db.setDeviceLabel(id, 'PLAYER');
    expect(db.listKnownDevices()[0]).toMatchObject({
      customName: 'Kitchen player',
      label: 'PLAYER',
    });

    db.renameDevice(id, '   ');
    expect(db.listKnownDevices()[0].customName).toBeNull();
  });

  it('forgets everything recorded about a device and nothing about another', async () => {
    const db = await known();
    db.bindDevice('/media/OTHER', null);
    addTrack(db, '/media/OTHER', 't2', '/media/OTHER/b.mp3');
    const [{ id }] = db.listKnownDevices();

    db.forgetDevice(id);

    expect(db.listKnownDevices()).toEqual([]);
    expect(db.getSyncedTracksForDevice('/media/PLAYER')).toEqual([]);
    expect(db.getSyncedTracksForDevice('/media/OTHER')).toHaveLength(1);
    expect(query('SELECT id FROM sync_history')).toEqual([]);
    expect(query('PRAGMA foreign_key_check')).toEqual([]);
  });
});

describe('known devices and what is plugged in', () => {
  const setup = async () => {
    const drive = path.join(userData.path, 'drive');
    mkdirSync(drive);
    const db = await open();
    const { createDeviceIdentity } = await import('./device-identity');
    const id = createDeviceIdentity(db);
    await id.identify(drive, { shown: true });
    (await id.beginWrite(drive))();
    db.saveDeviceSettings(drive, { bitrate: '320k' });
    return { db, id, drive };
  };

  it('tells which ones are connected, where, and under which volume label', async () => {
    const { id, drive } = await setup();

    expect(await id.list([{ path: drive, label: 'PLAYER' }])).toEqual([
      expect.objectContaining({ name: 'PLAYER', connected: true, path: drive }),
    ]);

    rmSync(drive, { recursive: true });
    expect(await id.list([])).toEqual([
      expect.objectContaining({ name: 'PLAYER', connected: false, path: drive }),
    ]);
  });

  it('shows the given name before the volume label', async () => {
    const { db, id, drive } = await setup();
    db.renameDevice(db.listKnownDevices()[0].id, 'Kitchen');

    const [device] = await id.list([{ path: drive, label: 'PLAYER' }]);

    expect(device).toMatchObject({ name: 'Kitchen', customName: 'Kitchen' });
  });

  it('says whether a device can be written to, without writing to it', async () => {
    const { id, drive } = await setup();
    const before = readdirSync(drive);

    expect(await id.writable(drive)).toBe(true);
    expect(await id.writable(path.join(drive, 'not-created-yet'))).toBe(true);
    expect(readdirSync(drive)).toEqual(before);
  });

  it('says so when it cannot', async () => {
    const { createDeviceIdentity } = await import('./device-identity');
    const id = createDeviceIdentity(await open(), {
      access: () => Promise.reject(Object.assign(new Error('read-only'), { code: 'EROFS' })),
    });

    expect(await id.writable('/media/PLAYER')).toBe(false);
  });
});
