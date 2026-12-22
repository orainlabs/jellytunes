import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect, launchApp, login } from '../support/app';
import {
  addDestination,
  deviceEntry,
  dismissSyncSuccessModal,
  listTree,
  selectLibraryItem,
} from '../support/actions';
import { buildAuthHeader } from '../support/auth-headers';
import type { ServerConfig } from '../support/server';
import { hashTree, seedUserFiles, userFilePaths } from '../support/user-files';

// A track renamed on the server and a folder that left it (#57), against a real
// Jellyfin. The scenario brings its own files and playlist: Jellyfin drops a
// renamed track from a playlist for good, so the baked ones must not be touched.

const FIXTURES = join(__dirname, '..', 'fixtures');
const MUSIC = join(FIXTURES, 'music');
const SOURCE = join(MUSIC, 'Test Artist B', 'Album Gamma');
const KEPT = join(MUSIC, 'E17 Kept', 'Album');
const GONE = join(MUSIC, 'E17 Gone', 'Album');
const AWAY = join(FIXTURES, '.e17-away');
const PLAYLIST = 'E17 Playlist';

const ONE = '01 - Kept One.flac';
const ONE_RENAMED = '01 - Kept One renamed.flac';
const TWO = '02 - Kept Two.flac';
const LONE = '01 - Gone One.flac';

