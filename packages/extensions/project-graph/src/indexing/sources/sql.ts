/**
 * Small shared helpers for the database-backed sources.
 */
import type { PanelHost } from '@nimbalyst/extension-sdk';

/** The host's named-query reader, bound to `host.data`. */
export type ReadFn = NonNullable<PanelHost['data']>['read'];

/**
 * The named-query reader, or `null` when the extension does not hold the
 * database read permission. Callers must report that as `unavailable` rather
 * than as an empty result: "no permission" and "no records" are different
 * answers. The host binds every read to this window's workspace, so callers
 * never pass one.
 *
 * Args:
 *   host: The panel host the extension runs against.
 *
 * Returns:
 *   `host.data.read` bound to `host.data`, or `null` when it is absent.
 */
export function requireRead(host: PanelHost): ReadFn | null {
  const read = host.data?.read;
  return typeof read === 'function' ? (read.bind(host.data) as ReadFn) : null;
}

/**
 * Normalize the `[{ n }]` rows of a count read into a number.
 *
 * PGLite returns a bigint-ish value that arrives as a string for large counts;
 * better-sqlite3 returns a number. Both are coerced here, and an unparseable
 * result becomes `null` (unknown) rather than 0 (which would read as "empty").
 *
 * Args:
 *   rows: The rows a count read returned.
 *
 * Returns:
 *   The count, or `null` when the rows hold no usable number.
 */
export function countRows(rows: Array<{ n: number | string | null }>): number | null {
  const raw = rows[0]?.n;
  if (raw == null) return null;
  const n = typeof raw === 'string' ? Number(raw) : raw;
  return Number.isFinite(n) ? n : null;
}
