/**
 * Nimbalyst harness plugin for OpenCode.
 *
 * OpenCode loads this file inside its own server process (the `opencode serve` child that
 * Nimbalyst starts). Before every tool call, OpenCode runs the `tool.execute.before` hook. The
 * hook sends the call to the Nimbalyst endpoint on 127.0.0.1 and waits for the answer. When
 * the answer is "deny", the hook throws an error, and OpenCode does not run the tool.
 *
 * The plugin reads two environment values that Nimbalyst sets when it starts the server:
 *   NIMBALYST_HARNESS_URL    the endpoint address, for example http://127.0.0.1:51234
 *   NIMBALYST_HARNESS_TOKEN  the secret that goes at the end of the address
 *
 * When the plugin loads, it posts the process id of the server once. Nimbalyst refuses to start
 * a session with a harness on a server that did not post it.
 *
 * This file is plain JavaScript with no build step. The plugin types are written by hand as
 * JSDoc typedefs, because the `@opencode-ai/plugin` package pulls in a beta dependency chain
 * (Joshua, 2026-11-27). They hold only the fields that this file reads. They match OpenCode 1.19.5.
 */

/**
 * The longest time the plugin waits for the endpoint: 15 seconds. A longer wait counts as a failure.
 * This wait must stay above the gate's 10,000 ms limit (GATE_BUDGET_MS in HarnessGate.ts).
 * The plugin stays fail closed on purpose. That is safe for a session with no harness only because
 * the endpoint answers "no-decision" fast for such a session.
 */
const POST_TIMEOUT_MS = 15000;

/**
 * The hidden argument that names the calling OpenCode session. The same name stands in
 * `openCodeHarnessHostTypes.ts` (OPENCODE_SESSION_ARGUMENT).
 */
const SESSION_ARGUMENT = 'nimbalyst_opencode_session';

/**
 * The tools of Nimbalyst's own MCP servers: `nimbalyst_<tool>` and `nimbalyst-<server>_<tool>`.
 * The extension-dev server is left out, because it does not take the hidden argument out.
 */
const NIMBALYST_TOOL = /^nimbalyst(?!-extension-dev_)(-[^_]+)?_/;

/**
 * What OpenCode passes to a plugin when it loads. This plugin does not read any field of it.
 * @typedef {object} PluginContext
 */

/**
 * The first argument of the `tool.execute.before` hook.
 * @typedef {object} ToolExecuteBeforeInput
 * @property {string} tool The OpenCode tool id, for example `bash`.
 * @property {string} sessionID The OpenCode session that makes the call.
 * @property {string} callID The id of this call.
 */

/**
 * The second argument of the `tool.execute.before` hook.
 * @typedef {object} ToolExecuteBeforeOutput
 * @property {unknown} args The arguments of the call.
 */

/**
 * What a plugin function gives back to OpenCode: the hooks it wants to run.
 * @typedef {object} PluginHooks
 * @property {(input: ToolExecuteBeforeInput, output: ToolExecuteBeforeOutput) => Promise<void>} tool.execute.before
 *   Runs before each tool call. A thrown error stops the call.
 */

/**
 * Builds the address of the endpoint from the environment.
 *
 * @returns {string} The address with the token at the end.
 * @throws {Error} When the address or the token is missing.
 */
function endpointAddress() {
  const url = process.env.NIMBALYST_HARNESS_URL;
  const token = process.env.NIMBALYST_HARNESS_TOKEN;
  if (!url || !token) {
    throw new Error('Nimbalyst harness: the endpoint address or token is missing, so the tool call is denied.');
  }
  return `${url.replace(/\/+$/, '')}/${token}`;
}

/**
 * Sends one JSON message to the endpoint and returns the JSON answer.
 *
 * @param {unknown} body The message.
 * @returns {Promise<{ decision?: string, reason?: string }>} The answer of the endpoint.
 * @throws {Error} When the endpoint does not answer in 15,000 ms, answers with a status other
 *   than 200, or answers with text that is not a JSON object.
 */
async function postToEndpoint(body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    const response = await fetch(endpointAddress(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (response.status !== 200) {
      throw new Error(`Nimbalyst harness: the endpoint answered with status ${response.status}, so the tool call is denied.`);
    }
    const answer = await response.json();
    if (!answer || typeof answer !== 'object') {
      throw new Error('Nimbalyst harness: the endpoint answer is not valid, so the tool call is denied.');
    }
    return answer;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error('Nimbalyst harness: the endpoint did not answer in time, so the tool call is denied.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The hook that runs before each tool call. It sends the call to the endpoint and throws
 * when the answer is not "no-decision" or "allow-once". Then it names the calling session in
 * the arguments of a Nimbalyst tool, because all chats of a folder share one MCP connection.
 *
 * @param {ToolExecuteBeforeInput} input The tool id and the OpenCode session id.
 * @param {ToolExecuteBeforeOutput} output The arguments of the call.
 * @returns {Promise<void>} Resolves when the call may run.
 * @throws {Error} When the endpoint denies the call, fails, or does not answer in time.
 */
async function toolExecuteBefore(input, output) {
  const answer = await postToEndpoint({ sessionID: input.sessionID, tool: input.tool, args: output.args });
  if (answer.decision !== 'no-decision' && answer.decision !== 'allow-once') {
    throw new Error(answer.reason || 'Nimbalyst harness: the call is denied.');
  }
  // OpenCode sends this same object to the MCP server, so the change must be in place.
  if (NIMBALYST_TOOL.test(input.tool) && output.args && typeof output.args === 'object') {
    output.args[SESSION_ARGUMENT] = input.sessionID;
  }
}

/**
 * The plugin function. OpenCode calls it once when it loads the plugin.
 *
 * @param {PluginContext} _ctx What OpenCode passes in. This plugin does not use it.
 * @returns {Promise<PluginHooks>} The `tool.execute.before` hook.
 */
export default async function harnessPlugin(_ctx) {
  // The load call tells Nimbalyst that this server runs the plugin. When it fails, the plugin
  // still loads: Nimbalyst then sees no load call and refuses a session that has a harness.
  try {
    await postToEndpoint({ kind: 'plugin-loaded', pid: process.pid });
  } catch {
    // Nothing to do here. The missing load call is the signal.
  }
  return { 'tool.execute.before': toolExecuteBefore };
}
