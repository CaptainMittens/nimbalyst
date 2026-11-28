// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (file: string) => void;

const { handlers, watcherAdd, watcherClose } = vi.hoisted(() => ({
  handlers: new Map<string, (file: string) => void>(),
  watcherAdd: vi.fn(),
  watcherClose: vi.fn(),
}));

vi.mock('chokidar', () => ({
  default: {
    watch: vi.fn(() => {
      const watcher = {
        on: vi.fn((event: string, handler: Handler) => {
          handlers.set(event, handler);
          return watcher;
        }),
        add: watcherAdd,
        close: watcherClose,
      };
      return watcher;
    }),
  },
}));

vi.mock('../../../utils/logger', () => ({
  logger: { main: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } },
}));

import chokidar from 'chokidar';
import { logger } from '../../../utils/logger';
import { startHarnessFileWatch } from '../harnessFileWatch';

const F = '/work/.nimbalyst/harness.yaml';

/**
 * Tests for the harness file watch: a change from outside the editor warns each
 * running harnessed session and the human, and nothing else.
 */
describe('startHarnessFileWatch', () => {
  const getRunningHarnessedSessionIds = vi.fn<() => string[]>();
  const isEditorSave = vi.fn<(file: string) => boolean>();
  const writeRow = vi.fn<(id: string, level: 'warn' | 'log', text: string) => Promise<void>>();
  const notifyHuman = vi.fn<(text: string) => void>();

  /** Fires one captured chokidar event handler, as chokidar would. */
  function emit(event: 'add' | 'change', file: string): void {
    const handler = handlers.get(event);
    if (!handler) throw new Error(`no ${event} handler was registered`);
    handler(file);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    getRunningHarnessedSessionIds.mockReturnValue(['s1', 's2']);
    isEditorSave.mockReturnValue(false);
    writeRow.mockResolvedValue(undefined);
    watcherClose.mockResolvedValue(undefined);
    startHarnessFileWatch({ getRunningHarnessedSessionIds, isEditorSave, writeRow, notifyHuman });
  });

  it('a change from outside the editor warns each running harnessed session once and notifies once', async () => {
    emit('change', F);
    expect(writeRow).toHaveBeenCalledTimes(2);
    expect(writeRow).toHaveBeenCalledWith('s1', 'warn', expect.stringContaining(F));
    expect(writeRow).toHaveBeenCalledWith('s2', 'warn', expect.stringContaining(F));
    expect(notifyHuman).toHaveBeenCalledTimes(1);
  });

  it('a change that isEditorSave accepts calls neither', () => {
    isEditorSave.mockReturnValue(true);
    emit('change', F);
    expect(writeRow).not.toHaveBeenCalled();
    expect(notifyHuman).not.toHaveBeenCalled();
  });

  it('an add event is treated like change', () => {
    emit('add', F);
    expect(notifyHuman).toHaveBeenCalledTimes(1);
  });

  it('chokidar.watch gets awaitWriteFinish with stabilityThreshold 200 and ignoreInitial', () =>
    expect(chokidar.watch).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ awaitWriteFinish: { stabilityThreshold: 200 }, ignoreInitial: true }),
    ));

  it('a failed row write is logged and does not stop the other sessions or the notice', async () => {
    writeRow.mockRejectedValueOnce(new Error('disk full'));
    emit('change', F);
    await Promise.resolve();
    await Promise.resolve();
    expect(writeRow).toHaveBeenCalledTimes(2);
    expect(notifyHuman).toHaveBeenCalledTimes(1);
    expect(logger.main.warn).toHaveBeenCalledTimes(1);
  });
});
