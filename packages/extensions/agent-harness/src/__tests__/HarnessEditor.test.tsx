/**
 * Tests for the harness editor shell: the empty-file template picker, the error view,
 * the canvas with its side panel, the read-only switch and the saving of every edit.
 *
 * The tests use a fake `EditorHost`. They check what the editor writes to the host and
 * which controls are disabled, not how the screen looks. Only `layoutGraph` is replaced,
 * so elkjs does not run in jsdom.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as rtl from '@testing-library/react';
import type { EditorHost } from '@nimbalyst/extension-sdk';
import { HarnessEditor } from '../HarnessEditor';
import { parseHarness } from '../schema';
import { TEMPLATES } from '../templates';

// React Flow needs real layout; the fixed positions below stand in for elkjs.
vi.mock('../canvas/layout', () => ({
  NODE_WIDTH: 180,
  NODE_HEIGHT: 64,
  layoutGraph: async (graph: { nodes: { id: string }[] }) =>
    Object.fromEntries(graph.nodes.map((node, index) => [node.id, { x: index * 200, y: 0 }])),
}));

const { render, screen, fireEvent, cleanup, waitFor, act } = rtl;

/** The text of the solo-build template: 3 phases, 3 rules and a leading comment line. */
const SOLO = TEMPLATES.find((template) => template.name === 'solo-build')!.text;

/** The banner text, exactly as the design (D8) writes it. */
const BANNER = 'Not enforced yet — this harness is a draft until enforcement ships.';

beforeEach(() => {
  // React Flow reads box sizes through ResizeObserver, which jsdom does not have.
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});

afterEach(cleanup);

/**
 * Builds a fake host and keeps the handlers that the editor registers on it.
 *
 * Args:
 *     content::string
 *         The text that `loadContent` returns.
 *     options::{ readOnly?: boolean; saveFails?: string }
 *         `readOnly` is the starting value of `host.readOnly`. `saveFails` makes
 *         `saveContent` reject with an error that has this message.
 *
 * Returns:
 *     { host: EditorHost; saveContent: ReturnType<typeof vi.fn>; requestSave: () => Promise<void>; startSave: () => Promise<void>; fireFileChanged: (text: string) => Promise<void>; unsubscribeReadOnly: ReturnType<typeof vi.fn>; setReadOnly: (value: boolean) => void }
 *         The host, its `saveContent` spy, a function that acts like the host asking for
 *         a save (autosave), a version of that function that does not wait inside `act`
 *         (for a save that stays open), a function that acts like the host telling the
 *         editor that the file changed on disk (a real change or the echo of a save), the
 *         spy that the read only subscription returns as its unsubscribe, and a function
 *         that acts like the host flipping read only.
 */
function makeHost(content: string, options: { readOnly?: boolean; saveFails?: string } = {}) {
  let saveHandler: (() => void | Promise<void>) | null = null;
  let readOnlyHandler: ((readOnly: boolean) => void) | null = null;
  let fileChangedHandler: ((text: string) => void) | null = null;
  const unsubscribeReadOnly = vi.fn();
  const saveContent = vi.fn(async (_text: string | ArrayBuffer) => {
    if (options.saveFails !== undefined) throw new Error(options.saveFails);
  });
  const host = {
    filePath: '/work/solo.harness',
    fileName: 'solo.harness',
    theme: 'light',
    isActive: true,
    readOnly: options.readOnly ?? false,
    loadContent: vi.fn(async () => content),
    loadBinaryContent: vi.fn(async () => new ArrayBuffer(0)),
    saveContent,
    setDirty: vi.fn(),
    openHistory: vi.fn(),
    onFileChanged: vi.fn((callback: (text: string) => void) => {
      fileChangedHandler = callback;
      return () => {};
    }),
    onThemeChanged: vi.fn(() => () => {}),
    onSaveRequested: vi.fn((callback: () => void | Promise<void>) => {
      saveHandler = callback;
      return () => {};
    }),
    onReadOnlyChanged: vi.fn((callback: (readOnly: boolean) => void) => {
      readOnlyHandler = callback;
      return unsubscribeReadOnly;
    }),
  } as unknown as EditorHost;
  return {
    host,
    saveContent,
    unsubscribeReadOnly,
    requestSave: async () => {
      await act(async () => {
        await saveHandler?.();
      });
    },
    startSave: async () => {
      await saveHandler?.();
    },
    fireFileChanged: async (text: string) => {
      await act(async () => {
        fileChangedHandler?.(text);
      });
    },
    setReadOnly: (value: boolean) => act(() => readOnlyHandler?.(value)),
  };
}

