import { describe, it, expect, vi } from 'vitest';
import { restrictExternalNavigation, type RestrictableWebContents } from './external-links';

function setup(currentUrl = 'file:///app/renderer/index.html') {
  let openHandler: ((details: { url: string }) => { action: 'deny' }) | undefined;
  let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
  const contents: RestrictableWebContents = {
    getURL: () => currentUrl,
    setWindowOpenHandler: (handler) => {
      openHandler = handler;
    },
    on: (_event, listener) => {
      navigate = listener;
    },
  };
  const openExternal = vi.fn(async () => {});
  const warn = vi.fn();
  restrictExternalNavigation(contents, openExternal, { warn });
  return {
    open: (url: string) => openHandler!({ url }),
    navigate: (url: string) => {
      const preventDefault = vi.fn();
      navigate!({ preventDefault }, url);
      return preventDefault;
    },
    openExternal,
    warn,
  };
}

describe('restrictExternalNavigation', () => {
  it.each([
    'https://github.com/orainlabs/jellytunes',
    'https://ko-fi.com/orainlabs',
    'http://example.com/',
    'mailto:hi@orainlabs.dev',
  ])('opens %s in the system and never in the app', (url) => {
    const { open, openExternal } = setup();
    expect(open(url)).toEqual({ action: 'deny' });
    expect(openExternal).toHaveBeenCalledWith(url);
  });

  it.each(['file:///etc/hosts', 'javascript:void(0)', 'smb://host/share', 'not a url', ''])(
    'does not open %j',
    (url) => {
      const { open, openExternal, warn } = setup();
      expect(open(url)).toEqual({ action: 'deny' });
      expect(openExternal).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );

  it('blocks navigating the window away from the app', () => {
    const { navigate } = setup();
    expect(navigate('https://example.com/')).toHaveBeenCalled();
    expect(navigate('file:///app/renderer/other.html')).toHaveBeenCalled();
  });

  it('allows the app page to reload itself', () => {
    const { navigate } = setup('http://localhost:5173/');
    expect(navigate('http://localhost:5173/')).not.toHaveBeenCalled();
  });
});
