// @vitest-environment node
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDeviceMarker, DEVICE_MARKER_NAME, readDeviceMarker } from './device-marker';

let dir = '';
const marker = () => path.join(dir, DEVICE_MARKER_NAME);
const failing = (code: string) => async () => {
  throw Object.assign(new Error(code), { code });
};
const io = { readFile: (p: string) => readFile(p, 'utf-8'), writeFile, rename, unlink };

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'jt-marker-'));
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

describe('device marker', () => {
  it('reads an unmarked folder as absent and writes nothing', async () => {
    expect(await readDeviceMarker(dir)).toEqual({ status: 'absent' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('creates a marker once and keeps its id', async () => {
    const id = await createDeviceMarker(dir);

    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await readDeviceMarker(dir)).toEqual({ status: 'ok', id });
    expect(await createDeviceMarker(dir)).toBe(id);
    expect(readdirSync(dir)).toEqual([DEVICE_MARKER_NAME]);
  });

  it.each(['not json', '{}', '{"version":2,"id":"x"}', '{"version":1,"id":""}'])(
    'never overwrites a marker it cannot use: %s',
    async (content) => {
      writeFileSync(marker(), content);

      expect((await readDeviceMarker(dir)).status).toBe('unreadable');
      expect(await createDeviceMarker(dir)).toBeNull();
      expect(readFileSync(marker(), 'utf-8')).toBe(content);
    },
  );

  it.each(['EACCES', 'EPERM', 'EIO'])('does not take %s for an absent marker', async (code) => {
    const broken = { ...io, readFile: failing(code) };

    expect((await readDeviceMarker(dir, broken)).status).toBe('unreadable');
    expect(await createDeviceMarker(dir, broken)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(['EROFS', 'EACCES', 'EPERM', 'ENOSPC'])(
    'reports %s when it cannot write, leaving no temp file',
    async (code) => {
      await expect(createDeviceMarker(dir, { ...io, rename: failing(code) })).rejects.toThrow(code);
      expect(readdirSync(dir)).toEqual([]);
    },
  );
});
