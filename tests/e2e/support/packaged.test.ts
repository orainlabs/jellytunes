import { describe, expect, it } from 'vitest';
import { launchOptions } from './app';
import { deviceSelector } from './actions';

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
