/**
 * Tests for the template picker: the 4 buttons that start a new harness file.
 *
 * Every test checks what the picker hands to `onPick` and whether a button is
 * disabled, not how the picker looks.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as rtl from '@testing-library/react';
import { TemplatePicker } from '../TemplatePicker';
import { TEMPLATES } from '../templates';

const { render, screen, fireEvent, cleanup } = rtl;

afterEach(cleanup);

/** The 4 button labels, in the order the picker shows them. */
const LABELS = ['Solo build', 'Lead and children', 'Read-only research', 'Untrusted repo'];

/**
 * Shows the picker and returns the spy that receives the picked text.
 *
 * Args:
 *     readOnly::boolean
 *         True when the file is read only, so the buttons must be disabled.
 *
 * Returns:
 *     { onPick: ReturnType<typeof vi.fn> }
 *         The spy that receives the text of each picked template.
 */
function renderPicker(readOnly: boolean) {
  const onPick = vi.fn();
  render(<TemplatePicker readOnly={readOnly} onPick={onPick} />);
  return { onPick };
}

/** Checks the buttons of the template picker. */
describe('TemplatePicker', () => {
  /**
   * A click on the Solo build button hands the full solo-build file text to `onPick`.
   */
  it('a click on Solo build calls onPick with the solo-build text', () => {
    const { onPick } = renderPicker(false);
    fireEvent.click(screen.getByRole('button', { name: /Solo build/ }));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(TEMPLATES.find((t) => t.name === 'solo-build')!.text);
  });

  /**
   * The picker shows 4 buttons, one for each label, and each click hands back its own text.
   */
  it('all 4 buttons show the 4 labels', () => {
    const { onPick } = renderPicker(false);
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(4);
    LABELS.forEach((label, i) => {
      expect(buttons[i].textContent).toContain(label);
      fireEvent.click(buttons[i]);
      expect(onPick).toHaveBeenLastCalledWith(TEMPLATES[i].text);
    });
    expect(onPick).toHaveBeenCalledTimes(4);
  });

  /**
   * With a read only file every button is disabled, and a click hands nothing back.
   */
  it('with readOnly all 4 buttons are disabled', () => {
    const { onPick } = renderPicker(true);
    const buttons = screen.getAllByRole('button') as HTMLButtonElement[];
    expect(buttons).toHaveLength(4);
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(onPick).not.toHaveBeenCalled();
  });
});
