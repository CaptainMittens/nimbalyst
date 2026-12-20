import React, { createContext, useContext } from 'react';
import { usageDay } from '../../../shared/dailyUsage';
import type { BoardSession } from './commandCenterSessions';

export type SpendDays = 1 | 7;
export const UsageWindow = createContext({ today: 0, start: 0, period: 'Today' });

export function usageWindow(now: number, days: SpendDays) {
  return { today: usageDay(now), start: usageDay(now, days - 1), period: days === 1 ? 'Today' : 'Last 7 days' };
}

const integer = new Intl.NumberFormat();
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

// The board already supplies one authorized row per project/session. Sum its
// latest snapshot, never the number of cards, launch edges or notifications.
export function useUsage(rows: BoardSession[]) {
  const { today, start, period } = useContext(UsageWindow);
  const projects = new Set<string>();
  let tokenSessions = 0,
    priced = 0,
    tokens = 0,
    cost = 0,
    partial = false;
  for (const { meta, project } of rows) {
    const usage = meta.dailyUsage;
    if (!usage || usage.sessionId !== meta.id || meta.remoteHostDeviceId) continue;
    let hasPrice = false,
      unpriced = false;
    for (const row of usage.days) {
      if (row.day < start || row.day > today) continue;
      if (row.day === today && row.tokens !== undefined) {
        tokenSessions++;
        tokens += row.tokens;
      }
      if (row.costUSD !== undefined) {
        hasPrice = true;
        cost += row.costUSD;
      }
      unpriced ||= row.unpriced;
    }
    if (hasPrice) {
      priced++;
      projects.add(project.path);
      partial ||= unpriced;
    }
  }
  const empty = rows.length ? 'Unknown' : '—';
  return {
    tokens: tokenSessions ? integer.format(tokens) : empty,
    spend: priced ? (cost > 0 && cost < 0.01 ? '<$0.01' : dollars.format(cost)) : empty,
    period,
    tokenSessions,
    priced,
    projects: projects.size,
    partial,
  };
}

export function UsageLine({ rows, compact = false }: { rows: BoardSession[]; compact?: boolean }) {
  const data = useUsage(rows);
  if (compact && !data.tokenSessions && !data.priced) return null;
  return (
    <small className="cc-usage-line">
      Tokens today · {data.tokens} / Spend ({data.period}) · {data.spend}
      {data.partial && ' (partial)'}
    </small>
  );
}

export function UsageSummary({
  rows,
  days,
  setDays,
  children,
}: {
  rows: BoardSession[];
  children: React.ReactNode;
  days: SpendDays;
  setDays: (days: SpendDays) => void;
}) {
  const data = useUsage(rows);
  const projectCount = new Set(rows.map((r) => r.project.path)).size;
  return (
    <section className="cc-usage" aria-label="Usage">
      {children}
      <div>
        Tokens today <strong>{data.tokens}</strong>
        <small>
          {rows.length
            ? data.tokenSessions + ' of ' + rows.length + ' sessions reporting'
            : 'No matching sessions'}
        </small>
      </div>
      <div>
        Reported spend <strong>{data.spend}</strong>
        <small>
          {rows.length
            ? data.priced +
              ' of ' +
              rows.length +
              ' sessions · ' +
              data.projects +
              ' of ' +
              projectCount +
              ' projects'
            : 'No matching projects'}
        </small>
        {data.partial && <small className="cc-warning">Some turns have no price</small>}
      </div>
      <label>
        Spend period
        <select value={days} onChange={(event) => setDays(event.target.value === '7' ? 7 : 1)}>
          <option value="1">Today</option>
          <option value="7">Last 7 days</option>
        </select>
      </label>
      <small className="cc-usage-note">
        Local time · Completed turns since tracking began. Missing prices are excluded.
      </small>
    </section>
  );
}
