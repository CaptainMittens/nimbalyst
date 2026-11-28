/**
 * Tests for the Agent Harness panel: the file list, the "New harness" action, the Rules
 * tab (edits and outside changes), the Dry run tab and the file service.
 *
 * A fake host stands in for the Nimbalyst panel host. The fake file system is a plain
 * map from absolute path to text. The fake shell (`exec`) answers `ls`, `find` and `cat`
 * from that same map, so the list, the dry run tab and the Rules tab all see one set of
 * files. Only `layoutGraph` is replaced, so elkjs does not run in jsdom.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as rtl from '@testing-library/react';
import type { ExecResult, PanelHost } from '@nimbalyst/extension-sdk';
import { HarnessPanel } from '../panel/HarnessPanel';
import { getFileService, setFileService } from '../panel/fileService';
import type { HarnessFileService } from '../panel/fileService';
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

/** The workspace folder of the fake host. */
const WS = '/ws';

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
 * Makes the answer of a shell command.
 *
 * Args:
 *     stdout::string
 *         The text the command printed.
 *     exitCode::number
 *         The exit code. 0 means success.
 *
 * Returns:
 *     ExecResult
 *         The result in the shape `host.exec` returns.
 */
function execResult(stdout: string, exitCode = 0): ExecResult {
  return { success: exitCode === 0, stdout, stderr: '', exitCode };
}

/**
 * Lists the file names that sit directly in one folder of the fake file system.
 *
 * Args:
 *     fs::Map<string, string>
 *         The fake file system.
 *     dir::string
 *         The absolute folder path.
 *
 * Returns:
 *     string[]
 *         The file names, one per file that lives directly in the folder.
 */
function namesIn(fs: Map<string, string>, dir: string): string[] {
  return [...fs.keys()]
    .filter((path) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes('/'))
    .map((path) => path.slice(dir.length + 1));
}

/**
 * Builds a fake panel host and a fake file service that share one fake file system.
 *
 * Args:
 *     files::Record<string, string>
 *         The starting files: absolute path to text.
 *     hidden::string[]
 *         Absolute paths that exist on disk but that the shell listing never shows.
 *
 * Returns:
 *     { host: PanelHost; service: HarnessFileService; fs: Map<string, string>; writeFile: ReturnType<typeof vi.fn>; openFile: ReturnType<typeof vi.fn> }
 *         The host, the file service, the file system (a test changes it to act like an
 *         outside tool), the spy of the write call and the spy of `openFile`.
 */
function makeEnvironment(files: Record<string, string>, hidden: string[] = []) {
  const fs = new Map(Object.entries(files));
  const writeFile = vi.fn(async (path: string, content: string | Uint8Array) => {
    fs.set(path, content as string);
  });
  const service: HarnessFileService = {
    readFile: vi.fn(async (path: string) => {
      const text = fs.get(path);
      if (text === undefined) throw new Error(`no such file: ${path}`);
      return text;
    }),
    writeFile,
    fileExists: vi.fn(async (path: string) => fs.has(path) || hidden.includes(path)),
  };
  const exec = vi.fn(async (cmd: string): Promise<ExecResult> => {
    if (cmd.startsWith('find . ')) return execResult(namesIn(fs, WS).map((name) => `./${name}`).join('\n'));
    if (cmd.startsWith('ls -1 -- ')) return execResult('');
    if (cmd.startsWith('ls -1 .nimbalyst/harnesses')) return execResult(namesIn(fs, `${WS}/.nimbalyst/harnesses`).join('\n'));
    const cat = /^cat -- '(.*)'$/.exec(cmd);
    if (cat) {
      const path = cat[1].startsWith('/') ? cat[1] : `${WS}/${cat[1]}`;
      const text = fs.get(path);
      return text === undefined ? execResult('', 1) : execResult(text);
    }
    return execResult('', 127);
  });
  const openFile = vi.fn();
  const host = {
    workspacePath: WS,
    exec,
    openFile,
    files: { getGlobalBasePath: async () => '/g' },
    data: { query: vi.fn(async () => []) },
  } as unknown as PanelHost;
  return { host, service, fs, writeFile, openFile };
}

