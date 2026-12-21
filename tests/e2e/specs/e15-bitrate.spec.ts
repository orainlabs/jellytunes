import { execFileSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ffprobe from '@ffprobe-installer/ffprobe';
import { test, expect, login } from '../support/app';
import {
  addDestination,
  dismissSyncSuccessModal,
  listTree,
  selectAlbum,
  deviceEntry,
} from '../support/actions';
import type { Page } from '@playwright/test';

/**
 * E15: changing the bitrate re-encodes the MP3s already on the device (#71).
 */

function audioBitrate(file: string): number {
  const out = execFileSync(ffprobe.path, [
    '-v',
    'error',
    '-select_streams',
    'a:0',
    '-show_entries',
    'stream=bit_rate',
    '-of',
    'default=nw=1:nk=1',
    file,
  ]);
  return Number(out.toString().trim());
}

test.beforeAll(() => {
  // @ffprobe-installer publishes its binary as mode 644.
  if ((statSync(ffprobe.path).mode & 0o111) === 0) chmodSync(ffprobe.path, 0o755);
});

async function openPreview(page: Page): Promise<void> {
  await page.getByTestId('sync-button').click();
  await page.getByTestId('sync-preview-modal').waitFor({ state: 'visible', timeout: 20_000 });
}

async function confirmAndFinish(page: Page): Promise<void> {
  await page.getByTestId('confirm-sync-button').click();
  await expect(page.getByRole('heading', { name: /^Sync complete$/i })).toBeVisible({
    timeout: 180_000,
  });
  await dismissSyncSuccessModal(page);
  await page.getByTestId('sync-panel').waitFor({ state: 'visible', timeout: 15_000 });
}

test('E15: a 320k to 128k change re-encodes the files on the device', async ({
  page,
  app,
  destDir,
  serverConfig,
}) => {
  await login(page, serverConfig);
  await addDestination(page, app, destDir);
  await selectAlbum(page, 'Album Alpha');
  await deviceEntry(page, destDir).click();
  await page.getByTestId('sync-panel').waitFor({ state: 'visible', timeout: 15_000 });

  await page.getByTestId('mp3-toggle').click();
  await page.getByRole('button', { name: '320k', exact: true }).click();
  await openPreview(page);
  await confirmAndFinish(page);

  const files = () => listTree(destDir).filter((f) => f.endsWith('.mp3'));
  const first = files();
  expect(first).toHaveLength(3);
  for (const rel of first) {
    expect(audioBitrate(join(destDir, rel)), rel).toBeGreaterThan(300_000);
  }

  await page.getByRole('button', { name: '128k', exact: true }).click();
  // The device is compared again in the background after the change.
  await expect(async () => {
    await openPreview(page);
    try {
      await expect(page.getByTestId('preview-updated-tracks-section')).toContainText('3 tracks', {
        timeout: 1_000,
      });
    } catch (error) {
      await page.getByTestId('cancel-preview-button').click();
      throw error;
    }
  }).toPass({ timeout: 60_000 });
  await confirmAndFinish(page);

  expect(files()).toEqual(first);
  for (const rel of first) {
    expect(audioBitrate(join(destDir, rel)), rel).toBeLessThan(140_000);
  }
});
