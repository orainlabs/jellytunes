import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, expect } from '@playwright/test';
import { launchApp } from '../support/app';

// A database written by an older release must open in the current app with its
// rows intact. The old files are built from the schemas in support/old-schemas
// (the SQL the old initDatabase() left behind, taken once from the release
// tags), with invented rows. Nothing here talks to Jellyfin.
//
// "Migrated correctly" is defined against a fresh database created by the
// current app, so a new migration needs no edit here: the old file must end up
// with the same tables, columns and indexes as a new install, and keep every
// value it had.

const SCHEMAS_DIR = join(__dirname, '..', 'support', 'old-schemas');
const VERSIONS = readdirSync(SCHEMAS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .map((f) => f.slice(0, -'.sql'.length));

type Row = Record<string, unknown>;
type Snapshot = Record<string, Row[]>;

function userTables(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name);
}

function rows(db: DatabaseSync): Snapshot {
  const out: Snapshot = {};
  for (const t of userTables(db)) {
    out[t] = (db.prepare(`SELECT * FROM "${t}" ORDER BY id`).all() as Row[]).map((r) => ({ ...r }));
  }
  return out;
}

/** Tables, columns (name, type, not null, default, pk) and indexes; column order ignored. */
function shape(db: DatabaseSync): unknown {
  return userTables(db).map((t) => ({
    table: t,
    columns: (
      db.prepare(`PRAGMA table_info("${t}")`).all() as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
        pk: number;
      }[]
    )
      .map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    indexes: (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name",
        )
        .all(t) as { name: string }[]
    ).map((i) => i.name),
  }));
}

/** Starts the app on `dir`, waits until its window is up, and quits it. */
async function startAndQuit(dir: string): Promise<void> {
  const app = await launchApp(dir);
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
  } finally {
    await app.close();
  }
}

function inspect<T>(dir: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, 'jellytunes.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

test.describe('database migration from an older release', () => {
  const dirs: string[] = [];
  const freshDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'jt-e2e-dbmig-'));
    dirs.push(d);
    return d;
  };
  test.afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  let freshShape: unknown;
  test.beforeAll(async () => {
    const dir = freshDir();
    await startAndQuit(dir);
    freshShape = inspect(dir, shape);
  });

  test('the schema files cover the releases that changed it', () => {
    expect(VERSIONS).toEqual(['v0.2.1', 'v0.3.0', 'v0.7.2', 'v0.7.3']);
  });

  for (const version of VERSIONS) {
    test(`${version}: opens, keeps every row and ends with the current schema`, async () => {
      const dir = freshDir();
      const old = new DatabaseSync(join(dir, 'jellytunes.db'));
      old.exec(readFileSync(join(SCHEMAS_DIR, `${version}.sql`), 'utf8'));
      const before = rows(old);
      old.close();
      expect(Object.keys(before)).toContain('synced_files');

      await startAndQuit(dir);

      const { after, migratedShape } = inspect(dir, (db) => ({
        after: rows(db),
        migratedShape: shape(db),
      }));

      // Same tables, columns and indexes as a new install.
      expect(migratedShape).toEqual(freshShape);

      // Every old value of every old row is still there (including
      // destination_path and file_size, which later deletions rely on).
      for (const [table, oldRows] of Object.entries(before)) {
        expect(after[table], `${table} rows`).toHaveLength(oldRows.length);
        oldRows.forEach((oldRow, i) => {
          expect(after[table][i], `${table} row ${i}`).toMatchObject(oldRow);
        });
      }
      // A table the old release never had starts empty.
      for (const table of Object.keys(after)) {
        if (!(table in before)) expect(after[table], `${table} rows`).toHaveLength(0);
      }

      // Second start: nothing changes.
      await startAndQuit(dir);
      const again = inspect(dir, (db) => ({ rows: rows(db), shape: shape(db) }));
      expect(again.shape).toEqual(migratedShape);
      expect(again.rows).toEqual(after);
    });
  }
});
