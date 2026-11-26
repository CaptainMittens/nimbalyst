import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { EditorHost } from '../types/editor.js';
import { useEditorLifecycle } from '../useEditorLifecycle.js';

function createHost(loadContent: () => Promise<string>): {
  host: EditorHost;
  notifyFileChanged: (content: string) => void;
} {
  let fileChanged: ((content: string) => void) | undefined;

  const host = {
    filePath: '/workspace/plans/example.mockup.html',
    fileName: 'example.mockup.html',
    isActive: true,
    theme: 'dark',
    loadContent,
    loadBinaryContent: vi.fn(),
    saveContent: vi.fn(),
    setDirty: vi.fn(),
    onSaveRequested: () => () => {},
    onFileChanged: (callback: (content: string) => void) => {
      fileChanged = callback;
      return () => {
        fileChanged = undefined;
      };
    },
    onThemeChanged: () => () => {},
    registerMenuItems: vi.fn(),
    registerEditorAPI: vi.fn(),
    setEditorContext: vi.fn(),
    setEditorContextItems: vi.fn(),
    storage: {
      get: vi.fn(),
      set: vi.fn(),
      delete: vi.fn(),
      getGlobal: vi.fn(),
      setGlobal: vi.fn(),
      deleteGlobal: vi.fn(),
      getSecret: vi.fn(),
      setSecret: vi.fn(),
      deleteSecret: vi.fn(),
    },
  } as unknown as EditorHost;

  return {
    host,
    notifyFileChanged(content: string) {
      fileChanged?.(content);
    },
  };
}

describe('useEditorLifecycle', () => {
  it('recovers when a missing file appears after the initial load fails', async () => {
    const applyContent = vi.fn();
    const { host, notifyFileChanged } = createHost(() =>
      Promise.reject(new Error('File not found')),
    );

    const { result } = renderHook(() =>
      useEditorLifecycle(host, { applyContent }),
    );

    await waitFor(() => {
      expect(result.current.error?.message).toBe('File not found');
    });

    act(() => {
      notifyFileChanged('<html>created later</html>');
    });

    expect(applyContent).toHaveBeenCalledWith('<html>created later</html>');
    expect(result.current.error).toBeNull();
  });

  it('writes nothing and stays dirty when the editor cannot produce its content', async () => {
    const { host } = createHost(() => Promise.resolve('{"elements":[1]}'));
    let requestSave: (() => void | Promise<void>) | undefined;
    host.onSaveRequested = (callback) => {
      requestSave = callback;
      return () => {};
    };

    const { result } = renderHook(() =>
      useEditorLifecycle(host, {
        applyContent: vi.fn(),
        getCurrentContent: () => {
          throw new Error('Cannot save the drawing before the canvas is ready');
        },
      }),
    );
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => result.current.markDirty());
    await act(async () => {
      await requestSave?.();
    });

    expect(host.saveContent).not.toHaveBeenCalled();
    expect(result.current.isDirty).toBe(true);
  });

  /**
   * Opens a file with text 'A', saves through a custom `onSave`, then sends an outside
   * change back to 'A'.
   *
   * Args:
   *     onSave::() => Promise<void | string>
   *         The custom save handler under test.
   *
   * Returns:
   *     Promise<{ applyContent: ReturnType<typeof vi.fn> }>
   *         The spy that the hook calls with each text that it applies. The spy is
   *         cleared after the first load, so it holds only what the outside change did.
   */
  async function saveThenOutsideChangeToFirstText(
    onSave: () => Promise<void | string>,
  ): Promise<{ applyContent: ReturnType<typeof vi.fn> }> {
    const applyContent = vi.fn();
    const { host, notifyFileChanged } = createHost(() => Promise.resolve('A'));
    let requestSave: (() => void | Promise<void>) | undefined;
    host.onSaveRequested = (callback) => {
      requestSave = callback;
      return () => {};
    };

    const { result } = renderHook(() =>
      useEditorLifecycle(host, { applyContent, onSave }),
    );
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    applyContent.mockClear();

    await act(async () => {
      await requestSave?.();
    });
    act(() => {
      notifyFileChanged('A');
    });
    return { applyContent };
  }

  it('a custom onSave that returns its text lets an outside change back to the first text through', async () => {
    const { applyContent } = await saveThenOutsideChangeToFirstText(() =>
      Promise.resolve('B'),
    );

    expect(applyContent).toHaveBeenCalledTimes(1);
    expect(applyContent).toHaveBeenCalledWith('A');
  });

  it('a custom onSave that returns nothing still drops an outside change equal to the first text', async () => {
    const { applyContent } = await saveThenOutsideChangeToFirstText(() =>
      Promise.resolve(),
    );

    expect(applyContent).not.toHaveBeenCalled();
  });
});
