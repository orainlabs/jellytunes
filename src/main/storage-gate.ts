/**
 * Holds back the session-storage init until a window is on screen with its page
 * loaded.
 *
 * On macOS the first safeStorage call can raise a keychain prompt and blocks the
 * main process until the user answers. Made during the first page load, a block
 * of 16 s or more restarts Chromium's network service, the load is lost and the
 * window stays blank.
 */

/** Minimal subset of the BrowserWindow surface this module touches. */
export interface GatedWindow {
  once(event: 'show', handler: () => void): void;
  webContents: {
    once(event: 'did-finish-load', handler: () => void): void;
  };
}

export interface StorageGate<T> {
  /** Result of the one init; `null` if it failed. */
  ready: Promise<T | null>;
  /** Call for every window created: whichever gets there first starts the init. */
  watch(window: GatedWindow): void;
}

export function createStorageGate<T>(
  init: () => Promise<T | null>,
  log: { info(message: string): void },
): StorageGate<T> {
  let resolve!: (value: T | null) => void;
  const ready = new Promise<T | null>((r) => {
    resolve = r;
  });
  const createdAt = Date.now();
  let started = false;

  const start = (): void => {
    if (started) return;
    started = true;
    log.info(`Session storage init after load+show, waited ${Date.now() - createdAt} ms`);
    init().then(resolve, () => resolve(null));
  };

  return {
    ready,
    watch(window) {
      let shown = false;
      let loaded = false;
      window.once('show', () => {
        shown = true;
        if (loaded) start();
      });
      window.webContents.once('did-finish-load', () => {
        loaded = true;
        if (shown) start();
      });
    },
  };
}
