import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

const SCRIPT = 'tests/e2e/macos/virtual-disk.sh';

function run(args: string[], env: Record<string, string>) {
  return spawnSync('bash', [SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8',
  });
}

// Only refusals are run here: each must exit before anything touches a disk.
describe.skipIf(process.platform === 'win32')('virtual-disk.sh', () => {
  it('refuses to run outside GitHub Actions', () => {
    const result = run(['fat32'], { RUNNER_TEMP: tmpdir() });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Refusing');
  });

  it('refuses a filesystem it was not written for', () => {
    const result = run(['apfs'], { GITHUB_ACTIONS: 'true', RUNNER_TEMP: tmpdir() });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Usage');
  });
});
