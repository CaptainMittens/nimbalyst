/**
 * Read the choices of an ACP select option (`SessionConfigOption`). The Codex
 * and Copilot adapters both need them: an agent lists its models, and its
 * thinking levels, as the choices of a select. An agent may put its choices in
 * groups. These helpers read a reply from another program, so they never throw.
 */

import type { SessionConfigOption } from '@agentclientprotocol/sdk';

/** One choice of a select option. */
export interface SelectOptionEntry {
  value: string;
  name: string;
  description?: string;
}

/**
 * Read one choice. Returns null when the choice has no string `value`. A
 * missing `name` becomes the value. The function leaves out a missing or empty
 * `description`.
 */
export function toSelectOptionEntry(choice: unknown): SelectOptionEntry | null {
  if (typeof choice !== 'object' || choice === null) return null;
  const { value, name, description } = choice as { value?: unknown; name?: unknown; description?: unknown };
  if (typeof value !== 'string') return null;
  return {
    value,
    name: typeof name === 'string' && name.trim() ? name : value,
    ...(typeof description === 'string' && description.trim() ? { description } : {}),
  };
}

/**
 * Read the choices of a select option as one list, in the order that the agent
 * gave them. Choices in a group come out of the group. An option that is not a
 * select has no choices.
 */
export function readSelectOptionEntries(option: SessionConfigOption | undefined): SelectOptionEntry[] {
  if (!option || option.type !== 'select' || !Array.isArray(option.options)) {
    return [];
  }
  const entries: SelectOptionEntry[] = [];
  for (const item of option.options as unknown[]) {
    const choice = toSelectOptionEntry(item);
    if (choice) {
      entries.push(choice);
      continue;
    }
    const grouped = (item as { options?: unknown } | null)?.options;
    if (!Array.isArray(grouped)) continue;
    for (const nested of grouped) {
      const nestedChoice = toSelectOptionEntry(nested);
      if (nestedChoice) entries.push(nestedChoice);
    }
  }
  return entries;
}
