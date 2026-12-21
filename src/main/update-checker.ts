/**
 * Update checker payload type shared between main and renderer.
 * ORAIN-0573: extend with `managedBySnap` so the renderer can choose the
 * right UI without doing its own snap detection.
 */
export interface UpdateCheckResult {
  updateAvailable: boolean;
  latestVersion: string;
  releaseUrl: string;
  /**
   * True when running under snap. The periodic ping still happens for
   * anonymous stats, but `updateAvailable` is forced to false because
   * snapd handles the refresh.
   */
  managedBySnap: boolean;
  /**
   * True when the check itself failed (network error, an answer that is not a
   * 200, or an answer without `tag_name`). A failed check says nothing about
   * updates, so the renderer must not report "up to date". Never cached.
   */
  failed?: boolean;
}

/**
 * Pure helper that decides what to return to the renderer given the raw
 * server response and a snap-runtime flag. Extracted so we can unit-test
 * the snap-suppression logic without faking electron's `net.fetch`.
 *
 * - If `managedBySnap` is true → force `updateAvailable = false`. We still
 *   surface `latestVersion` and `releaseUrl` for diagnostics (e.g. About
 *   modal copy), but the renderer MUST NOT show the update banner.
 * - Otherwise → behave exactly as before.
 */
export function buildUpdateCheckResult(
  raw: { latestVersion: string; releaseUrl: string; currentVersion: string },
  managedBySnap: boolean,
): UpdateCheckResult {
  const { latestVersion, releaseUrl, currentVersion } = raw;
  const realUpdateAvailable = latestVersion !== '' && latestVersion !== currentVersion;
  return {
    updateAvailable: managedBySnap ? false : realUpdateAvailable,
    latestVersion,
    releaseUrl,
    managedBySnap,
  };
}

/**
 * Automated runs that start an installed app set this, so they are not counted
 * in the usage statistics: the update check is what gets counted.
 */
export const NO_UPDATE_CHECK_ENV = 'JELLYTUNES_NO_UPDATE_CHECK';

export function updateCheckDisabled(env: NodeJS.ProcessEnv): boolean {
  return env[NO_UPDATE_CHECK_ENV] === '1';
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export interface UpdateCheckerDeps {
  fetch: typeof fetch;
  url: string;
  headers: () => Record<string, string>;
  currentVersion: () => string;
  isSnap: boolean;
  log: (message: string) => void;
  now?: () => number;
}

/**
 * Update check with a 24 hour cache. Only a good answer is cached: a response
 * that is not ok, has no `tag_name`, or a network error is a failed check. It
 * is logged and returned with `failed: true`, so it is neither mistaken for
 * "no update" nor remembered for a day.
 */
export function createUpdateChecker(
  deps: UpdateCheckerDeps,
): (force?: boolean) => Promise<UpdateCheckResult> {
  const now = deps.now ?? Date.now;
  let lastCheck = 0;
  let cached: UpdateCheckResult | null = null;

  const failure = (reason: string): UpdateCheckResult => {
    deps.log(`Update check failed: ${reason}`);
    return {
      updateAvailable: false,
      latestVersion: '',
      releaseUrl: '',
      managedBySnap: deps.isSnap,
      failed: true,
    };
  };

  return async (force = false) => {
    const t = now();
    if (!force && cached && t - lastCheck < ONE_DAY_MS) return cached;
    try {
      const res = await deps.fetch(deps.url, { headers: deps.headers() });
      if (!res.ok) return failure(`HTTP ${res.status}`);
      const data = (await res.json()) as { tag_name?: unknown; html_url?: unknown };
      if (typeof data.tag_name !== 'string' || data.tag_name === '') {
        return failure('the answer has no tag_name');
      }
      const result = buildUpdateCheckResult(
        {
          latestVersion: data.tag_name.replace(/^v/, ''),
          releaseUrl: typeof data.html_url === 'string' ? data.html_url : '',
          currentVersion: deps.currentVersion(),
        },
        deps.isSnap,
      );
      cached = result;
      lastCheck = t;
      return result;
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  };
}
