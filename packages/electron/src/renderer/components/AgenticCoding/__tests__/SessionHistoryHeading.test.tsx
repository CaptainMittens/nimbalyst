import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getDefaultStore, type PrimitiveAtom } from 'jotai';
import { SessionHistoryHeading } from '../SessionHistoryHeading';
import { track } from '../../../analytics/track';

vi.mock('../../../analytics/track', () => ({ track: vi.fn() }));
vi.mock('../../../store', async () => {
  const { atom } = await import('jotai');
  const viewMode = atom<string>('list');
  return { viewModeAtom: viewMode, setViewModeAtom: viewMode };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('reports the sidebar toggle with the same event and properties as the other view switches', async () => {
  // The mock above makes this a plain writable atom; the real type is read-only.
  const { viewModeAtom } = (await import('../../../store')) as unknown as { viewModeAtom: PrimitiveAtom<string> };
  getDefaultStore().set(viewModeAtom, 'kanban');
  render(<SessionHistoryHeading />);
  const button = screen.getByRole('button', { name: 'AI Command Center' });
  fireEvent.click(button);
  expect(track).toHaveBeenLastCalledWith('session_view_mode_switched', {
    fromMode: 'kanban',
    toMode: 'command-center',
  });
  fireEvent.click(button);
  expect(track).toHaveBeenLastCalledWith('session_view_mode_switched', {
    fromMode: 'command-center',
    toMode: 'list',
  });
  expect(track).toHaveBeenCalledTimes(2);
});
