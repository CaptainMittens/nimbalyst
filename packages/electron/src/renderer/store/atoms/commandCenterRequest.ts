import { atom } from 'jotai';

// One-shot navigation from a chat. Never persist this with the Agent layout.
export const workflowBuilderRequestAtom = atom<string | null>(null);

// Resolve again in the owning transcript. Only a session-level fallback
// without a request key may target the latest unanswered request.
export const commandCenterRequestAtom = atom<{
  workspacePath: string;
  sessionId: string;
  requestKey?: string;
  expiresAt: number;
} | null>(null);