/**
 * Shows the panel and waits until the file list has loaded.
 *
 * Args:
 *     env::ReturnType<typeof makeEnvironment>
 *         The fake host and file service.
 *
 * Returns:
 *     HTMLElement
 *         The root of the rendered panel.
 */
async function openPanel(env: ReturnType<typeof makeEnvironment>): Promise<HTMLElement> {
  const { container } = render(<HarnessPanel host={env.host} files={env.service} />);
  await waitFor(() => expect(container.querySelector('.harness-panel-list-loading')).toBeNull());
  return container;
}

/**
 * Clicks one file in the list and waits until its Rules tab has loaded.
 *
 * Args:
 *     container::HTMLElement
 *         The root of the rendered panel.
 *     name::string
 *         The file name, such as `solo.harness`.
 */
async function pickFile(container: HTMLElement, name: string): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(name.replace('.', '\\.')) }));
  await waitFor(() => expect(container.querySelector('.harness-editor')).not.toBeNull());
  await waitFor(() => expect(container.querySelector('.harness-editor-loading')).toBeNull());
}

/**
 * Finds the card of one rule in the side panel.
 *
 * Args:
 *     container::HTMLElement
 *         The root of the rendered panel.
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

/** Checks the file service that the extension keeps for its panel. */
describe('file service', () => {
  /** The panel cannot write without the service, so a missing service says so at once. */
  it('getFileService fails with a clear message before the extension starts', () => {
    setFileService(null);
    expect(() => getFileService()).toThrow(/file service/i);
  });

  /** The service that `activate` stores is the one that the panel gets. */
  it('getFileService returns what setFileService stored', () => {
    const { service } = makeEnvironment({});
    setFileService(service);
    expect(getFileService()).toBe(service);
    setFileService(null);
  });
});

/** Checks the file list on the left of the panel. */
describe('HarnessPanel file list', () => {
  /** The list shows the workspace root files and the project folder files. */
  it('lists the harness files of the workspace', async () => {
    const env = makeEnvironment({
      [`${WS}/solo.harness`]: SOLO,
      [`${WS}/.nimbalyst/harnesses/team.harness`]: SOLO,
    });
    const container = await openPanel(env);
    const names = [...container.querySelectorAll('.harness-panel-file')].map((item) => item.textContent ?? '');
    expect(names).toHaveLength(2);
    expect(names.some((name) => name.includes('solo.harness'))).toBe(true);
    expect(names.some((name) => name.includes('team.harness'))).toBe(true);
  });

  /** A workspace with no harness file shows how to make one. */
  it('shows a hint when the workspace has no harness file', async () => {
    const container = await openPanel(makeEnvironment({}));
    expect(container.querySelector('.harness-panel-empty')?.textContent).toContain('New harness');
  });
});

