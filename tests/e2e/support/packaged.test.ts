import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { destination, launchOptions } from './app';
import { deviceSelector, listTree } from './actions';

describe('launchOptions', () => {
  it('starts the built main entry when no installed app is given', () => {
    const options = launchOptions('/tmp/data', {});

    expect(options.executablePath).toBeUndefined();
    expect(options.args[0]).toMatch(/dist[\\/]main[\\/]index\.js$/);
    expect(options.args).toContain('--user-data-dir=/tmp/data');
  });

  it('starts the installed executable when JT_E2E_APP names it', () => {
    const options = launchOptions('/tmp/data', { JT_E2E_APP: 'C:\\Apps\\JellyTunes.exe' });

    expect(options.executablePath).toBe('C:\\Apps\\JellyTunes.exe');
    expect(options.args).toEqual(['--user-data-dir=/tmp/data']);
  });
});

describe('deviceSelector', () => {
  it('escapes Windows backslashes for the CSS attribute value', () => {
    expect(deviceSelector('X:\\')).toBe('[data-testid="device-item"][data-device-path="X:\\\\"]');
  });

  it('leaves a POSIX path as it is', () => {
    expect(deviceSelector('/tmp/dest')).toBe(
      '[data-testid="device-item"][data-device-path="/tmp/dest"]',
    );
  });
});

describe('destination', () => {
  it('uses the given folder and leaves it in place', () => {
    expect(destination({ JT_E2E_DEST: 'X:\\' })).toEqual({ dir: 'X:\\', temporary: false });
  });

  it('creates a folder under the given parent, to be removed afterwards', () => {
    const parent = mkdtempSync(join(tmpdir(), 'jt-parent-'));
    const result = destination({ JT_E2E_DEST_PARENT: parent });

    expect(result.temporary).toBe(true);
    expect(result.dir.startsWith(join(parent, 'jt-e2e-dest-'))).toBe(true);
    rmSync(parent, { recursive: true, force: true });
  });
});

describe('listTree', () => {
  it('leaves out the folders Windows adds to a drive root', () => {
    const root = mkdtempSync(join(tmpdir(), 'jt-root-'));
    for (const dir of ['System Volume Information', '$RECYCLE.BIN']) {
      mkdirSync(join(root, dir));
      writeFileSync(join(root, dir, 'x'), '');
    }
    writeFileSync(join(root, 'song.mp3'), '');

    expect(listTree(root)).toEqual(['song.mp3']);
    rmSync(root, { recursive: true, force: true });
  });

  it('leaves out the folders macOS adds to a volume root', () => {
    const root = mkdtempSync(join(tmpdir(), 'jt-volume-'));
    for (const dir of ['.Spotlight-V100', '.fseventsd', '.Trashes', '.TemporaryItems']) {
      mkdirSync(join(root, dir));
      writeFileSync(join(root, dir, 'x'), '');
    }
    // AppleDouble files are not skipped: they are clutter a user would see elsewhere.
    writeFileSync(join(root, '._song.mp3'), '');
    writeFileSync(join(root, 'song.mp3'), '');

    expect(listTree(root)).toEqual(['._song.mp3', 'song.mp3']);
    rmSync(root, { recursive: true, force: true });
  });
});
