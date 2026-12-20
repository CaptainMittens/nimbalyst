// A desktop-lifetime hold on new prompt claims. Already claimed work can
// finish. Stop generations and scheduled wakeups keep their own semantics.
const paused = new Set<string>();

export function isQueuePaused(sessionId: string) {
  return paused.has(sessionId);
}

export function setQueuePaused(sessionId: string, hold: boolean) {
  if (hold) paused.add(sessionId);
  else paused.delete(sessionId);
}
