// Proof for PR #55, not for merge: sync with the released build, install the fix over it, resync.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import { test, expect, launchApp, login } from '../support/app';
import {
  addDestination,
  deviceSelector,
  dismissSyncSuccessModal,
  listTree,
  selectAlbum,
  selectLibraryItem,
} from '../support/actions';

const phase = process.env.PROOF_PHASE;
const root = process.env.PROOF_DIR ?? '';
const dest = join(root, 'dest');
const userData = join(root, 'userdata');
const music = join(__dirname, '..', 'fixtures', 'music');

const userFiles = ['holiday.mp3', 'notes.txt'];
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
/** Hash of the decoded audio: tags and embedded art do not change it. */
const audio = (file: string) =>
  execFileSync(ffmpeg.path, ['-v', 'error', '-i', file, '-map', '0:a', '-f', 'md5', '-'])
    .toString()
    .trim();

const pairs = [
  [
    'music/Test Artist D/Album Epsilon/01 - Intro.flac',
    'Test Artist D/Album Epsilon/01 - Intro.flac',
  ],
  ['music/Test Artist D/Album Zeta/01 - Intro.flac', 'Test Artist D/Album Zeta/01 - Intro.flac'],
];
const alpha = ['01 - Alpha One.flac', '02 - Alpha Two.flac', '03 - Alpha Three.flac'];

test('proof: upgrade over a flat sync', async ({ serverConfig }) => {
  test.skip(!phase, 'only in the proof workflow');
  test.setTimeout(600_000);
  mkdirSync(dest, { recursive: true });
  if (phase === 'before') {
    for (const name of userFiles) writeFileSync(join(dest, name), `user file ${name}`);
    writeFileSync(
      join(root, 'user-hashes.json'),
      JSON.stringify(userFiles.map((n) => sha(join(dest, n)))),
    );
  }

  const app = await launchApp(userData);
  try {
    const page = await app.firstWindow();
    const library = page.getByTestId('library-content');
    const auth = page.getByTestId('auth-screen');
    await expect(library.or(auth).first()).toBeVisible({ timeout: 60_000 });
    if (await auth.isVisible()) await login(page, serverConfig);

    if (phase === 'before') {
      await addDestination(page, app, dest);
      await selectAlbum(page, 'Album Alpha');
      await selectLibraryItem(page, 'artists', 'Test Artist D');
    }
    await page.locator(deviceSelector(dest)).click();
    await page.getByTestId('sync-panel').waitFor({ state: 'visible', timeout: 30_000 });
    await page.getByTestId('sync-button').click();
    const modal = page.getByTestId('sync-preview-modal');
    await modal.waitFor({ state: 'visible', timeout: 60_000 });
    await page.waitForTimeout(5_000);
    console.log(`[${phase}] preview:`, (await modal.innerText()).replace(/\s+/g, ' '));
    await page.getByTestId('confirm-sync-button').click();
    await dismissSyncSuccessModal(page);
    await page.waitForTimeout(10_000);
  } finally {
    await app.close();
  }

  const tree = listTree(dest);
  console.log(`[${phase}] tree:\n  ${tree.join('\n  ')}`);
  for (const f of tree.filter((f) => f.endsWith('Intro.flac'))) {
    console.log(`[${phase}] ${f} -> ${audio(join(dest, f))}`);
  }
  for (const [, source] of pairs) console.log(`source ${source} -> ${audio(join(music, source))}`);

  const hashes = JSON.parse(readFileSync(join(root, 'user-hashes.json'), 'utf8')) as string[];
  expect(userFiles.map((n) => sha(join(dest, n)))).toEqual(hashes);

  if (phase === 'before') {
    // The bug as released: flat, and the same-named pair collapsed into one file.
    expect(tree).toEqual([...alpha, '01 - Intro.flac', ...userFiles].sort());
    return;
  }
  expect(tree).toEqual(
    [
      ...alpha.map((f) => `music/Test Artist A/Album Alpha/${f}`),
      ...pairs.map(([target]) => target),
      ...userFiles,
    ].sort(),
  );
  for (const [target, source] of pairs) {
    expect(audio(join(dest, target))).toBe(audio(join(music, source)));
  }
});
