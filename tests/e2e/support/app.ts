import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  test as base,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { assertServerMajor, readServerConfig, type ServerConfig } from './server';
import { NO_UPDATE_CHECK_ENV } from '../../../src/main/update-checker';

/**
 * How to start the app: the built `dist/` by default, or the installed
 * executable named by `JT_E2E_APP` (the packaged check in CI).
 */
export function launchOptions(userDataDir: string, env: NodeJS.ProcessEnv = process.env) {
  const executablePath = env.JT_E2E_APP;
  return {
    ...(executablePath ? { executablePath } : {}),
    args: [
      ...(executablePath ? [] : [join(__dirname, '..', '..', '..', 'dist', 'main', 'index.js')]),
      `--user-data-dir=${userDataDir}`,
      // GitHub's Linux runners cannot set up Chromium's SUID sandbox.
      ...(process.platform === 'linux' && env.CI ? ['--no-sandbox'] : []),
    ],
    // An installed app would ping the update server and be counted as a user.
    env: { ...env, NODE_ENV: 'test', [NO_UPDATE_CHECK_ENV]: '1' },
  };
}

/** Starts the app with all of its state under `userDataDir`. */
export function launchApp(userDataDir: string): Promise<ElectronApplication> {
  return electron.launch(launchOptions(userDataDir) as Parameters<typeof electron.launch>[0]);
}

/**
 * The sync destination of a scenario. A temporary folder by default. The
 * packaged check points it at a disk it created: `JT_E2E_DEST` is used as it is
 * and never removed, `JT_E2E_DEST_PARENT` holds the temporary folder.
 */
export function destination(env: NodeJS.ProcessEnv = process.env) {
  if (env.JT_E2E_DEST) return { dir: env.JT_E2E_DEST, temporary: false };
  const parent = env.JT_E2E_DEST_PARENT || tmpdir();
  return { dir: mkdtempSync(join(parent, 'jt-e2e-dest-')), temporary: true };
}

interface AppFixtures {
  userDataDir: string;
  destDir: string;
  serverConfig: ServerConfig;
  app: ElectronApplication;
  page: Page;
}

// Remembers which versions have already been version-checked in this process
// so the preflight costs one HTTP round-trip per version, not one per test.
const verifiedVersions = new Set<string>();

export const test = base.extend<
  AppFixtures & {
    jellyfinVersion: string;
    jellyfinExpectedMajor: number;
    serverVersionGuard: void;
  }
>({
  // Identifies which .server.<version>.json the fixtures should resolve.
  // Each project in playwright.config.ts overrides this via `use.jellyfinVersion`.
  jellyfinVersion: ['12.4', { option: true }],
  jellyfinExpectedMajor: [12, { option: true }],

  // Preflight: prove the server answering on this project's URL really is the
  // expected Jellyfin major before any test connects to it. globalSetup does
  // this too, but only for single-project runs — a multi-project run (plain
  // `pnpm test:e2e`) resolves no target and skips it, so without this fixture
  // a misrouted .server.<version>.json would let 12.4 specs go green against 10.11.
  serverVersionGuard: [
    async ({ jellyfinVersion, jellyfinExpectedMajor }, use) => {
      if (!verifiedVersions.has(jellyfinVersion)) {
        await assertServerMajor(jellyfinVersion, jellyfinExpectedMajor);
        verifiedVersions.add(jellyfinVersion);
      }
      await use();
    },
    { auto: true },
  ],

  // Electron honours Chromium's --user-data-dir, which relocates
  // app.getPath('userData') and with it jellytunes.db, session.enc and
  // preferences.json. One temp dir per scenario means zero shared state.
  // eslint-disable-next-line no-empty-pattern
  userDataDir: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'jt-e2e-userdata-'));
    await use(dir);
    rmSync(dir, { recursive: true, force: true });
  },

  // eslint-disable-next-line no-empty-pattern
  destDir: async ({}, use) => {
    const { dir, temporary } = destination();
    await use(dir);
    if (temporary) rmSync(dir, { recursive: true, force: true });
  },

  // Reads the per-version server config so each project's spec uses the
  // right URL + API key without falling back to the legacy .server.json.
  serverConfig: async ({ jellyfinVersion }, use) => {
    await use(readServerConfig(jellyfinVersion));
  },

  app: async ({ userDataDir }, use) => {
    const app = await launchApp(userDataDir);
    await use(app);
    await app.close();
  },

  page: async ({ app }, use) => {
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await use(page);
  },
});

export { expect } from '@playwright/test';

/**
 * ORAIN-0679: which auth flow `login()` drives.
 *
 * - `'apikey'` (default) — E1 regression sentinel and every existing scenario.
 *   Switches the LoginScreen into apikey mode via the toggle, fills the two
 *   fields, then handles the user selector if the server returns a public user
 *   list instead of identifying the user directly.
 * - `'password'` — the default (ORAIN-0679) username+password flow. Fills the
 *   three fields and goes straight to the library (the accessToken identifies
 *   the user, so no selector).
 */
export type AuthMode = 'apikey' | 'password';

export async function login(
  page: Page,
  serverConfig: ServerConfig,
  mode: AuthMode = 'apikey',
): Promise<void> {
  const { url, apiKey } = serverConfig;
  await page.getByTestId('auth-screen').waitFor({ state: 'visible', timeout: 30_000 });

  if (mode === 'password') {
    const { username, password } = serverConfig;
    if (!username || !password) {
      throw new Error(
        "login(page, serverConfig, 'password') requires serverConfig.username and " +
          'serverConfig.password. provision.mjs writes both — re-run ' +
          '`bash tests/e2e/docker/rebuild.sh <version>` to regenerate ' +
          '.server.<version>.json.',
      );
    }
    // ORAIN-0679: password mode is now the default — no toggle click needed
    await page.getByTestId('server-url-input').fill(url);
    await page.getByTestId('username-input').fill(username);
    await page.getByTestId('password-input').fill(password);
    await page.getByTestId('connect-button').click();
    await page.getByTestId('library-content').waitFor({ state: 'visible', timeout: 30_000 });
    return;
  }

  // ORAIN-0679: apikey is no longer the default — switch to it via the toggle first
  await page.getByTestId('mode-toggle-apikey').click();
  await page.getByTestId('server-url-input').fill(url);
  await page.getByTestId('api-key-input').fill(apiKey);
  await page.getByTestId('connect-button').click();

  const userSelectorAppeared = await page
    .getByTestId('user-selector-screen')
    .waitFor({ state: 'visible', timeout: 5000 })
    .then(() => true)
    .catch(() => false);

  if (userSelectorAppeared) {
    await page.getByTestId('user-option').first().click();
  }

  await page.getByTestId('library-content').waitFor({ state: 'visible', timeout: 30_000 });
}