/**
 * Shows the editor and waits until the host content has loaded.
 *
 * Args:
 *     content::string
 *         The text of the file.
 *     options::{ readOnly?: boolean; saveFails?: string }
 *         Passed on to `makeHost`.
 *
 * Returns:
 *     ReturnType<typeof makeHost> & { container: HTMLElement; unmount: () => void }
 *         The fake host parts, the root of the rendered editor and a function that
 *         removes the editor from the page.
 */
async function openEditor(content: string, options: { readOnly?: boolean; saveFails?: string } = {}) {
  const fake = makeHost(content, options);
  const { container, unmount } = render(<HarnessEditor host={fake.host} />);
  await waitFor(() => expect(fake.host.loadContent).toHaveBeenCalled());
  await waitFor(() => expect(container.querySelector('.harness-editor-loading')).toBeNull());
  return { ...fake, container, unmount };
}

/**
 * Finds the card of one rule in the side panel.
 *
 * Args:
 *     container::HTMLElement
 *         The root of the rendered editor.
 *     id::string
 *         The rule id.
 *
 * Returns:
 *     HTMLElement | null
 *         The card, or null when the panel shows no card with that id.
 */
function cardOf(container: HTMLElement, id: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`.rule-card[data-rule-id="${id}"]`);
}

/** Checks what the harness editor shows and what it saves. */
describe('HarnessEditor', () => {
  /** Checks that an empty file shows the 4 template buttons and the banner. */
  it('empty content shows the 4 template buttons', async () => {
    const { container } = await openEditor('');
    const labels = ['Solo build', 'Lead and children', 'Read-only research', 'Untrusted repo'];
    for (const label of labels) {
      expect(screen.getByRole('button', { name: label })).toBeDefined();
    }
    expect(container.querySelectorAll('.harness-template-picker-button')).toHaveLength(4);
    expect(container.querySelector('.harness-editor-banner')?.textContent).toBe(BANNER);
  });

  /** Checks that broken text shows one error with its line number and no canvas. */
  it('content phases: [a shows 1 error with its line number and no canvas', async () => {
    const text = 'phases: [a';
    const expected = parseHarness(text).errors;
    expect(expected).toHaveLength(1);
    const { container } = await openEditor(text);
    const items = container.querySelectorAll('.harness-error-view-item');
    expect(items).toHaveLength(1);
    expect(items[0].querySelector('.harness-error-view-message')?.textContent).toBe(expected[0].message);
    expect(items[0].querySelector('.harness-error-view-line')?.textContent).toBe('line 1');
    expect(container.querySelector('.harness-canvas')).toBeNull();
  });

  /** Checks that a read-only file shows the global rules at once and disables Add rule. */
  it('the solo-build text with readOnly shows the global-rules panel with no click, and Add rule is disabled', async () => {
    const { container } = await openEditor(SOLO, { readOnly: true });
    // plan-before-edit names `phase_before: build`, so D3 puts it on the build box.
    expect(cardOf(container, 'no-force-push')).not.toBeNull();
    expect(cardOf(container, 'protect-harness')).not.toBeNull();
    expect(cardOf(container, 'plan-before-edit')).toBeNull();
    expect((screen.getByRole('button', { name: 'Add rule' }) as HTMLButtonElement).disabled).toBe(true);
  });

  /** Checks that a switch to read-only turns every edit control off. */
  it('a read-only change turns every edit control off', async () => {
    const { setReadOnly, container } = await openEditor(SOLO);
    expect((screen.getByRole('button', { name: 'Add rule' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Delete no-force-push' }) as HTMLButtonElement).disabled).toBe(false);
    setReadOnly(true);
    expect((screen.getByRole('button', { name: 'Add rule' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Delete no-force-push' }) as HTMLButtonElement).disabled).toBe(true);
    expect(container.querySelector('.harness-editor')).not.toBeNull();
  });

  /** Checks that picking a template marks the file as changed and saves its text. */
  it('picking a template saves its text through the lifecycle', async () => {
    const { saveContent, requestSave, host } = await openEditor('');
    fireEvent.click(screen.getByRole('button', { name: 'Solo build' }));
    expect(host.setDirty).toHaveBeenCalledWith(true);
    await requestSave();
    expect(saveContent).toHaveBeenCalledTimes(1);
    expect(saveContent).toHaveBeenCalledWith(SOLO);
  });

  /** Checks that deleting a rule saves the text without it and keeps the first comment. */
  it('deleting a rule saves text without it', async () => {
    const { saveContent, requestSave, container } = await openEditor(SOLO);
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    expect(cardOf(container, 'no-force-push')).toBeNull();
    await requestSave();
    expect(saveContent).toHaveBeenCalledTimes(1);
    const saved = saveContent.mock.calls[0][0] as string;
    expect(saved).not.toContain('no-force-push');
    expect(saved).toContain('protect-harness');
    expect(saved.startsWith('# Solo build: one session plans, builds and checks its own work.')).toBe(true);
    expect(parseHarness(saved).errors).toEqual([]);
  });

  /** Checks that an unknown key shows one warning and keeps the canvas. */
  it('an unknown key shows a warning and keeps the file', async () => {
    const { container } = await openEditor(`${SOLO}colour: red\n`);
    expect(container.querySelectorAll('.harness-editor-warning')).toHaveLength(1);
    expect(container.querySelector('.harness-editor-warning')?.textContent).toContain('colour');
    expect(container.querySelector('.harness-canvas')).not.toBeNull();
    expect(container.querySelector('.harness-error-view')).toBeNull();
  });

  /** Checks that an `extends` key shows the warning that it is not checked yet. */
  it('extends shows "extends is not supported yet"', async () => {
    const { container } = await openEditor(`${SOLO}extends: base\n`);
    const warnings = container.querySelectorAll('.harness-editor-warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].textContent).toContain('extends is not supported yet');
  });

  /** Checks that a failed save shows its message in the editor. */
  it('a failed save shows its message in the editor', async () => {
    const { requestSave, container } = await openEditor(SOLO, { saveFails: 'disk is full' });
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    await requestSave();
    await waitFor(() => expect(container.querySelector('.harness-editor-save-error')?.textContent).toContain('disk is full'));
  });

  /** A file that holds only comments keeps them when the user picks a template. */
  it.each(TEMPLATES)('picking $label on a comment-only file keeps the comments and parses', async (template) => {
    const comment = '# my notes\n# keep these\n';
    const { saveContent, requestSave } = await openEditor(comment);
    fireEvent.click(screen.getByRole('button', { name: template.label }));
    await requestSave();
    const saved = saveContent.mock.calls[0][0] as string;
    expect(saved).toBe(`# my notes\n# keep these\n\n${template.text}`);
    expect(parseHarness(saved).errors).toEqual([]);
  });

  /** The echo of our own save must not overwrite text that the user typed after the save. */
  it('the echo of a save keeps newer text, which stays dirty and gets saved', async () => {
    const { saveContent, requestSave, fireFileChanged, host, container } = await openEditor(SOLO);
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    await requestSave();
    const sentA = saveContent.mock.calls[0][0] as string;
    fireEvent.click(screen.getByRole('button', { name: 'Delete protect-harness' }));
    await fireFileChanged(sentA);
    expect(cardOf(container, 'protect-harness')).toBeNull();
    expect(cardOf(container, 'no-force-push')).toBeNull();
    expect(host.setDirty).toHaveBeenLastCalledWith(true);
    await requestSave();
    expect(saveContent).toHaveBeenCalledTimes(2);
    const sentB = saveContent.mock.calls[1][0] as string;
    expect(sentB).not.toContain('protect-harness');
    expect(sentB).not.toContain('no-force-push');
  });

  /** An edit made while a save is still open is saved by a second write, not lost. */
  it('an edit made during a save is saved after it and leaves the file clean', async () => {
    const { saveContent, startSave, host } = await openEditor(SOLO);
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    let release!: () => void;
    saveContent.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const saving = startSave();
    fireEvent.click(screen.getByRole('button', { name: 'Delete protect-harness' }));
    await act(async () => {
      release();
      await saving;
    });
    expect(saveContent).toHaveBeenCalledTimes(2);
    expect(saveContent.mock.calls[1][0] as string).not.toContain('protect-harness');
    expect(host.setDirty).toHaveBeenLastCalledWith(false);
  });

  /** A real change on disk, with no local edit, is shown. */
  it('an outside change with no local edit is applied', async () => {
    const { fireFileChanged, container } = await openEditor(SOLO);
    await fireFileChanged(`${SOLO}colour: red\n`);
    expect(container.querySelectorAll('.harness-editor-warning')).toHaveLength(1);
    expect(container.querySelector('.harness-editor-warning')?.textContent).toContain('colour');
  });

  /**
   * An outside tool that restores the text the file had when it opened (git checkout, an
   * undo in another editor) is shown. The fake host never echoes a save, like the real host.
   * Order: load A, save B, outside change back to A. The editor must show A again.
   */
  it('an outside change back to the first text is shown after a save', async () => {
    const { saveContent, requestSave, fireFileChanged, container, host } = await openEditor(SOLO);
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    await requestSave();
    expect(saveContent).toHaveBeenCalledTimes(1);
    expect(cardOf(container, 'no-force-push')).toBeNull();
    await fireFileChanged(SOLO);
    expect(cardOf(container, 'no-force-push')).not.toBeNull();
    expect(host.setDirty).toHaveBeenLastCalledWith(false);
  });

  /**
   * A click on a box on the canvas changes the side panel to the rules of that box. The
   * file opens on the global rules box (no-force-push and protect-harness). A click on the
   * build box shows plan-before-edit, and the global rules leave the panel.
   */
  it('a click on the build box shows its rules in the panel and drops the global ones', async () => {
    const { container } = await openEditor(SOLO);
    await waitFor(() => expect(container.querySelector('.react-flow__node[data-id="phase:build"]')).not.toBeNull());
    expect(cardOf(container, 'no-force-push')).not.toBeNull();
    expect(cardOf(container, 'plan-before-edit')).toBeNull();
    fireEvent.click(container.querySelector('.react-flow__node[data-id="phase:build"]')!);
    expect(cardOf(container, 'plan-before-edit')).not.toBeNull();
    expect(cardOf(container, 'no-force-push')).toBeNull();
    expect(cardOf(container, 'protect-harness')).toBeNull();
  });

  /** Pins the behavior of the lifecycle hook: an outside change wins over unsaved edits. */
  it('an outside change replaces unsaved edits and clears the changed mark', async () => {
    const { fireFileChanged, container, host } = await openEditor(SOLO);
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    expect(host.setDirty).toHaveBeenLastCalledWith(true);
    await fireFileChanged(`${SOLO}colour: red\n`);
    expect(cardOf(container, 'no-force-push')).not.toBeNull();
    expect(host.setDirty).toHaveBeenLastCalledWith(false);
  });

  /** The read only subscription ends when the editor leaves the page. */
  it('removes the read-only subscription on unmount', async () => {
    const { unmount, unsubscribeReadOnly } = await openEditor(SOLO);
    expect(unsubscribeReadOnly).not.toHaveBeenCalled();
    unmount();
    expect(unsubscribeReadOnly).toHaveBeenCalledTimes(1);
  });
});
