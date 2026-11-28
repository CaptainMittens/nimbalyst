/**
 * The harness file chosen in the chat toolbar for the next new session.
 *
 * A harness file (a `.harness` file) holds the rules that limit what an agent
 * may do.
 */

import { atom } from 'jotai';

/**
 * The full path of the harness file the person picked in the chat toolbar.
 * `null` means "No harness": the next new session starts without one, or with
 * the project default.
 *
 * `ChatSidebar` reads this value when it creates a session and sends it as
 * `harnessLayerPath`. A running session never changes when this value changes.
 */
export const harnessLayerPathAtom = atom<string | null>(null);
