// The host owns placement and identity. Extensions receive neither the prompt
// nor a general IPC handle through this contribution.
type Slot = { row: HTMLElement; id: string; workspacePath: string; key: number };
let slots: Slot[] = [];
let serial = 0;
const subscribers = new Set<() => void>();
function publish(next: Slot[]) {
  slots = next;
  for (const update of subscribers) update();
}
export function registerHarnessSlot(row: HTMLElement, id: string, workspacePath: string) {
  const slot = { row, id, workspacePath, key: ++serial };
  publish([...slots, slot]);
  return () => publish(slots.filter((item) => item !== slot));
}
export const sessionHarness = {
  slots: () => slots,
  subscribe(update: () => void) {
    subscribers.add(update);
    return () => {
      subscribers.delete(update);
    };
  },
  request: (input: unknown) => window.electronAPI.invoke('ai:session-harness', input),
};
