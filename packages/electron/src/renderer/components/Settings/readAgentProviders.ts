/** One extension agent, as `agent-providers:list` reports it. */
export interface AgentProviderListing {
  /** The contribution id: the key that `ai:getModels` uses for `providerLabels`. */
  id: string;
  extensionId: string;
  name: string;
  icon?: string;
  /** The registry status. `active` means that the agent runs now. */
  status: string;
  /** The agent answers a check with its own models. The others read them from their manifest. */
  listsOwnModels: boolean;
  models: Array<{ id: string; name: string }>;
}

/**
 * The extension agents that main lists. A denied agent is not in the list. Every
 * settings page that shows extension agents reads them here. Undefined when the
 * read fails, so the caller can keep what it shows.
 */
export async function readAgentProviders(): Promise<AgentProviderListing[] | undefined> {
  try {
    const reply = (await window.electronAPI.invoke('agent-providers:list')) as
      | { success?: boolean; data?: AgentProviderListing[] }
      | undefined;
    if (reply?.success && Array.isArray(reply.data)) return reply.data;
  } catch (error) {
    console.error('Failed to read the extension agents:', error);
  }
  return undefined;
}
