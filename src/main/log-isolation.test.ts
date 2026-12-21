/**
 * The suite must never write into the developer's real main.log: any test that
 * reaches a module logging through electron-log gets the global mock.
 */
import log from 'electron-log';
import { describe, expect, it, vi } from 'vitest';

describe('electron-log in unit tests', () => {
  it('is mocked by default, so no test writes to the real log file', () => {
    for (const level of ['info', 'warn', 'error', 'debug'] as const) {
      expect(vi.isMockFunction(log[level]), level).toBe(true);
    }
  });
});
