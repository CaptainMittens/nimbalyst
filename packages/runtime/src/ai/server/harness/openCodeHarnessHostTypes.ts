/**
 * The contract between the OpenCode runtime code and the Electron app for harness rules.
 *
 * The runtime cannot open a local web endpoint, because only the Electron main process may.
 * So the runtime defines what it needs here, and `openCodeHarnessHost.ts` in Electron fills it in.
 */

/**
 * The hidden tool argument that names the OpenCode session of a call to a Nimbalyst MCP server.
 *
 * OpenCode shares one MCP connection between all chats of a folder, so the connection cannot
 * tell which chat calls. The harness plugin (`opencode-harness-plugin.mjs`) adds this argument,
 * the MCP server takes it out again, and the transcript does not show it.
 */
export const OPENCODE_SESSION_ARGUMENT = 'nimbalyst_opencode_session';

/**
 * What the OpenCode provider and protocol ask of the Electron host.
 */
export interface OpenCodeHarnessHost {
  /**
   * Tells the host which Nimbalyst session owns an OpenCode session that the protocol just made.
   *
   * Args:
   *     sessionId::string
   *         The Nimbalyst session id.
   *     openCodeSessionId::string
   *         The id of the root OpenCode session made for it.
   */
  registerRootSession(sessionId: string, openCodeSessionId: string): void;

  /**
   * Refuses to go on when the session has a harness and the running OpenCode server did not
   * report that it loaded the harness plugin.
   *
   * Args:
   *     sessionId::string
   *         The Nimbalyst session id.
   *     serverPid::number | undefined
   *         The process id of the `opencode serve` process that now runs, or undefined when none runs.
   *
   * Returns:
   *     Promise<void>
   *         Resolves when the session may start. A session with no harness always may.
   *
   * Throws:
   *     Error
   *         When the session has a harness and no plugin load call came from this server process.
   */
  assertPluginLoaded(sessionId: string, serverPid: number | undefined): Promise<void>;

  /**
   * Tells if the running OpenCode server loaded the harness plugin. With the plugin, each call
   * to a Nimbalyst MCP server names its own chat.
   *
   * Args:
   *     serverPid::number | undefined
   *         The process id of the `opencode serve` process that now runs, or undefined when none runs.
   *
   * Returns:
   *     boolean
   *         True when the plugin load call came from this server process.
   */
  isPluginLoaded(serverPid: number | undefined): boolean;

  /**
   * Gives the three values that the OpenCode server needs to load the plugin and reach the endpoint.
   *
   * Returns:
   *     { pluginPath: string; endpointUrl: string; token: string }
   *         The plugin file path, the endpoint address (without the token) and the secret token.
   *
   * Throws:
   *     Error
   *         When the endpoint is not listening yet.
   */
  getPluginLaunchConfig(): { pluginPath: string; endpointUrl: string; token: string };

  /**
   * Reads one OpenCode session, to learn its parent.
   *
   * Args:
   *     openCodeSessionId::string
   *         The OpenCode session id.
   *
   * Returns:
   *     Promise<{ id: string; parentID?: string }>
   *         The id and the parent id. A root session has no parent id.
   */
  getOpenCodeSession(openCodeSessionId: string): Promise<{ id: string; parentID?: string }>;
}
