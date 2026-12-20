import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker, { parseUserAgent, LATEST_RELEASE_KEY } from './index';

describe('parseUserAgent', () => {
  it('marks snap UAs with a linux-snap platform', () => {
    const { version, platform } = parseUserAgent('JellyTunes/0.6.0 (linux; x64) (snap)');
    expect(version).toBe('0.6.0');
    expect(platform).toBe('linux-snap');
  });

  it('keeps linux platform when (snap) marker is absent', () => {
    const { version, platform } = parseUserAgent('JellyTunes/0.6.0 (linux; x64)');
    expect(version).toBe('0.6.0');
    expect(platform).toBe('linux');
  });

  it('returns unknown platform when UA has no parens', () => {
    const { version, platform } = parseUserAgent('JellyTunes/0.6.0');
    expect(version).toBe('0.6.0');
    expect(platform).toBe('unknown');
  });

  it('returns unknown version and platform for unrelated UAs', () => {
    const { version, platform } = parseUserAgent('curl/8.4.0');
    expect(version).toBe('unknown');
    expect(platform).toBe('unknown');
  });

  it('does not regress darwin / windows', () => {
    expect(parseUserAgent('JellyTunes/1.2.3 (darwin; arm64)').platform).toBe('darwin');
    expect(parseUserAgent('JellyTunes/1.2.3 (windows; x64)').platform).toBe('windows');
  });
});

class FakeKV {
  store = new Map<string, string>();
  async get(key: string) {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async list() {
    return { keys: [...this.store.keys()].map((name) => ({ name })) };
  }
}

function makeEnv(kv: FakeKV = new FakeKV()) {
  return { STATS: kv as unknown as KVNamespace, STATS_API_KEY: 'secret', kv };
}

const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}) } as ExecutionContext;
const UPDATE_URL = 'https://api.orainlabs.dev/jellytunes/updates/latest';
const UA = 'JellyTunes/0.7.2 (linux; x64)';

function check(env: ReturnType<typeof makeEnv>, headers: Record<string, string> = {}) {
  return worker.fetch(
    new Request(UPDATE_URL, { headers: { 'User-Agent': UA, ...headers } }),
    env,
    ctx,
  );
}

function githubOk(tag = 'v0.7.3') {
  return new Response(
    JSON.stringify({ tag_name: tag, html_url: `https://github.com/x/releases/tag/${tag}`, id: 1 }),
    { status: 200 },
  );
}

describe('update check keeps the last good answer', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T10:00:00Z'));
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('asks GitHub the first time, saves the answer and returns only tag_name and html_url', async () => {
    fetchMock.mockResolvedValue(githubOk());
    const env = makeEnv();
    const res = await check(env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      tag_name: 'v0.7.3',
      html_url: 'https://github.com/x/releases/tag/v0.7.3',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(env.kv.store.has(LATEST_RELEASE_KEY)).toBe(true);
  });

  it('serves the saved copy without calling GitHub while it is under 15 minutes old', async () => {
    fetchMock.mockResolvedValue(githubOk());
    const env = makeEnv();
    await check(env);
    vi.advanceTimersByTime(14 * 60 * 1000);
    const res = await check(env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { tag_name: string }).tag_name).toBe('v0.7.3');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks GitHub again after 15 minutes and saves the new answer', async () => {
    fetchMock.mockResolvedValueOnce(githubOk('v0.7.3'));
    const env = makeEnv();
    await check(env);
    vi.advanceTimersByTime(16 * 60 * 1000);
    fetchMock.mockResolvedValueOnce(githubOk('v0.7.4'));
    const res = await check(env);
    expect(((await res.json()) as { tag_name: string }).tag_name).toBe('v0.7.4');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(env.kv.store.get(LATEST_RELEASE_KEY)!).tag_name).toBe('v0.7.4');
  });

  it('serves the saved copy with 200 when GitHub answers 403, whatever its age', async () => {
    fetchMock.mockResolvedValueOnce(githubOk());
    const env = makeEnv();
    await check(env);
    vi.advanceTimersByTime(3 * 24 * 60 * 60 * 1000);
    fetchMock.mockResolvedValueOnce(new Response('{"message":"rate limit"}', { status: 403 }));
    const res = await check(env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { tag_name: string }).tag_name).toBe('v0.7.3');
  });

  it('serves the saved copy when GitHub answers 200 without tag_name, and does not save it', async () => {
    fetchMock.mockResolvedValueOnce(githubOk());
    const env = makeEnv();
    await check(env);
    const before = env.kv.store.get(LATEST_RELEASE_KEY);
    vi.advanceTimersByTime(20 * 60 * 1000);
    fetchMock.mockResolvedValueOnce(new Response('{"message":"Not Found"}', { status: 200 }));
    const res = await check(env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { tag_name: string }).tag_name).toBe('v0.7.3');
    expect(env.kv.store.get(LATEST_RELEASE_KEY)).toBe(before);
  });

  it('answers 503 when GitHub answers 403 and nothing is saved', async () => {
    fetchMock.mockResolvedValue(new Response('{"message":"rate limit"}', { status: 403 }));
    const env = makeEnv();
    const res = await check(env);
    expect(res.status).toBe(503);
    expect(env.kv.store.has(LATEST_RELEASE_KEY)).toBe(false);
  });

  it('serves the saved copy on a network error', async () => {
    fetchMock.mockResolvedValueOnce(githubOk());
    const env = makeEnv();
    await check(env);
    vi.advanceTimersByTime(20 * 60 * 1000);
    fetchMock.mockRejectedValueOnce(new TypeError('network down'));
    const res = await check(env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { tag_name: string }).tag_name).toBe('v0.7.3');
  });

  it('answers 503 on a network error with nothing saved', async () => {
    fetchMock.mockRejectedValue(new TypeError('network down'));
    const res = await check(makeEnv());
    expect(res.status).toBe(503);
  });

  it('keeps /stats free of the saved release', async () => {
    fetchMock.mockResolvedValue(githubOk());
    const env = makeEnv();
    await check(env);
    await vi.runAllTimersAsync();
    const res = await worker.fetch(
      new Request('https://api.orainlabs.dev/jellytunes/stats', {
        headers: { Authorization: 'Bearer secret' },
      }),
      env,
      ctx,
    );
    const stats = (await res.json()) as Record<string, number>;
    expect(Object.keys(stats)).not.toContain(LATEST_RELEASE_KEY);
    expect(Object.values(stats).every((n) => Number.isFinite(n))).toBe(true);
    expect(Object.keys(stats).length).toBeGreaterThan(0);
  });

  it('counts a check served from the saved copy', async () => {
    fetchMock.mockResolvedValue(githubOk());
    const env = makeEnv();
    await check(env);
    await check(env);
    await vi.runAllTimersAsync();
    const counted = [...env.kv.store.entries()].filter(([k]) => k !== LATEST_RELEASE_KEY);
    expect(counted).toHaveLength(1);
    expect(counted[0][1]).toBe('2');
  });

  it('does not count when the opt-out header is set, also when served from the saved copy', async () => {
    fetchMock.mockResolvedValue(githubOk());
    const env = makeEnv();
    await check(env, { 'X-JT-Analytics-Opt-Out': '1' });
    await check(env, { 'X-JT-Analytics-Opt-Out': '1' });
    await vi.runAllTimersAsync();
    const counted = [...env.kv.store.keys()].filter((k) => k !== LATEST_RELEASE_KEY);
    expect(counted).toHaveLength(0);
  });
});
