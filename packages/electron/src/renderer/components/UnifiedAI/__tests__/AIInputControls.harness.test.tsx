// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AIInputControls } from '../AIInputControls';

vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: () => null,
}));

vi.mock('../../../help', () => ({
  HelpTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../ContextUsageDisplay', () => ({ ContextUsageDisplay: () => null }));

// The picker itself has its own test. Here only its place in the toolbar counts.
vi.mock('../../AIChat/HarnessLayerPicker', () => ({
  HarnessLayerPicker: () => <span data-testid="harness-layer-picker" />,
}));

const PROPS = {
  modelPickerOpenRequest: 0,
  focusInput: () => {},
  onActionInsert: () => {},
};

describe('AIInputControls harness picker', () => {
  beforeEach(() => {
    (window as any).electronAPI = { invoke: vi.fn().mockResolvedValue([]) };
  });

  afterEach(cleanup);

  it('AIInputControls shows the picker with workspacePath set and no messages', () => {
    render(<AIInputControls {...PROPS} workspacePath="/w" sessionHasMessages={false} />);
    expect(screen.queryByTestId('harness-layer-picker')).not.toBeNull();
  });

  it('AIInputControls hides the picker when sessionHasMessages is true', () => {
    render(<AIInputControls {...PROPS} workspacePath="/w" sessionHasMessages />);
    expect(screen.queryByTestId('harness-layer-picker')).toBeNull();
  });
});
