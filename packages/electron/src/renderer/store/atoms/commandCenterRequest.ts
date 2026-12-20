import { atom } from 'jotai';

// Resolve again in the owning transcript. Only a session-level fallback
// without a request key may target the latest unanswered request.
export const commandCenterRequestAtom = atom<{
  workspacePath: string;
  sessionId: string;
  requestKey?: string;
  expiresAt: number;
} | null>(null);
