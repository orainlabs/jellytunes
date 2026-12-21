import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect, launchApp, login } from '../support/app';
import {
  addDestination,
  deviceEntry,
  deviceSelector,
  dismissSyncSuccessModal,
  listTree,
  selectAlbum,
  selectLibraryItem,
} from '../support/actions';
import type { ServerConfig } from '../support/server';
import { hashTree, seedUserFiles, userFilePaths } from '../support/user-files';

// One journey over a destination that already holds the user's files: sync,
// resync after a relaunch, deselect, then remove the folder with its music.
// Every file JellyTunes did not write must come out byte-identical.

const library = JSON.parse(
  readFileSync(join(__dirname, '..', 'fixtures', 'library.json'), 'utf8'),
) as { playlistName: string };

const ALPHA = 'music/Test Artist A/Album Alpha';
const BETA = 'music/Test Artist A/Album Beta';
const DELTA = 'music/Various Artists/Album Delta';
const ALPHA_THREE = `${ALPHA}/03 - Alpha Three.mp3`;
const BETA_TRACKS = [`${BETA}/01 - Beta One.mp3`, `${BETA}/02 - Beta Two.mp3`];
// Alpha Two is missing: the user's file already has its name.
const FIRST_SYNC_FILES = [`${ALPHA}/01 - Alpha One.mp3`, ALPHA_THREE, ...BETA_TRACKS];

async function openDevice(page: Page, destDir: string): Promise<void> {
  await deviceEntry(page, destDir).click();
  await page.getByTestId('sync-panel').waitFor({ state: 'visible', timeout: 15_000 });
}

/** A relaunch may restore the saved session or ask to log in again. */
async function ensureLoggedIn(page: Page, serverConfig: ServerConfig): Promise<void> {
  const auth = page.getByTestId('auth-screen');
  const content = page.getByTestId('library-content');
  await expect(auth.or(content).first()).toBeVisible({ timeout: 30_000 });
  if (await auth.isVisible()) await login(page, serverConfig);
}

/** Syncs the current selection and leaves the success modal open. */
async function sync(
  page: Page,
  destDir: string,
  checkPreview?: () => Promise<void>,
): Promise<void> {
  await openDevice(page, destDir);
  await page.getByTestId('sync-button').click();
  await page.getByTestId('sync-preview-modal').waitFor({ state: 'visible', timeout: 30_000 });
  await checkPreview?.();
  await page.getByTestId('confirm-sync-button').click();
  await expect(page.getByRole('heading', { name: /^Sync complete$/i })).toBeVisible({
    timeout: 180_000,
  });
}

async function expectLeftAsTheyWere(page: Page, files: '1 file' | '2 files'): Promise<void> {
  await expect(page.locator('p', { hasText: 'Left as they were:' })).toHaveText(
    `Left as they were: ${files} already on the device that JellyTunes did not create`,
  );
}

