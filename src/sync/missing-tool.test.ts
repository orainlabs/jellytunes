import { describe, it, expect, vi, afterEach } from 'vitest';
import { reportMissingTool } from './missing-tool';

describe('reportMissingTool', () => {
  afterEach(() => vi.restoreAllMocks());

  it('throws in CI, naming the tool and its path', () => {
    expect(() => reportMissingTool('FFmpeg', '/x/ffmpeg', { CI: 'true' })).toThrow(
      /FFmpeg not available at \/x\/ffmpeg/,
    );
  });

  it('only warns outside CI', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => reportMissingTool('FFprobe', '/x/ffprobe', {})).not.toThrow();
    expect(warn).toHaveBeenCalledWith('[skip] FFprobe not available at /x/ffprobe');
  });

  it.each(['', '0', 'false', 'FALSE'])('treats CI=%j as not CI', (value) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => reportMissingTool('FFmpeg', 'p', { CI: value })).not.toThrow();
  });
});