/** Checks the "New harness" action. */
describe('HarnessPanel New harness', () => {
  /**
   * Types a name into the New harness form and goes on to the template step.
   *
   * Args:
   *     name::string
   *         What the user types.
   */
  function typeName(name: string): void {
    fireEvent.click(screen.getByRole('button', { name: 'New harness' }));
    fireEvent.change(screen.getByLabelText('File name'), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  }

  /** A new name and a template write one new file in the workspace root and open it. */
  it('writes a new file with the picked template into the workspace root', async () => {
    const env = makeEnvironment({});
    const container = await openPanel(env);
    typeName('mine');
    fireEvent.click(await screen.findByRole('button', { name: 'Solo build' }));
    await waitFor(() => expect(env.writeFile).toHaveBeenCalledTimes(1));
    expect(env.writeFile).toHaveBeenCalledWith(`${WS}/mine.harness`, SOLO);
    // The new file shows in the list and its Rules tab opens.
    await waitFor(() => expect(container.querySelectorAll('.harness-panel-file')).toHaveLength(1));
    await waitFor(() => expect(cardOf(container, 'no-force-push')).not.toBeNull());
  });

  /** A name that is already in the list is refused and the file is left alone. */
  it('refuses a name that is already in the list and never writes', async () => {
    const env = makeEnvironment({ [`${WS}/mine.harness`]: 'harness: keep-me\n' });
    await openPanel(env);
    typeName('mine.harness');
    expect(screen.getByRole('alert').textContent).toContain('already exists');
    expect(env.writeFile).not.toHaveBeenCalled();
    expect(env.fs.get(`${WS}/mine.harness`)).toBe('harness: keep-me\n');
  });

  /** A file that exists on disk but is missing from the list is refused as well. */
  it('refuses a name that exists on disk but is not in the list', async () => {
    const env = makeEnvironment({}, [`${WS}/ghost.harness`]);
    await openPanel(env);
    typeName('ghost');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('already exists'));
    expect(env.writeFile).not.toHaveBeenCalled();
  });

  /** A file that appears between the name step and the template pick is not overwritten. */
  it('does not overwrite a file that appears before the template is picked', async () => {
    const env = makeEnvironment({});
    await openPanel(env);
    typeName('race');
    await screen.findByRole('button', { name: 'Solo build' });
    env.fs.set(`${WS}/race.harness`, 'harness: outside\n');
    fireEvent.click(screen.getByRole('button', { name: 'Solo build' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('already exists'));
    expect(env.writeFile).not.toHaveBeenCalled();
    expect(env.fs.get(`${WS}/race.harness`)).toBe('harness: outside\n');
  });

  /** A name with a slash or other odd characters is refused before any write. */
  it('refuses a name with a slash', async () => {
    const env = makeEnvironment({});
    await openPanel(env);
    typeName('../evil');
    expect(screen.getByRole('alert').textContent).toMatch(/letters, numbers/);
    expect(env.writeFile).not.toHaveBeenCalled();
  });
});

/** Checks the Rules tab of a picked file. */
describe('HarnessPanel Rules tab', () => {
  /** An edit on the canvas side panel writes the file and keeps the comment lines. */
  it('an edit writes the file with its comments kept', async () => {
    const env = makeEnvironment({ [`${WS}/solo.harness`]: SOLO });
    const container = await openPanel(env);
    await pickFile(container, 'solo.harness');
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    await waitFor(() => expect(env.writeFile).toHaveBeenCalledTimes(1));
    const [path, saved] = env.writeFile.mock.calls[0] as [string, string];
    expect(path).toBe(`${WS}/solo.harness`);
    expect(saved).not.toContain('no-force-push');
    expect(saved.startsWith('# Solo build: one session plans, builds and checks its own work.')).toBe(true);
    expect(parseHarness(saved).errors).toEqual([]);
  });

  /** A change on disk is shown when the window gets focus, and a notice says so. */
  it('shows the disk text after an outside change when the window gains focus', async () => {
    const env = makeEnvironment({ [`${WS}/solo.harness`]: SOLO });
    const container = await openPanel(env);
    await pickFile(container, 'solo.harness');
    env.fs.set(`${WS}/solo.harness`, `${SOLO}colour: red\n`);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(container.querySelector('.harness-editor-warning')?.textContent).toContain('colour'));
    expect(container.querySelector('.harness-panel-notice')?.textContent).toContain('changed on disk');
  });

  /** A click on the file that is already picked reads the file again. */
  it('clicking the picked file again reloads it from disk', async () => {
    const env = makeEnvironment({ [`${WS}/solo.harness`]: SOLO });
    const container = await openPanel(env);
    await pickFile(container, 'solo.harness');
    env.fs.set(`${WS}/solo.harness`, `${SOLO}colour: red\n`);
    fireEvent.click(screen.getByRole('button', { name: /solo\.harness/ }));
    await waitFor(() => expect(container.querySelector('.harness-editor-warning')?.textContent).toContain('colour'));
  });

  /** A save never overwrites an outside change: the disk text is shown and nothing is written. */
  it('a save after an outside change shows the disk text and writes nothing', async () => {
    const env = makeEnvironment({ [`${WS}/solo.harness`]: SOLO });
    const container = await openPanel(env);
    await pickFile(container, 'solo.harness');
    const outside = `${SOLO}colour: red\n`;
    env.fs.set(`${WS}/solo.harness`, outside);
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    await waitFor(() => expect(container.querySelector('.harness-panel-notice')).not.toBeNull());
    expect(env.writeFile).not.toHaveBeenCalled();
    expect(env.fs.get(`${WS}/solo.harness`)).toBe(outside);
    // The disk text is on screen: the removed rule is back and the warning shows.
    await waitFor(() => expect(cardOf(container, 'no-force-push')).not.toBeNull());
    expect(container.querySelector('.harness-editor-warning')?.textContent).toContain('colour');
  });

  /** A failed write shows its message above the canvas. */
  it('a failed write shows its message', async () => {
    const env = makeEnvironment({ [`${WS}/solo.harness`]: SOLO });
    env.writeFile.mockRejectedValueOnce(new Error('disk is full'));
    const container = await openPanel(env);
    await pickFile(container, 'solo.harness');
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    await waitFor(() => expect(container.querySelector('.harness-editor-save-error')?.textContent).toContain('disk is full'));
  });

  /**
   * A save that is still open on file A must not stop the first edit on file B. The user
   * picks B while the write of A waits. The edit on B must still write B.
   */
  it('an open save on one file does not block saving the next file', async () => {
    const env = makeEnvironment({
      [`${WS}/solo.harness`]: SOLO,
      [`${WS}/.nimbalyst/harnesses/team.harness`]: SOLO,
    });
    let releaseA!: () => void;
    env.writeFile.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseA = resolve;
        }),
    );
    const container = await openPanel(env);
    await pickFile(container, 'solo.harness');
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    await waitFor(() => expect(env.writeFile).toHaveBeenCalledTimes(1));
    await pickFile(container, 'team.harness');
    await waitFor(() => expect(cardOf(container, 'no-force-push')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Delete no-force-push' }));
    await act(async () => {
      releaseA();
    });
    await waitFor(() => expect(env.writeFile).toHaveBeenCalledTimes(2));
    expect(env.writeFile.mock.calls[1][0]).toBe(`${WS}/.nimbalyst/harnesses/team.harness`);
  });

  /** "Open as tab" opens the file in the normal editor with its absolute path. */
  it('Open as tab opens the file in the normal editor', async () => {
    const env = makeEnvironment({ [`${WS}/solo.harness`]: SOLO });
    const container = await openPanel(env);
    await pickFile(container, 'solo.harness');
    fireEvent.click(screen.getByRole('button', { name: 'Open as tab' }));
    expect(env.openFile).toHaveBeenCalledWith(`${WS}/solo.harness`);
  });
});

/** Checks the Dry run tab of a picked file. */
describe('HarnessPanel Dry run tab', () => {
  /** The dry run file picker starts on the file that the user picked in the list. */
  it('is preset to the picked file', async () => {
    const env = makeEnvironment({
      [`${WS}/solo.harness`]: SOLO,
      [`${WS}/.nimbalyst/harnesses/team.harness`]: SOLO,
    });
    const container = await openPanel(env);
    await pickFile(container, 'solo.harness');
    fireEvent.click(screen.getByRole('tab', { name: 'Dry run' }));
    const select = (await screen.findByLabelText('Harness file')) as HTMLSelectElement;
    expect(select.selectedOptions[0].textContent).toContain('solo.harness');
  });
});
