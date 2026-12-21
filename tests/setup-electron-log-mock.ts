/**
 * Global setup: replace electron-log in every unit test. The real module writes
 * to the developer's own main.log. A test can still declare its own
 * `vi.mock('electron-log', ...)`, which takes precedence.
 */
import { vi } from 'vitest';

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));
