import { describe, it, expect } from 'vitest';
import type { WindowState } from '../../types';
import {
  windowBindsWorkspace,
  selectPromptTargetWindowIds,
  windowMayHandlePrompt,
  type WindowForTargeting,
} from '../permissionPromptTargeting';

const WS = '/Users/me/project';
const OTHER = '/Users/me/other';

function state(partial: Partial<WindowState>): WindowState {
  return {
    mode: 'workspace',
    filePath: null,
    workspacePath: null,
    documentEdited: false,
    ...partial,
  };
}

function win(id: number, partial: Partial<WindowState>, focused = false): WindowForTargeting {
  return { id, state: state(partial), focused };
}

describe('windowBindsWorkspace', () => {
  it('matches the primary workspace path', () => {
    expect(windowBindsWorkspace(state({ workspacePath: WS }), WS)).toBe(true);
  });

  it('matches the active (rail-visible) path even when primary differs', () => {
    // The regression: rail active = WS, but primary is another project. The
    // old active-only logic worked here; keep it covered.
    expect(
      windowBindsWorkspace(state({ workspacePath: OTHER, activeWorkspacePath: WS }), WS)
    ).toBe(true);
  });

  it('matches an additional (background rail) path while a different project is active', () => {
    // The bug: WS is open in the window as a warm additional project, but the
    // active rail project is OTHER. Active-only matching dropped the prompt.
    expect(
      windowBindsWorkspace(
        state({ workspacePath: OTHER, activeWorkspacePath: OTHER, additionalWorkspacePaths: [WS] }),
        WS
      )
    ).toBe(true);
  });

  it('matches the primary path while a different project is active in the rail', () => {
    // The bug, second shape: WS is the window's primary, but the user switched
    // the rail to OTHER. resolveActiveWorkspacePath() returned OTHER, so the
    // prompt was dropped even though this window plainly hosts WS.
    expect(
      windowBindsWorkspace(state({ workspacePath: WS, activeWorkspacePath: OTHER }), WS)
    ).toBe(true);
  });

  it('does not match a window with no binding to the workspace', () => {
    expect(windowBindsWorkspace(state({ workspacePath: OTHER }), WS)).toBe(false);
    expect(windowBindsWorkspace(undefined, WS)).toBe(false);
  });
});

describe('selectPromptTargetWindowIds', () => {
  it('targets every window that binds the workspace, not just the active match', () => {
    const windows = [
      win(1, { workspacePath: WS, activeWorkspacePath: OTHER }), // primary WS, rail on OTHER
      win(2, { workspacePath: OTHER, additionalWorkspacePaths: [WS] }), // WS warm in rail
      win(3, { workspacePath: OTHER, activeWorkspacePath: OTHER }), // unrelated
    ];
    expect(selectPromptTargetWindowIds(windows, WS).sort()).toEqual([1, 2]);
  });

  it('falls back to the focused window when none bind the workspace (never drops the prompt)', () => {
    const windows = [
      win(1, { workspacePath: OTHER }, false),
      win(2, { workspacePath: OTHER }, true),
    ];
    expect(selectPromptTargetWindowIds(windows, WS)).toEqual([2]);
  });

  it('falls back to all windows when nothing binds and nothing is focused', () => {
    const windows = [win(1, { workspacePath: OTHER }), win(2, { workspacePath: OTHER })];
    expect(selectPromptTargetWindowIds(windows, WS).sort()).toEqual([1, 2]);
  });

  it('returns [] only when there are no windows', () => {
    expect(selectPromptTargetWindowIds([], WS)).toEqual([]);
  });
});

describe('selectPromptTargetWindowIds with several waiting workspaces', () => {
  it('targets windows that bind any of the waiting workspaces', () => {
    const windows = [
      win(1, { workspacePath: WS }),
      win(2, { workspacePath: OTHER }),
      win(3, { workspacePath: '/Users/me/third' }),
    ];
    expect(selectPromptTargetWindowIds(windows, [WS, OTHER]).sort()).toEqual([1, 2]);
  });
});

describe('windowMayHandlePrompt', () => {
  it('lets a window that got the modal handle it', () => {
    expect(windowMayHandlePrompt([4], 4, state({ workspacePath: OTHER }), [WS])).toBe(true);
  });

  it('lets a window of a second workspace that waits on the shared prompt handle it', () => {
    // 12 workspaces opened at once: the modal went to the WS window only, but
    // OTHER's module start also waits on it. OTHER's window must be able to
    // show and answer it, or a missed modal keeps both modules off.
    expect(windowMayHandlePrompt([1], 2, state({ workspacePath: OTHER }), [WS, OTHER])).toBe(true);
  });

  it('refuses a window with no waiting workspace that never got the modal', () => {
    expect(windowMayHandlePrompt([1], 3, state({ workspacePath: '/Users/me/third' }), [WS, OTHER])).toBe(false);
  });
});

