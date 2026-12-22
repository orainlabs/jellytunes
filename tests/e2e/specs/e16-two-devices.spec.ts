import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, login } from '../support/app';
import {
  addDestination,
  confirmSyncFromPreview,
  deviceEntry,
  dismissSyncSuccessModal,
  listTree,
  selectAlbum,
} from '../support/actions';
import { createDrives } from '../support/drives';

const library = JSON.parse(
  readFileSync(join(__dirname, '..', 'fixtures', 'library.json'), 'utf8'),
) as { albumAlphaTree: string[] };

test('E16: two drives on one path keep their own state, one drive keeps it on a new path', async ({
  page,
  app,
  serverConfig,
}) => {
  test.setTimeout(300_000);
  const drives = createDrives();
  const treeIs = (path: string, tree: string[]) =>
    expect.poll(() => listTree(path), { timeout: 120_000 }).toEqual(tree);
  const open = async (path: string) => {
    await deviceEntry(page, path).click();
    await page.getByTestId('sync-panel').waitFor({ state: 'visible', timeout: 15_000 });
  };

  try {
    await login(page, serverConfig);

    let home = drives.mount('first', 'home');
    await addDestination(page, app, home);
    await selectAlbum(page, 'Album Alpha');
    await confirmSyncFromPreview(page, home, { newTracks: '3 tracks' });
    await treeIs(home, library.albumAlphaTree);
    await dismissSyncSuccessModal(page);

    // Another drive on the same path: nothing of the first one applies to it
    home = drives.mount('second', 'home');
    await open(home);
    await selectAlbum(page, 'Album Alpha');
    await confirmSyncFromPreview(page, home, { newTracks: '3 tracks' });
    await treeIs(home, library.albumAlphaTree);
    await dismissSyncSuccessModal(page);
    await selectAlbum(page, 'Album Alpha');
    await confirmSyncFromPreview(page, home, { willRemove: '3 tracks' });
    await treeIs(home, []);
    await dismissSyncSuccessModal(page);

    // The first drive is back: its files and its history are untouched
    home = drives.mount('first', 'home');
    await open(home);
    await treeIs(home, library.albumAlphaTree);

    // Swapped between the preview and the confirmation: nothing is written
    await page.getByTestId('sync-button').click();
    await expect(page.getByTestId('preview-already-synced-section')).toContainText('3 tracks');
    drives.mount('second', 'home');
    await page.getByTestId('confirm-sync-button').click();
    await expect(page.getByText(/different device/i).first()).toBeVisible({ timeout: 30_000 });
    expect(listTree(home)).toEqual([]);
    await dismissSyncSuccessModal(page);

    // The first drive again, on another path: it is still the same device
    const other = drives.mount('first', 'other');
    await addDestination(page, app, other);
    await confirmSyncFromPreview(page, other, { alreadySynced: '3 tracks' });
    await dismissSyncSuccessModal(page);
    await selectAlbum(page, 'Album Alpha');
    await confirmSyncFromPreview(page, other, { willRemove: '3 tracks' });
    await treeIs(other, []);
  } finally {
    drives.dispose();
  }
});
