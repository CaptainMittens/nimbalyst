/**
 * Codex hook script for Nimbalyst.
 *
 * Codex runs this script before and after a shell, patch, MCP or Agent call (the
 * PreToolUse and PostToolUse hooks). The script reads the hook JSON from stdin, adds the
 * Nimbalyst session id, and posts the result to the receiver inside the Nimbalyst app.
 * The receiver answers with a decision. When the decision is "deny", the script prints
 * the deny answer that Codex understands, and Codex then stops the call.
 *
 * Two modes, picked by the environment variable NIMBALYST_HARNESS:
 * - NIMBALYST_HARNESS=1 (the session has a harness): any failure prints a deny answer, so
 *   a broken hook never lets a call run. A failure is input over 2 MiB, input that is not
 *   JSON, a missing URL, a failed post, a post that takes too long, a reply with a status
 *   other than 200, and a reply the script cannot read.
 * - Not set (no harness): a failure never blocks the call. The script prints nothing, or
 *   an empty answer, and Codex goes on. Only a valid "deny" reply from the receiver blocks.
 *
 * Environment: NIMBALYST_SHELL_HOOK_URL (the receiver address), NIMBALYST_SESSION_ID (the
 * Nimbalyst session id) and NIMBALYST_HARNESS (see above).
 */
const http = require('node:http');

/** The most stdin bytes the script accepts, 2 MiB. */
const MAX_INPUT_BYTES = 2 * 1024 * 1024;

/** The most reply bytes the script reads. A real reply is a few hundred bytes. */
const MAX_REPLY_BYTES = 64 * 1024;

/** The decisions that the receiver may send. */
const KNOWN_DECISIONS = ['deny', 'no-decision', 'allow-once'];

/** True when the session has a harness, so every failure must deny. */
const harnessed = process.env.NIMBALYST_HARNESS === '1';

/** Set once the script has printed its answer, so it prints only once. */
let finished = false;

/**
 * Builds the text that makes Codex stop a call.
 *
 * @param {string} reason - The words Codex shows to the agent.
 * @returns {string} The deny answer as JSON text.
 */
function denyAnswer(reason) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

/**
 * Prints the final answer and ends the script. Only the first call prints.
 *
 * @param {string} text - The answer, or an empty string to print nothing.
 * @returns {void}
 */
function finish(text) {
  if (finished) return;
  finished = true;
  if (text) process.stdout.write(text);
}

/**
 * Handles a failure. With a harness, a failure before a call runs denies the call.
 * Without a harness, a failure never blocks the call.
 *
 * @param {string} reason - What went wrong, in plain words.
 * @param {string | undefined} event - The hook event name when known. A PostToolUse hook
 *   comes after the call ran, so it can no longer deny anything.
 * @returns {void}
 */
function fail(reason, event) {
  if (!harnessed || event === 'PostToolUse') return finish('');
  finish(denyAnswer('Harness hook failed: ' + reason + ' The call is denied.'));
}

/**
 * Reads the whole reply of the receiver, up to a size limit.
 *
 * @param {import('node:http').IncomingMessage} res - The reply from the receiver.
 * @param {(status: number | undefined, body: string | null) => void} done - Called once
 *   with the status code and the reply text. The text is null when the reply was too big
 *   or was cut off.
 * @returns {void}
 */
function readReply(res, done) {
  const chunks = [];
  let size = 0;
  let broken = false;
  res.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_REPLY_BYTES) broken = true;
    else chunks.push(chunk);
  });
  res.on('end', () => done(res.statusCode, broken ? null : Buffer.concat(chunks).toString('utf8')));
  res.on('error', () => done(res.statusCode, null));
  res.on('aborted', () => done(res.statusCode, null));
}

/**
 * Turns a reply from the receiver into the final answer.
 *
 * @param {number | undefined} status - The status code of the reply.
 * @param {string | null} text - The reply text, or null when it could not be read.
 * @param {string | undefined} event - The hook event name.
 * @returns {void}
 */
function answerFromReply(status, text, event) {
  let reply = null;
  try {
    reply = text === null ? null : JSON.parse(text);
  } catch {
    reply = null;
  }
  const valid = reply && typeof reply === 'object' && KNOWN_DECISIONS.includes(reply.decision);
  if (status === 200 && valid && reply.decision === 'deny') {
    const reason = typeof reply.reason === 'string' && reply.reason ? reply.reason : 'Denied by the harness.';
    return finish(denyAnswer(reason));
  }
  if (status !== 200) return fail('The receiver answered with status ' + status + '.', event);
  if (!valid) return fail('The receiver sent an answer the hook cannot read.', event);
  return finish('{}');
}

/**
 * Posts the hook body to the receiver and prints the answer.
 *
 * @param {string} url - The receiver address.
 * @param {string} body - The JSON text to post.
 * @param {string | undefined} event - The hook event name.
 * @returns {void}
 */
function postToReceiver(url, body, event) {
  // The wait must stay above the gate's 10,000 ms limit (GATE_BUDGET_MS in HarnessGate.ts).
  const req = http.request(url, { method: 'POST', timeout: 15000 }, (res) => {
    readReply(res, (status, text) => answerFromReply(status, text, event));
  });
  req.on('timeout', () => req.destroy(new Error('The post took longer than 15 seconds.')));
  req.on('error', (error) => fail('The post failed: ' + error.message + '.', event));
  req.end(body);
}

/**
 * Runs the hook once all of stdin has arrived.
 *
 * @param {Buffer[]} chunks - The stdin pieces.
 * @param {boolean} tooLarge - True when stdin went over the size limit.
 * @returns {void}
 */
function run(chunks, tooLarge) {
  if (tooLarge) return fail('The hook input is larger than 2 MiB.', undefined);
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return fail('The hook input is not valid JSON.', undefined);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('The hook input is not a JSON object.', undefined);
  }
  const event = typeof parsed.hook_event_name === 'string' ? parsed.hook_event_name : undefined;
  const url = process.env.NIMBALYST_SHELL_HOOK_URL;
  if (!url) return fail('The receiver address is missing.', event);
  const sessionId = process.env.NIMBALYST_SESSION_ID;
  try {
    postToReceiver(url, JSON.stringify({ ...parsed, nimbalyst_session_id: sessionId }), event);
  } catch (error) {
    fail('The post could not start: ' + (error instanceof Error ? error.message : String(error)) + '.', event);
  }
}

/** Collects stdin, then runs the hook. */
const chunks = [];
let total = 0;
let tooLarge = false;
process.stdin.on('data', (chunk) => {
  total += chunk.length;
  if (total > MAX_INPUT_BYTES) {
    tooLarge = true;
    chunks.length = 0;
  } else if (!tooLarge) chunks.push(chunk);
});
process.stdin.on('end', () => run(chunks, tooLarge));
