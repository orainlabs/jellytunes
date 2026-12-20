import { describe, it, expect } from 'vitest';
import { resolveProjectTarget } from './server';

const config = {
  projects: [
    { name: 'jellyfin-10.11.11', use: { jellyfinVersion: '10.11.11', jellyfinExpectedMajor: 10 } },
    { name: 'jellyfin-12.4', use: { jellyfinVersion: '12.4', jellyfinExpectedMajor: 12 } },
  ],
};

describe('resolveProjectTarget', () => {
  it('returns 10.11.11 target when --project=jellyfin-10.11.11 is in argv', () => {
    const target = resolveProjectTarget(
      config,
      ['node', 'playwright', '--project=jellyfin-10.11.11'],
      {},
    );
    expect(target).toEqual({ version: '10.11.11', expectedMajor: 10 });
  });

  it('returns 12.4 target when --project=jellyfin-12.4 is in argv', () => {
    const target = resolveProjectTarget(
      config,
      ['node', 'playwright', '--project=jellyfin-12.4'],
      {},
    );
    expect(target).toEqual({ version: '12.4', expectedMajor: 12 });
  });

  it('falls back to JELLYFIN_VERSION env when no --project flag', () => {
    const target = resolveProjectTarget(config, ['node', 'playwright'], {
      JELLYFIN_VERSION: '10.11.11',
      JELLYFIN_EXPECTED_MAJOR: '10',
    });
    expect(target).toEqual({ version: '10.11.11', expectedMajor: 10 });
  });

  it('returns null when --project points at an unknown project', () => {
    const target = resolveProjectTarget(
      config,
      ['node', 'playwright', '--project=jellyfin-v99'],
      {},
    );
    expect(target).toBeNull();
  });

  it('returns null when multiple --project flags are passed (multi-project run defers preflight)', () => {
    const target = resolveProjectTarget(
      config,
      ['node', 'playwright', '--project=jellyfin-10.11.11', '--project=jellyfin-12.4'],
      {},
    );
    expect(target).toBeNull();
  });

  it('returns null when no flag and no env (caller decides)', () => {
    const target = resolveProjectTarget(config, ['node', 'playwright'], {});
    expect(target).toBeNull();
  });

  it('derives the major from the version when jellyfinExpectedMajor is omitted from use', () => {
    const cfgNoMajor = {
      projects: [
        { name: 'jellyfin-10.11.11', use: { jellyfinVersion: '10.11.11' } },
        { name: 'jellyfin-12.4', use: { jellyfinVersion: '12.4' } },
      ],
    };
    expect(
      resolveProjectTarget(cfgNoMajor, ['node', 'playwright', '--project=jellyfin-10.11.11'], {}),
    ).toEqual({ version: '10.11.11', expectedMajor: 10 });
    expect(
      resolveProjectTarget(cfgNoMajor, ['node', 'playwright', '--project=jellyfin-12.4'], {}),
    ).toEqual({ version: '12.4', expectedMajor: 12 });
  });
});
