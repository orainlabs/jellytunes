import { describe, it, expect, vi } from 'vitest';
import { createStorageGate } from './storage-gate';

function makeFakeWindow() {
  const handlers = new Map<string, () => void>();
  const once = (event: string, handler: () => void) => {
    handlers.set(event, handler);
  };
  return {
    win: { once, webContents: { once } },
    emit: (event: string) => handlers.get(event)?.(),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup(init = vi.fn(async () => 'provider')) {
  const log = { info: vi.fn() };
  const gate = createStorageGate(init, log);
  const fake = makeFakeWindow();
  gate.watch(fake.win);
  const settled = vi.fn();
  void gate.ready.then(settled);
  return { gate, init, settled, log, ...fake };
}

// The keychain call blocks the main process. Made while the first page is still
// loading, it can leave the window blank for good.
describe('createStorageGate', () => {
  it.each(['show', 'did-finish-load'])('does not start on "%s" alone', async (event) => {
    const { init, settled, emit } = setup();

    emit(event);
    await tick();

    expect(init).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
  });

  it.each([
    ['show', 'did-finish-load'],
    ['did-finish-load', 'show'],
  ])('starts once after "%s" then "%s" and resolves to the result', async (first, second) => {
    const { init, settled, emit } = setup();

    emit(first);
    emit(second);
    await tick();

    expect(init).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledWith('provider');
  });

  it('does not start again for a second window', async () => {
    const { gate, init, emit } = setup();
    emit('show');
    emit('did-finish-load');
    const second = makeFakeWindow();
    gate.watch(second.win);

    second.emit('show');
    second.emit('did-finish-load');
    await tick();

    expect(init).toHaveBeenCalledTimes(1);
  });

  it('resolves to null when the init fails, so nothing waits forever', async () => {
    const { settled, emit } = setup(
      vi.fn(async (): Promise<string> => {
        throw new Error('boom');
      }),
    );

    emit('show');
    emit('did-finish-load');
    await tick();

    expect(settled).toHaveBeenCalledWith(null);
  });

  // macOS: closing the window keeps the app alive and 'activate' makes another.
  it('opens through a later window when the first one closed too early', async () => {
    const { gate, init, settled, emit } = setup();
    emit('did-finish-load');
    const second = makeFakeWindow();
    gate.watch(second.win);

    second.emit('did-finish-load');
    second.emit('show');
    await tick();

    expect(init).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledWith('provider');
  });

  it('does not add up events from different windows', async () => {
    const { gate, init, emit } = setup();
    emit('show');
    const second = makeFakeWindow();
    gate.watch(second.win);

    second.emit('did-finish-load');
    await tick();

    expect(init).not.toHaveBeenCalled();
  });

  // A missing line in a user's main.log says the gate never opened.
  it('logs one line with the wait when it opens', async () => {
    const { log, emit } = setup();

    emit('show');
    emit('did-finish-load');
    await tick();

    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0][0]).toMatch(
      /^Session storage init after load\+show, waited \d+ ms$/,
    );
  });
});
