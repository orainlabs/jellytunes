import { describe, it, expect } from 'vitest';
import { summarizeRemoved } from './removal-summary';
import type { SyncedTrackRecord } from '../main/database';

const rec = (trackId: string, serverPath: string): SyncedTrackRecord =>
  ({ trackId, serverPath, destinationPath: `/mnt/usb/${trackId}.mp3` }) as SyncedTrackRecord;

describe('summarizeRemoved', () => {
  it('keeps the id and the file name of each track, grouped as found', () => {
    const summary = summarizeRemoved({
      gone: [rec('t1', '/music/A/B/01 One.flac')],
      held: [{ folder: '/music/C/D', records: [rec('t2', 'D:\\music\\C\\D\\02 Two.flac')] }],
    });

    expect(summary).toEqual({
      gone: [{ trackId: 't1', name: '01 One.flac' }],
      held: [{ folder: '/music/C/D', tracks: [{ trackId: 't2', name: '02 Two.flac' }] }],
    });
  });
});
