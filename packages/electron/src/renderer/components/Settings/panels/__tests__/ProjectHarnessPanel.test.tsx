// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProjectHarnessPanel } from '../ProjectHarnessPanel';

/**
 * Sets up a fake `window.electronAPI.invoke` for one test.
 *
 * @param opts.files - The paths the file-name search returns.
 * @param opts.defaultPath - The saved default harness path, or undefined for none.
 * @param opts.saveFails - When true, the save call rejects.
 * @returns The `invoke` mock, so the test can read its calls.
 */
function setup(opts: { files?: string[]; defaultPath?: string; saveFails?: boolean } = {}) {
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'workspace:get-state') {
      return opts.defaultPath === undefined ? {} : { agentHarness: { defaultPath: opts.defaultPath } };
    }
    if (channel === 'search-workspace-file-names') {
      return (opts.files ?? []).map((path) => ({ path, type: 'file' }));
    }
    if (channel === 'workspace:update-state') {
      if (opts.saveFails) throw new Error('disk full');
      return {};
    }
    throw new Error(`Unexpected channel ${channel}`);
  });
  (window as unknown as { electronAPI: { invoke: typeof invoke } }).electronAPI = { invoke };
  return invoke;
}

/**
 * Waits for the page to finish loading, then returns its select.
 *
 * @returns The default-harness select element.
 */
async function loadedSelect(): Promise<HTMLSelectElement> {
  const select = (await screen.findByRole('combobox')) as HTMLSelectElement;
  await waitFor(() => expect(select.disabled).toBe(false));
  return select;
}

describe('ProjectHarnessPanel', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('picking a file calls workspace:update-state with its path', async () => {
    const invoke = setup({ files: ['/w/a.harness'] });
    render(<ProjectHarnessPanel workspacePath="/w" workspaceName="w" />);
    fireEvent.change(await loadedSelect(), { target: { value: '/w/a.harness' } });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('workspace:update-state', '/w', { agentHarness: { defaultPath: '/w/a.harness' } }),
    );
  });

  it('None writes an empty path', async () => {
    const invoke = setup({ files: ['/w/a.harness'], defaultPath: '/w/a.harness' });
    render(<ProjectHarnessPanel workspacePath="/w" workspaceName="w" />);
    fireEvent.change(await loadedSelect(), { target: { value: '' } });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('workspace:update-state', '/w', { agentHarness: { defaultPath: '' } }),
    );
  });

  it('opens with the saved default selected, and with None when no default is saved', async () => {
    setup({ files: ['/w/a.harness', '/w/b.harness'], defaultPath: '/w/b.harness' });
    const first = render(<ProjectHarnessPanel workspacePath="/w" workspaceName="w" />);
    await waitFor(async () => expect(((await screen.findByRole('combobox')) as HTMLSelectElement).value).toBe('/w/b.harness'));
    first.unmount();

    setup({ files: ['/w/a.harness'], defaultPath: '' });
    render(<ProjectHarnessPanel workspacePath="/w" workspaceName="w" />);
    expect((await loadedSelect()).value).toBe('');
  });

  it('lists only files that end in .harness, and keeps a saved default that the search missed', async () => {
    setup({ files: ['/w/a.harness', '/w/notes/harness.md', '/w/a.harness.bak'], defaultPath: '/elsewhere/c.harness' });
    render(<ProjectHarnessPanel workspacePath="/w" workspaceName="w" />);
    const select = await loadedSelect();
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['', '/elsewhere/c.harness', '/w/a.harness']);
    expect(select.value).toBe('/elsewhere/c.harness');
  });

  it('asks the search for .harness files only, so the 50-hit cap cannot cut them', async () => {
    const invoke = setup({ files: ['/w/a.harness'] });
    render(<ProjectHarnessPanel workspacePath="/w" workspaceName="w" />);
    await loadedSelect();
    expect(invoke).toHaveBeenCalledWith('search-workspace-file-names', '/w', '.harness', { fileMask: '*.harness' });
  });

  it('shortens a path only when it sits inside the project folder', async () => {
    setup({ files: ['/w/sub/a.harness', '/w2/a.harness'] });
    render(<ProjectHarnessPanel workspacePath="/w" workspaceName="w" />);
    const select = await loadedSelect();
    const labels = Object.fromEntries(Array.from(select.options).map((option) => [option.value, option.textContent]));
    expect(labels['/w/sub/a.harness']).toBe('sub/a.harness');
    expect(labels['/w2/a.harness']).toBe('/w2/a.harness');
  });

  it('keeps the old choice and reports the error when the save fails', async () => {
    setup({ files: ['/w/a.harness'], saveFails: true });
    render(<ProjectHarnessPanel workspacePath="/w" workspaceName="w" />);
    const select = await loadedSelect();
    fireEvent.change(select, { target: { value: '/w/a.harness' } });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('disk full');
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe('');
  });
});
