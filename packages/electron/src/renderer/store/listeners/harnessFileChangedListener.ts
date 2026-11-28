/**
 * Centralized IPC listener for harness file changes.
 *
 * Subscribes once at app startup to the `ai:harness-file-changed` event and
 * adds one to `harnessFileChangedCountAtom` each time it arrives. The Stop and
 * Resume bar reads that counter, so no component subscribes to the event.
 *
 * Components MUST NOT subscribe to `ai:harness-file-changed` directly.
 */

import { store } from '@nimbalyst/runtime/store';
import { harnessFileChangedCountAtom } from '../atoms/sessions';

/**
 * Starts listening for harness file changes and counts each one.
 * Call it once when the app starts.
 *
 * @returns A function that stops the listening. Call it when the app shuts down.
 */
export function initHarnessFileChangedListeners(): () => void {
  const unsubscribe = window.electronAPI.on('ai:harness-file-changed', () => {
    store.set(harnessFileChangedCountAtom, (count) => count + 1);
  });

  return () => {
    try {
      unsubscribe();
    } catch {
      // ignore
    }
  };
}
