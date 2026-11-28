import type http from 'node:http';

/** The most bytes of one request that the Codex receiver and the OpenCode endpoint read: 2 MiB. */
export const MAX_ENDPOINT_BODY_BYTES = 2_097_152;

/**
 * Builds the words the agent reads when the harness denies a call: `Harness rule <id>: <reason>`.
 * The Codex receiver and the OpenCode endpoint both use it. Each wraps the text in its own answer
 * shape, because the OpenCode answer also carries the rule id and the Codex answer does not.
 *
 * Args:
 *     ruleId::string
 *         The rule id, for example `harness:error`.
 *     reason::string
 *         What went wrong, in plain words.
 *
 * Returns:
 *     string
 *         The text of the deny reason.
 */
export function harnessDenyReason(ruleId: string, reason: string): string {
  return `Harness rule ${ruleId}: ${reason}`;
}

/**
 * Reads the whole body of a request, up to the size limit.
 *
 * Args:
 *     req::http.IncomingMessage
 *         The request.
 *
 * Returns:
 *     Promise<string | null>
 *         The body text, or `null` when the body is larger than 2 MiB.
 */
export async function readCappedBody(req: http.IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    bytes += piece.length;
    if (bytes > MAX_ENDPOINT_BODY_BYTES) return null;
    chunks.push(piece);
  }
  return Buffer.concat(chunks).toString('utf8');
}
