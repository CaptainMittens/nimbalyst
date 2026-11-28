// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessLayerPicker } from '../HarnessLayerPicker';
import { harnessLayerPathAtom } from '../../../store/atoms/harnessLayer';

/** Makes the file-name search answer with the given paths. */
function files(paths: string[]) {
  (window as any).electronAPI = {
    invoke: vi.fn().mockResolvedValue(paths.map((path) => ({ path, type: 'file' }))),
  };
}

describe('HarnessLayerPicker', () => {
  let store: ReturnType<typeof createStore>;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );

  beforeEach(() => {
    store = createStore();
  });

  afterEach(cleanup);

  it('the picker lists the .harness files and sets harnessLayerPathAtom to the chosen path', async () => {
    files(['/w/a.harness', '/w/notes.txt', '/w2/b.harness']);
    render(<HarnessLayerPicker workspacePath="/w" />, { wrapper });

    const select = await screen.findByRole('combobox');
    await screen.findByRole('option', { name: 'a.harness' });
    // A file that does not end in .harness is dropped. A sibling folder keeps its full path.
    expect(screen.queryByRole('option', { name: 'notes.txt' })).toBeNull();
    expect(screen.queryByRole('option', { name: '/w2/b.harness' })).not.toBeNull();
    expect(window.electronAPI.invoke).toHaveBeenCalledWith(
      'search-workspace-file-names',
      '/w',
      '.harness',
      { fileMask: '*.harness' },
    );

    fireEvent.change(select, { target: { value: '/w/a.harness' } });
    expect(store.get(harnessLayerPathAtom)).toBe('/w/a.harness');

    fireEvent.change(select, { target: { value: '' } });
    expect(store.get(harnessLayerPathAtom)).toBeNull();
  });
});