test('E13: the user’s own files at the destination survive sync, resync and removal', async ({
  userDataDir,
  destDir,
  serverConfig,
}) => {
  test.setTimeout(600_000);

  seedUserFiles(destDir);
  const original = hashTree(destDir, userFilePaths);
  const expectUserFilesIntact = (): void => {
    expect(hashTree(destDir, userFilePaths)).toEqual(original);
    expect(listTree(destDir).filter((f) => f.includes('.jtp-'))).toEqual([]);
  };
  const tree = (...appFiles: string[]): string[] => [...userFilePaths, ...appFiles].sort();

  let app: ElectronApplication = await launchApp(userDataDir);
  try {
    let page = await app.firstWindow();

    await test.step('A: first sync, MP3 and folder image', async () => {
      await login(page, serverConfig);
      await addDestination(page, app, destDir);
      await selectAlbum(page, 'Album Alpha');
      await selectAlbum(page, 'Album Beta');
      await openDevice(page, destDir);
      await page.getByTestId('mp3-toggle').click();
      await page.getByRole('button', { name: 'Folder image' }).click();

      await sync(page, destDir);
      await expectLeftAsTheyWere(page, '1 file');
      await dismissSyncSuccessModal(page);

      expect(listTree(destDir)).toEqual(tree(...FIRST_SYNC_FILES));
      expectUserFilesIntact();
    });

    const mtimes = (): number[] =>
      FIRST_SYNC_FILES.map((rel) => statSync(join(destDir, rel)).mtimeMs);
    const firstMtimes = mtimes();

    await test.step('B: relaunch and resync copies nothing', async () => {
      await app.close();
      app = await launchApp(userDataDir);
      page = await app.firstWindow();
      await ensureLoggedIn(page, serverConfig);

      // Alpha Two has no record, the user's file holds its path: the preview
      // counts it as new and the sync then leaves that file alone.
      await sync(page, destDir, async () => {
        await expect(page.getByTestId('preview-new-tracks-section')).toContainText('1 tracks');
        await expect(page.getByTestId('preview-already-synced-section')).toContainText('4 tracks');
        await expect(page.getByTestId('preview-total-row')).toContainText('5 tracks');
        await expect(page.getByTestId('preview-updated-tracks-section')).toBeHidden();
        await expect(page.getByTestId('preview-will-remove-section')).toBeHidden();
      });
      await expect(page.getByText('Copied:')).toBeHidden();
      await expectLeftAsTheyWere(page, '1 file');
      await dismissSyncSuccessModal(page);

      expect(listTree(destDir)).toEqual(tree(...FIRST_SYNC_FILES));
      expect(mtimes()).toEqual(firstMtimes);
      expectUserFilesIntact();
    });

    const afterDeselect = [`${ALPHA}/01 - Alpha One.mp3`, ALPHA_THREE];

    await test.step('C: deselecting an album removes only its synced tracks', async () => {
      await selectAlbum(page, 'Album Beta');
      await sync(page, destDir, async () => {
        await expect(page.getByTestId('preview-will-remove-section')).toContainText('2 tracks');
      });
      await dismissSyncSuccessModal(page);

      // The user's cover.jpg and notes keep the Album Beta folder.
      expect(listTree(destDir)).toEqual(tree(...afterDeselect));
      expectUserFilesIntact();
    });

    await test.step('D: a playlist with the same name as the user’s is not replaced', async () => {
      await selectLibraryItem(page, 'playlists', library.playlistName);
      await sync(page, destDir);
      // Alpha Two again, plus the playlist file.
      await expectLeftAsTheyWere(page, '2 files');
      await dismissSyncSuccessModal(page);

      expect(listTree(destDir)).toEqual(
        tree(...afterDeselect, BETA_TRACKS[0], `${DELTA}/01 - Delta One.mp3`),
      );
      expectUserFilesIntact();
    });

    await test.step('E: remove the folder and its synced music', async () => {
      // A synced track the user edited afterwards is theirs now.
      appendFileSync(join(destDir, ALPHA_THREE), 'edited by the user');
      const edited = hashTree(destDir, [ALPHA_THREE]);

      await openDevice(page, destDir);
      // A detected drive keeps its own entry after the folder is removed.
      const entries = page.locator(deviceSelector(destDir));
      const entriesAfter = /^([A-Za-z]:\\|\/Volumes\/[^/]+)$/.test(destDir) ? 1 : 0;
      await page.getByTestId('sync-panel').getByTitle('Remove folder').click();
      const modal = page.getByTestId('remove-folder-modal');
      await modal.getByRole('checkbox').check();
      await modal.getByRole('button', { name: 'Remove and delete files' }).click();

      await expect(modal).toBeHidden({ timeout: 60_000 });
      // The dialog closes before the files are deleted: wait for the files.
      // toPass also retries when a folder vanishes while it is being listed.
      await expect(() => expect(listTree(destDir)).toEqual(tree(ALPHA_THREE))).toPass({
        timeout: 60_000,
      });
      await expect(entries).toHaveCount(entriesAfter);
      await expect(page.getByText('Some files were not removed')).toHaveCount(0);
      expect(hashTree(destDir, [ALPHA_THREE])).toEqual(edited);
      expect(existsSync(join(destDir, DELTA))).toBe(false);
      expect(existsSync(join(destDir, 'music/Various Artists'))).toBe(false);
      expectUserFilesIntact();
    });
  } finally {
    await app.close();
  }
});
