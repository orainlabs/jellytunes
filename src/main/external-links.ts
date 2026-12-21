/** Where the app window may send a link: see restrictExternalNavigation. */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

export interface RestrictableWebContents {
  getURL(): string;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
  on(
    event: 'will-navigate',
    listener: (event: { preventDefault: () => void }, url: string) => void,
  ): unknown;
}

/**
 * New windows are never opened in the app: web and mail links go to the system,
 * anything else is ignored. The window itself can only reload its own page.
 */
export function restrictExternalNavigation(
  contents: RestrictableWebContents,
  openExternal: (url: string) => Promise<void>,
  log: { warn: (message: string) => void },
): void {
  contents.setWindowOpenHandler(({ url }) => {
    const protocol = URL.canParse(url) ? new URL(url).protocol : null;
    if (protocol && ALLOWED_PROTOCOLS.has(protocol)) void openExternal(url);
    else log.warn(`Link not opened, unsupported scheme: ${protocol ?? 'invalid URL'}`);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (url !== contents.getURL()) event.preventDefault();
  });
}
