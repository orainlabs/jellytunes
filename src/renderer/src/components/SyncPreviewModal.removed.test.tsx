// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import { SyncPreviewModal } from './SyncPreviewModal';
import type { PreviewData } from '../appTypes';
import type { RemovalCheck } from '../hooks/useRemovalCheck';

const data: PreviewData = {
  trackCount: 1,
  totalBytes: 100,
  totalDurationSeconds: 1,
  formatBreakdown: {},
  newTracksCount: 0,
  newTracksBytes: 0,
  updatedTracksCount: 0,
  updatedTracksBytes: 0,
  alreadySyncedCount: 1,
  alreadySyncedBytes: 100,
  willRemoveCount: 0,
  willRemoveBytes: 0,
};

const found: RemovalCheck = {
  status: 'done',
  found: {
    gone: [{ trackId: 't1', name: '01 One.flac' }],
    held: [
      {
        folder: '/music/Artist/Album',
        tracks: [
          { trackId: 't2', name: '02 Two.flac' },
          { trackId: 't3', name: '03 Three.flac' },
        ],
      },
    ],
  },
};

const show = (props: Partial<Parameters<typeof SyncPreviewModal>[0]> = {}) =>
  render(
    <SyncPreviewModal
      data={data}
      convertToMp3={false}
      bitrate="320k"
      onCancel={vi.fn()}
      onConfirm={vi.fn()}
      {...props}
    />,
  );

describe('SyncPreviewModal, tracks removed on the server', () => {
  it('says it is checking while the answer is not there', () => {
    show({ removalCheck: { status: 'checking' } });
    expect(screen.getByTestId('preview-removed-on-server-checking')).toBeTruthy();
  });

  it('shows nothing when there is nothing to remove', () => {
    show({ removalCheck: { status: 'done', found: { gone: [], held: [] } } });
    expect(screen.queryByTestId('preview-removed-on-server')).toBeNull();
  });

  it('lists the files that will be removed', () => {
    show({ removalCheck: found });
    const section = screen.getByTestId('preview-removed-on-server');
    expect(section.textContent).toContain(
      'Removed on the server, will be deleted from this device',
    );
    expect(section.textContent).toContain('1 track');
    expect(section.textContent).toContain('01 One.flac');
    expect(section.textContent).not.toContain('02 Two.flac');
  });

  it('asks before removing a folder that is gone from the server', async () => {
    const onToggleFolder = vi.fn();
    show({ removalCheck: found, onToggleFolder });

    const box = screen.getByRole('checkbox', {
      name: /Folder no longer on the server: Artist\/Album \(2 tracks\)/,
    }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await userEvent.click(box);

    expect(onToggleFolder).toHaveBeenCalledWith('/music/Artist/Album');
  });

  it('counts the tracks of a ticked folder', () => {
    show({ removalCheck: found, tickedFolders: new Set(['/music/Artist/Album']) });
    expect(screen.getByTestId('preview-removed-on-server-count').textContent).toBe('3 tracks');
  });
});