async function api<T>(server: ServerConfig, path: string, method = 'GET', body?: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      'Authorization': buildAuthHeader({ token: server.apiKey }),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** File name → item id of the scenario's tracks, as the server has them now. */
async function serverTracks(server: ServerConfig): Promise<Map<string, string>> {
  const { Items } = await api<{ Items: { Id: string; Path: string }[] }>(
    server,
    '/Items?IncludeItemTypes=Audio&Recursive=true&Fields=Path',
  );
  return new Map(
    Items.filter((i) => /[\\/]E17 (Kept|Gone)[\\/]/.test(i.Path)).map((i) => [
      i.Path.split(/[\\/]/).pop()!,
      i.Id,
    ]),
  );
}

async function rescan(server: ServerConfig, expected: string[]): Promise<Map<string, string>> {
  await api(server, '/Library/Refresh', 'POST');
  await expect
    .poll(async () => [...(await serverTracks(server)).keys()].sort(), { timeout: 90_000 })
    .toEqual([...expected].sort());
  return serverTracks(server);
}

/** The scenario's audio files on the device, by name. */
const onDevice = (dest: string): string[] =>
  listTree(dest)
    .filter((f) => / - (Kept|Gone) /.test(f))
    .map((f) => basename(f))
    .sort();

/** File names of the playlist's tracks, as the server lists them now. */
async function playlistTracks(server: ServerConfig, id: string): Promise<string[]> {
  const { Items } = await api<{ Items: { Path: string }[] }>(
    server,
    `/Playlists/${id}/Items?userId=${server.userId}&Fields=Path`,
  );
  return Items.map((i) => i.Path.split(/[\\/]/).pop()!).sort();
}

async function openPreview(page: Page, destDir: string): Promise<void> {
  await deviceEntry(page, destDir).click();
  await page.getByTestId('sync-panel').waitFor({ state: 'visible', timeout: 15_000 });
  await page.getByTestId('sync-button').click();
  await page.getByTestId('sync-preview-modal').waitFor({ state: 'visible', timeout: 30_000 });
}

async function confirm(page: Page): Promise<void> {
  await page.getByTestId('confirm-sync-button').click();
  await expect(page.getByRole('heading', { name: /^Sync complete$/i })).toBeVisible({
    timeout: 180_000,
  });
  await dismissSyncSuccessModal(page);
}

test('E17: tracks removed on the server leave the device once confirmed', async ({
  userDataDir,
  destDir,
  serverConfig,
}) => {
  test.setTimeout(600_000);

  mkdirSync(KEPT, { recursive: true });
  mkdirSync(GONE, { recursive: true });
  copyFileSync(join(SOURCE, '01 - Gamma One.flac'), join(KEPT, ONE));
  copyFileSync(join(SOURCE, '02 - Gamma Two.flac'), join(KEPT, TWO));
  copyFileSync(join(SOURCE, '03 - Gamma Three.flac'), join(GONE, LONE));

  seedUserFiles(destDir);
  const original = hashTree(destDir, userFilePaths);
  let playlistId = '';
  let app: ElectronApplication | undefined;
  try {
    const ids = await rescan(serverConfig, [ONE, TWO, LONE]);
    ({ Id: playlistId } = await api<{ Id: string }>(serverConfig, '/Playlists', 'POST', {
      Name: PLAYLIST,
      Ids: [ids.get(ONE), ids.get(TWO), ids.get(LONE)],
      UserId: serverConfig.userId,
      MediaType: 'Audio',
    }));

    app = await launchApp(userDataDir);
    let page = await app.firstWindow();
    await login(page, serverConfig);
    await addDestination(page, app, destDir);
    await selectLibraryItem(page, 'playlists', PLAYLIST);
    await openPreview(page, destDir);
    await confirm(page);
    expect(onDevice(destDir)).toEqual([LONE, ONE, TWO].sort());

    // On the server: one file renamed and put back in the playlist, one folder gone.
    renameSync(join(KEPT, ONE), join(KEPT, ONE_RENAMED));
    renameSync(join(MUSIC, 'E17 Gone'), AWAY);
    const after = await rescan(serverConfig, [ONE_RENAMED, TWO]);
    await api(
      serverConfig,
      `/Playlists/${playlistId}/Items?ids=${after.get(ONE_RENAMED)}&userId=${serverConfig.userId}`,
      'POST',
    );
    await expect
      .poll(() => playlistTracks(serverConfig, playlistId))
      .toEqual([ONE_RENAMED, TWO].sort());

    // A relaunch, so nothing of the old library is left in the app.
    await app.close();
    app = await launchApp(userDataDir);
    page = await app.firstWindow();
    const auth = page.getByTestId('auth-screen');
    await expect(auth.or(page.getByTestId('library-content')).first()).toBeVisible({
      timeout: 30_000,
    });
    if (await auth.isVisible()) await login(page, serverConfig);

    const section = page.getByTestId('preview-removed-on-server');
    const folderBox = () =>
      section.getByRole('checkbox', { name: /Folder no longer on the server/ });

    await openPreview(page, destDir);
    await expect(section).toContainText('will be deleted from this device', { timeout: 30_000 });
    await expect(section).toContainText(ONE);
    await expect(folderBox()).not.toBeChecked();
    await confirm(page);

    const seen = JSON.stringify({
      server: await playlistTracks(serverConfig, playlistId),
      device: listTree(destDir).filter((f) => !userFilePaths.includes(f)),
    });
    expect(onDevice(destDir), seen).toEqual([LONE, ONE_RENAMED, TWO].sort());
    const [playlistFile] = listTree(destDir).filter((f) => f === `${PLAYLIST}.m3u8`);
    const listed = readFileSync(join(destDir, playlistFile), 'utf8')
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => basename(line))
      .sort();
    expect(listed).toEqual([ONE_RENAMED, TWO].sort());

    await openPreview(page, destDir);
    await folderBox().check({ timeout: 30_000 });
    await confirm(page);

    expect(onDevice(destDir)).toEqual([ONE_RENAMED, TWO].sort());
    expect(hashTree(destDir, userFilePaths)).toEqual(original);
  } finally {
    await app?.close();
    if (playlistId) await api(serverConfig, `/Items/${playlistId}`, 'DELETE').catch(() => {});
    for (const dir of [join(MUSIC, 'E17 Kept'), join(MUSIC, 'E17 Gone'), AWAY]) {
      rmSync(dir, { recursive: true, force: true });
    }
    await rescan(serverConfig, []);
  }
});
