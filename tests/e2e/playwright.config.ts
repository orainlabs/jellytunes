import { defineConfig } from '@playwright/test';

// One entry per Jellyfin version under test: exact versions, not lineage labels.
// 12.4 is the main target; 10.11.11 is the last of the old line.
const SERVERS = [
  { version: '10.11.11', project: 'jellyfin-10.11.11', port: 8096, major: 10 },
  { version: '12.4', project: 'jellyfin-12.4', port: 8097, major: 12 },
];

// Projects named on the command line (`--project=jellyfin-12.4`), if any.
const selected = process.argv.flatMap((a, i, all) =>
  a.startsWith('--project=') ? [a.slice(10)] : a === '--project' && all[i + 1] ? [all[i + 1]] : [],
);

export default defineConfig({
  testDir: './specs',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  // Scenarios share one Jellyfin and one Docker port; serial keeps them honest.
  // This holds per-project. Projects themselves run in parallel by default.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  globalSetup: './support/global-setup.ts',
  globalSetupTimeout: 120_000,
  reporter: [['list'], ['html', { outputFolder: './report', open: 'never' }]],
  outputDir: './.artifacts',
  // `webServer` is a top-level option, so it cannot live inside a project
  // entry. Start only the containers of the projects being run: CI runs one
  // version per job, and a local run without --project starts both. With
  // distinct compose project names (`name:` in each compose file) they coexist
  // on 8096 / 8097. `reuseExistingServer` makes an already-running one a no-op.
  // E2E_EXTERNAL_SERVER: the server is already running without Docker (the Windows runner).
  webServer: SERVERS.filter(
    (s) =>
      !process.env.E2E_EXTERNAL_SERVER && (selected.length === 0 || selected.includes(s.project)),
  ).map((s) => ({
    command: `docker compose -f docker-compose.${s.version}.yml up --wait`,
    url: `http://127.0.0.1:${s.port}/System/Info/Public`,
    reuseExistingServer: true,
    timeout: 120_000,
    stdout: 'pipe' as const,
    stderr: 'pipe' as const,
  })),
  projects: SERVERS.map((s) => ({
    name: s.project,
    use: {
      baseURL: `http://127.0.0.1:${s.port}`,
      jellyfinVersion: s.version,
      jellyfinExpectedMajor: s.major,
    },
  })),
});
