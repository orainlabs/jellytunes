/**
 * FFmpeg and ffprobe fail on a Windows path longer than 259 characters, and the
 * sync writes to a hidden temporary name that can be longer than the final
 * name. On Windows every path handed to them uses the `\\?\` form; the user
 * never sees it.
 */
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createFFmpegConverter,
  ffmpegErrorMessage,
  stripNamespacePrefix,
  toFfmpegPath,
} from './sync-files';

const nodeRequire = createRequire(import.meta.url);

describe('toFfmpegPath', () => {
  it('adds the \\\\?\\ prefix and backslashes on win32', () => {
    expect(toFfmpegPath('R:/Music/Artist/Album/.jtp-aaaaa.mp3', 'win32')).toBe(
      '\\\\?\\R:\\Music\\Artist\\Album\\.jtp-aaaaa.mp3',
    );
  });

  it('turns a UNC share into the \\\\?\\UNC\\ form on win32', () => {
    expect(toFfmpegPath('\\\\nas\\share\\a.mp3', 'win32')).toBe('\\\\?\\UNC\\nas\\share\\a.mp3');
  });

  it('leaves a path unchanged off Windows', () => {
    expect(toFfmpegPath('/media/usb/Artist/a.mp3', 'linux')).toBe('/media/usb/Artist/a.mp3');
    expect(toFfmpegPath('/Volumes/USB/a.mp3', 'darwin')).toBe('/Volumes/USB/a.mp3');
  });
});

describe('the \\\\?\\ prefix stays out of what users see', () => {
  it('stripNamespacePrefix removes it', () => {
    expect(stripNamespacePrefix('failed for \\\\?\\R:\\a\\b.mp3')).toBe('failed for R:\\a\\b.mp3');
  });

  it('keeps the leading double backslash of a network share', () => {
    expect(stripNamespacePrefix('failed for \\\\?\\UNC\\nas\\share\\a.mp3')).toBe(
      'failed for \\\\nas\\share\\a.mp3',
    );
  });

  it('an FFmpeg error naming a \\\\?\\ path shows <path> and no prefix', () => {
    const msg = ffmpegErrorMessage(
      1,
      '\\\\?\\R:\\Music\\Artist\\.jtp-aaaaa.mp3: Permission denied',
    );
    expect(msg).not.toContain('\\\\?\\');
    expect(msg).not.toContain('R:');
    expect(msg).toContain('<path>');
  });
});

describe('the converter gives FFmpeg the namespaced path', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  // assertFilesystemPath uses the host's path rules, so the paths must be
  // absolute on the host that runs the test (drive letter on Windows).
  const root = process.platform === 'win32' ? 'R:/' : '/';
  const inFile = (n: string) => `${root}in/${n}`;
  const outFile = (n: string) => `${root}out/${n}`;
  // Stand-in for path.win32.toNamespacedPath: on a POSIX host the real one cannot
  // prefix a path that has no drive letter, so the test would prove nothing.
  const ns = (p: string) => `NS:${p}`;

  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
    vi.restoreAllMocks();
  });

  function captureArgs(platform: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.spyOn(nodeRequire('path').win32, 'toNamespacedPath').mockImplementation(((p: string) =>
      ns(p)) as never);
    const cp = nodeRequire('child_process');
    const calls: string[][] = [];
    vi.spyOn(cp, 'spawn').mockImplementation(((_cmd: string, args: string[]) => {
      calls.push(args);
      const proc = new EventEmitter() as EventEmitter & {
        stderr: EventEmitter;
        stdout: EventEmitter;
      };
      proc.stderr = new EventEmitter();
      proc.stdout = new EventEmitter();
      setImmediate(() => proc.emit('close', 0));
      return proc;
    }) as never);
    return calls;
  }

  it('convertToMp3 prefixes the input and the output on win32', async () => {
    const calls = captureArgs('win32');
    await createFFmpegConverter().convertToMp3(inFile('a.flac'), outFile('.jtp-aaaaa.mp3'), '192k');
    expect(calls[0]).toContain(ns(inFile('a.flac')));
    expect(calls[0][calls[0].length - 1]).toBe(ns(outFile('.jtp-aaaaa.mp3')));
  });

  it('convertToMp3 leaves both paths unchanged on linux', async () => {
    const calls = captureArgs('linux');
    await createFFmpegConverter().convertToMp3(inFile('a.flac'), outFile('.jtp-aaaaa.mp3'), '192k');
    expect(calls[0]).toContain(inFile('a.flac'));
    expect(calls[0][calls[0].length - 1]).toBe(outFile('.jtp-aaaaa.mp3'));
  });

  it('convertStreamToMp3 prefixes input and output on win32', async () => {
    const calls = captureArgs('win32');
    await createFFmpegConverter().convertStreamToMp3(
      inFile('a.flac'),
      outFile('.jtp-b.mp3'),
      '192k',
    );
    expect(calls[0]).toContain(`file:${ns(inFile('a.flac'))}`);
    expect(calls[0][calls[0].length - 1]).toBe(ns(outFile('.jtp-b.mp3')));
  });

  it('tagFile, stripCoverArt, embedLyrics and embedReplayGain prefix input and output on win32', async () => {
    const calls = captureArgs('win32');
    const c = createFFmpegConverter();
    await c.tagFile(inFile('a.mp3'), outFile('.jtp-c.mp3'), { title: 't' } as never);
    await c.stripCoverArt(inFile('a.mp3'), outFile('.jtp-d.mp3'));
    await c.embedLyrics(inFile('a.mp3'), outFile('.jtp-e.mp3'), 'la la', 'mp3');
    await c.embedReplayGain(
      inFile('a.mp3'),
      outFile('.jtp-f.mp3'),
      {
        trackGain: '-6 dB',
        trackPeak: '0.9',
      },
      'mp3',
    );
    expect(calls).toHaveLength(4);
    for (const args of calls) {
      expect(args[args.indexOf('-i') + 1]).toBe(ns(inFile('a.mp3')));
      expect(args[args.length - 1]).toMatch(/^NS:.*\.jtp-/);
    }
  });

  it('does not prefix the cover temp file: a "?" makes FFmpeg trust its .jpg name and breaks a PNG cover', async () => {
    const calls = captureArgs('win32');
    const c = createFFmpegConverter();
    const cover = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await c.tagFile(inFile('a.mp3'), outFile('.jtp-g.mp3'), { title: 't' } as never, cover);
    await c.convertStreamToMp3WithMeta(
      inFile('a.flac'),
      outFile('.jtp-h.mp3'),
      '192k',
      { title: 't' } as never,
      cover,
    );
    expect(calls).toHaveLength(2);
    for (const args of calls) {
      const inputs = args.flatMap((a, i) => (args[i - 1] === '-i' ? [a] : []));
      const coverArg = inputs.find((a) => a.includes('jt-cover-'))!;
      expect(coverArg).toBeDefined();
      expect(coverArg.startsWith('NS:')).toBe(false);
      expect(coverArg.includes('?')).toBe(false);
    }
  });

  it('readFileMetadata gives ffprobe the namespaced path on win32', async () => {
    const calls = captureArgs('win32');
    await createFFmpegConverter().readFileMetadata?.(inFile('a.mp3'));
    expect(calls[0][calls[0].length - 1]).toBe(ns(inFile('a.mp3')));
  });
});
