import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The app ships for macOS, Windows and Linux, so the unit tests run on all
 * three. `pr-gate` needs the whole `test` matrix, which makes each platform
 * required.
 */
const workflow = readFileSync(join('.github', 'workflows', 'checks.yml'), 'utf8');

describe('Checks workflow platforms', () => {
  it('runs the test job on Linux, Windows and macOS', () => {
    const matrix = workflow.match(/^\s*os: \[(.+)\]\s*$/m)?.[1] ?? '';
    const runners = matrix.split(',').map((runner) => runner.trim());

    expect(runners).toEqual(['ubuntu-latest', 'windows-latest', 'macos-latest']);
  });
});
