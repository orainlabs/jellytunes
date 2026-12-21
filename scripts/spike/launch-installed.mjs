// Can Playwright drive the installed executable?
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';

const executablePath = process.argv[2];
const userData = mkdtempSync(join(tmpdir(), 'jt-spike-'));
const app = await electron.launch({
  executablePath,
  args: [`--user-data-dir=${userData}`],
  env: { ...process.env, NODE_ENV: 'test' },
  timeout: 60_000,
});
const page = await app.firstWindow();
await page.getByTestId('auth-screen').waitFor({ state: 'visible', timeout: 60_000 });
console.log('packaged:', await app.evaluate(({ app }) => app.isPackaged));
console.log('OK: Playwright drives', executablePath);
await app.close();
