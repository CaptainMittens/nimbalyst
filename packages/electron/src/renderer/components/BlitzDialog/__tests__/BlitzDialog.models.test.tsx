// @vitest-environment jsdom

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BlitzDialog } from '../BlitzDialog';

describe('BlitzDialog model list', () => {
  const invoke = vi.fn();

  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue({ success: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        invoke,
        aiGetModels: async () => ({
          success: true,
          grouped: {
            // The user uses this model, but the tool no longer lists it. The row is
            // marked `unavailable`, and the dialog never dropped such a row before.
            'claude-code': [
              { id: 'claude-code:retired', name: 'Retired', provider: 'claude-code', unavailable: true },
            ],
          },
        }),
      },
    });
  });

  afterEach(cleanup);

  it('offers a model that is marked unavailable, and starts the first model by default', async () => {
    render(<BlitzDialog isOpen onClose={vi.fn()} onCreated={vi.fn()} workspacePath="/workspace" />);

    fireEvent.change(screen.getByPlaceholderText(/Enter the prompt to run across all sessions/), {
      target: { value: 'Fix the login bug' },
    });
    const start = await screen.findByRole('button', { name: /Start Blitz \(1 worktree\)/ });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);

    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      'blitz:create',
      expect.objectContaining({
        modelConfig: [{ provider: 'claude-code', model: 'claude-code:retired', count: 1 }],
      }),
    );
  });
});
