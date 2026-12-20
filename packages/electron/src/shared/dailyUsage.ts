import type { SessionMeta } from '@nimbalyst/runtime/ai/adapters/sessionStore';

export type DailyUsage = NonNullable<SessionMeta['dailyUsage']>;

/** Calendar arithmetic keeps local midnight correct across daylight saving changes. */
export function usageDay(timestamp: number, daysAgo = 0) {
  const date = new Date(timestamp);
  date.setDate(date.getDate() - daysAgo);
  return date.setHours(0, 0, 0, 0);
}
