import { _electron as electron } from '@playwright/test';
import { execSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const RUNS = 300;
const sql = readFileSync('tests/e2e/support/old-schemas/v0.3.0.sql', 'utf8');
const logs = (dir) =>
  readdirSync(dir, { recursive: true })
    .filter((f) => f.endsWith('.log'))
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n');
const sh = (cmd) => {
  try {
    console.log(execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch (e) {
    console.log(String(e.stdout ?? e));
  }
};

let hangs = 0;
let lateLoads = 0;
for (let i = 0; i < RUNS && hangs < 5; i++) {
  const dir = mkdtempSync(join(tmpdir(), 'jt-loop-'));
  const db = new DatabaseSync(join(dir, 'jellytunes.db'));
  db.exec(sql);
  db.close();
  const app = await electron.launch({
    args: [resolve('dist/main/index.js'), `--user-data-dir=${dir}`, '--no-sandbox'],
    env: { ...process.env, NODE_ENV: 'test' },
  });
  const pid = app.process().pid;
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  const closed = await Promise.race([
    app.close().then(() => true),
    new Promise((r) => setTimeout(() => r(false), 30_000)),
  ]);
  const log = logs(dir);
  const quitAt = log.indexOf('TRACE before-quit');
  if (quitAt >= 0 && log.indexOf('TRACE did-finish-load') > quitAt) lateLoads++;
  if (!closed) {
    hangs++;
    console.log(`=== HANG at run ${i}, pid ${pid}`);
    console.log(log.split('\n').filter((l) => l.includes('TRACE')).join('\n'));
    if (hangs === 1) sh(`ps -T -o pid,tid,stat,wchan:32,comm -p ${pid}`);
    if (hangs === 1) sh(`sudo gdb -p ${pid} -batch -ex "thread apply all bt 14" 2>&1`);
    app.process().kill('SIGKILL');
  }
  rmSync(dir, { recursive: true, force: true });
}
console.log(`hangs=${hangs} did-finish-load-after-before-quit=${lateLoads}`);
