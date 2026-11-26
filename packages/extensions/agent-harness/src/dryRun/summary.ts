/**
 * The one-line summary of a dry run, shown above the list of rule hits.
 */
import type { DryRunResult } from './check';

/**
 * Writes the summary line of a dry run. It says "No sessions found" when no session
 * was checked. Otherwise it reads "Checked N sessions — M rule hits, D at wall deny",
 * with "1 session" and "1 rule hit" for a count of 1. M counts every row. D counts the
 * `deny` rows only.
 *
 * Args:
 *     result::DryRunResult
 *         The result of `checkPastCalls`.
 *
 * Returns:
 *     string
 *         The summary line.
 */
export function summaryLine(result: DryRunResult): string {
  if (result.sessionsChecked === 0) return 'No sessions found';
  const hits = result.rows.length;
  const denies = result.rows.filter((row) => row.decision === 'deny').length;
  const sessionWord = result.sessionsChecked === 1 ? 'session' : 'sessions';
  const hitWord = hits === 1 ? 'rule hit' : 'rule hits';
  return `Checked ${result.sessionsChecked} ${sessionWord} — ${hits} ${hitWord}, ${denies} at wall deny`;
}
