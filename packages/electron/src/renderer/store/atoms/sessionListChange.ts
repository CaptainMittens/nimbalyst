import { atom } from 'jotai';

// A hint to re-read session metadata, never a source of project access.
// Some host events identify only the session. Subscribers resolve those
// against their own open projects and never query an event-supplied path.
export const sessionListChangeAtom = atom<{ workspacePath?: string; sessionId?: string } | null>(null);
