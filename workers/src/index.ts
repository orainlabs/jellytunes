interface Env {
  STATS: KVNamespace;
  STATS_API_KEY: string;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/jellytunes/updates/latest') return handleUpdateCheck(request, env, ctx);
    if (url.pathname === '/jellytunes/stats') return handleStats(request, env);
    return new Response('Not Found', { status: 404 });
  },
};

// Exported so it can be unit-tested in isolation.
export function parseUserAgent(ua: string): { version: string; platform: string } {
  // Supports "JellyTunes/1.2.3", "JellyTunes/1.2.3 (linux; x64)" and
  // "JellyTunes/1.2.3 (linux; x64) (snap)" — the trailing (snap) marker,
  // when present, folds into the platform as "linux-snap" so existing
  // aggregators that split the KV key by ":" keep working unchanged.
  const uaMatch = ua.match(/JellyTunes\/([^\s(]+)(?:\s+\(([^;)]+)(?:;\s*([^)]+))?\))?/);
  const version = uaMatch?.[1] ?? 'unknown';
  const basePlatform = uaMatch?.[2]?.trim();
  const isSnap = /\s\(snap\)\s*$/.test(ua);
  const platform = basePlatform ? (isSnap ? `${basePlatform}-snap` : basePlatform) : 'unknown';
  return { version, platform };
}

async function handleUpdateCheck(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const ua = request.headers.get('User-Agent') ?? '';
  const { version, platform } = parseUserAgent(ua);
  const country = (request as unknown as { cf?: { country?: string } }).cf?.country ?? 'XX';
  const optedOut = request.headers.get('X-JT-Analytics-Opt-Out') === '1';

  if (!optedOut && env.STATS) {
    ctx.waitUntil(incrementStats(env.STATS, version, platform, country));
  }

  return serveLatestRelease(env, ua);
}

// GitHub's last good answer lives in the STATS namespace under this key. It is
// not a stats key: /stats skips it.
export const LATEST_RELEASE_KEY = 'latest-release';
// While the saved answer is younger than this, GitHub is not called.
export const FRESH_MS = 15 * 60 * 1000;

interface SavedRelease {
  fetchedAt: number;
  tag_name: string;
  html_url: string;
}

function releaseResponse(release: { tag_name: string; html_url: string }): Response {
  return new Response(JSON.stringify({ tag_name: release.tag_name, html_url: release.html_url }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

async function readSaved(kv: KVNamespace | undefined): Promise<SavedRelease | null> {
  if (!kv) return null;
  try {
    const raw = await kv.get(LATEST_RELEASE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as Partial<SavedRelease>;
    if (
      typeof saved.fetchedAt === 'number' &&
      typeof saved.tag_name === 'string' &&
      saved.tag_name !== ''
    ) {
      return {
        fetchedAt: saved.fetchedAt,
        tag_name: saved.tag_name,
        html_url: typeof saved.html_url === 'string' ? saved.html_url : '',
      };
    }
  } catch {
    // An unreadable saved copy is the same as none.
  }
  return null;
}

async function serveLatestRelease(env: Env, ua: string): Promise<Response> {
  const saved = await readSaved(env.STATS);
  if (saved && Date.now() - saved.fetchedAt < FRESH_MS) return releaseResponse(saved);

  try {
    const githubRes = await fetch(
      'https://api.github.com/repos/orainlabs/jellytunes/releases/latest',
      {
        headers: {
          'User-Agent': ua || 'JellyTunes-Worker',
          'Accept': 'application/vnd.github+json',
        },
      },
    );
    if (githubRes.status === 200) {
      const body = (await githubRes.json()) as { tag_name?: unknown; html_url?: unknown };
      if (typeof body.tag_name === 'string' && body.tag_name !== '') {
        const fresh: SavedRelease = {
          fetchedAt: Date.now(),
          tag_name: body.tag_name,
          html_url: typeof body.html_url === 'string' ? body.html_url : '',
        };
        if (env.STATS) {
          try {
            await env.STATS.put(LATEST_RELEASE_KEY, JSON.stringify(fresh));
          } catch {
            // Failing to save must not fail the check.
          }
        }
        return releaseResponse(fresh);
      }
    }
  } catch {
    // Network error or a body that is not JSON: fall back to the saved copy.
  }

  if (saved) return releaseResponse(saved);
  return new Response(JSON.stringify({ error: 'release information unavailable' }), {
    status: 503,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

async function incrementStats(
  kv: KVNamespace,
  version: string,
  platform: string,
  country: string,
): Promise<void> {
  const date = new Date().toISOString().slice(0, 10);
  const key = `${date}:${version}:${platform}:${country}`;
  const current = await kv.get(key);
  await kv.put(key, String(parseInt(current ?? '0', 10) + 1), {
    expirationTtl: 90 * 24 * 60 * 60,
  });
}

async function handleStats(request: Request, env: Env): Promise<Response> {
  if (
    !env.STATS_API_KEY ||
    request.headers.get('Authorization') !== `Bearer ${env.STATS_API_KEY}`
  ) {
    return new Response('Unauthorized', { status: 401 });
  }
  const url = new URL(request.url);
  const from = url.searchParams.get('from') ?? '';
  const to = url.searchParams.get('to') ?? '';

  const { keys } = await env.STATS.list();
  const stats: Record<string, number> = {};

  for (const key of keys) {
    // The saved release is not a counter.
    if (key.name === LATEST_RELEASE_KEY) continue;
    const [date] = key.name.split(':');
    if ((!from || date >= from) && (!to || date <= to)) {
      const v = await env.STATS.get(key.name);
      if (v) stats[key.name] = parseInt(v, 10);
    }
  }

  return new Response(JSON.stringify(stats, null, 2), {
    headers: { 'Content-Type': 'application/json' },
  });
}
