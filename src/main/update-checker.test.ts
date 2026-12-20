// src/main/update-checker.test.ts
// Unit tests for snap-aware update-checker payload builder (ORAIN-0573).

import { describe, it, expect, vi } from 'vitest';
import { buildUpdateCheckResult, createUpdateChecker } from './update-checker';

describe('buildUpdateCheckResult', () => {
  it('reports updateAvailable=true when a newer version exists and not under snap', () => {
    const result = buildUpdateCheckResult(
      { latestVersion: '2.0.0', releaseUrl: 'https://example/release', currentVersion: '1.0.0' },
      false,
    );
    expect(result.updateAvailable).toBe(true);
    expect(result.latestVersion).toBe('2.0.0');
    expect(result.releaseUrl).toBe('https://example/release');
    expect(result.managedBySnap).toBe(false);
  });

  it('reports updateAvailable=false when versions match and not under snap', () => {
    const result = buildUpdateCheckResult(
      { latestVersion: '1.0.0', releaseUrl: '', currentVersion: '1.0.0' },
      false,
    );
    expect(result.updateAvailable).toBe(false);
  });

  it('forces updateAvailable=false when running under snap (even if newer exists)', () => {
    // ORAIN-0573 AC1: under snap, the banner must NOT appear. snapd does the
    // refresh. The ping still happens, but we suppress the banner.
    const result = buildUpdateCheckResult(
      { latestVersion: '2.0.0', releaseUrl: 'https://example/release', currentVersion: '1.0.0' },
      true,
    );
    expect(result.updateAvailable).toBe(false);
    expect(result.managedBySnap).toBe(true);
    // We keep latestVersion/releaseUrl so the About modal can still tell the
    // user what version is available upstream if it wants to.
    expect(result.latestVersion).toBe('2.0.0');
    expect(result.releaseUrl).toBe('https://example/release');
  });

  it('forces updateAvailable=false when running under snap and versions match', () => {
    const result = buildUpdateCheckResult(
      { latestVersion: '1.0.0', releaseUrl: '', currentVersion: '1.0.0' },
      true,
    );
    expect(result.updateAvailable).toBe(false);
    expect(result.managedBySnap).toBe(true);
  });

  it('treats empty latestVersion as no update (defensive against network/parse failures)', () => {
    const result = buildUpdateCheckResult(
      { latestVersion: '', releaseUrl: '', currentVersion: '1.0.0' },
      false,
    );
    expect(result.updateAvailable).toBe(false);
  });
});

describe('createUpdateChecker', () => {
  const baseDeps = (fetchFn: () => Promise<Response>, log = vi.fn()) => ({
    fetch: fetchFn as unknown as typeof fetch,
    url: 'https://example/updates/latest',
    headers: () => ({ 'User-Agent': 'JellyTunes/1.0.0' }),
    currentVersion: () => '1.0.0',
    isSnap: false,
    log,
  });
  const good = () =>
    new Response(JSON.stringify({ tag_name: 'v2.0.0', html_url: 'https://example/r' }), {
      status: 200,
    });

  it('reports a good answer and caches it for 24 hours', async () => {
    const fetchFn = vi.fn().mockResolvedValue(good());
    const check = createUpdateChecker({ ...baseDeps(fetchFn), now: () => 1000 });
    const first = await check();
    expect(first).toMatchObject({ updateAvailable: true, latestVersion: '2.0.0' });
    expect(first.failed).toBeFalsy();
    await check();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('treats a 403 as a failed check, logs it and does not cache it', async () => {
    const log = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(new Response('{"message":"x"}', { status: 403 }));
    const check = createUpdateChecker({ ...baseDeps(fetchFn, log), now: () => 1000 });
    const result = await check();
    expect(result.failed).toBe(true);
    expect(result.updateAvailable).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('403'));
    await check();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('treats a 200 without tag_name as a failed check', async () => {
    const log = vi.fn();
    const fetchFn = vi
      .fn()
      .mockResolvedValue(new Response('{"message":"Not Found"}', { status: 200 }));
    const check = createUpdateChecker({ ...baseDeps(fetchFn, log), now: () => 1000 });
    const result = await check();
    expect(result.failed).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('tag_name'));
  });

  it('treats a network error as a failed check, logs it and does not cache it', async () => {
    const log = vi.fn();
    const fetchFn = vi.fn().mockRejectedValue(new TypeError('network down'));
    const check = createUpdateChecker({ ...baseDeps(fetchFn, log), now: () => 1000 });
    const result = await check();
    expect(result.failed).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('network down'));
    await check();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('returns a good answer right after a failed one', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 403 }))
      .mockResolvedValueOnce(good());
    const check = createUpdateChecker({ ...baseDeps(fetchFn), now: () => 1000 });
    expect((await check()).failed).toBe(true);
    const second = await check();
    expect(second.failed).toBeFalsy();
    expect(second.updateAvailable).toBe(true);
  });

  it('keeps the snap behaviour: no banner, but a failure is still reported', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(good())
      .mockResolvedValueOnce(new Response('{}', { status: 403 }));
    const check = createUpdateChecker({ ...baseDeps(fetchFn), isSnap: true, now: () => 1000 });
    const ok = await check();
    expect(ok).toMatchObject({
      updateAvailable: false,
      managedBySnap: true,
      latestVersion: '2.0.0',
    });
    const bad = await check(true);
    expect(bad.failed).toBe(true);
    expect(bad.managedBySnap).toBe(true);
  });

  it('force skips the cache', async () => {
    const fetchFn = vi.fn().mockImplementation(async () => good());
    const check = createUpdateChecker({ ...baseDeps(fetchFn), now: () => 1000 });
    await check();
    await check(true);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
