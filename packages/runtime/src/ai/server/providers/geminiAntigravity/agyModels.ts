import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { scrubProviderApiKeys } from '../../providerApiKeyScrub';
import type { DetectedModelRecord } from '../../modelCatalog/types';
import type { AIModel } from '../../types';
import { EFFORT_LEVELS, type EffortLevel } from '../../effortLevels';
import { AGY_EFFORT_SUFFIX } from '../../agentCapabilities';

export { agyInlineEffortLevel } from '../../agentCapabilities';

const execFileAsync = promisify(execFile);

export type AgyExecFile = (
  command: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;

const inFlightAgyModelListings = new Set<{
  command: string;
  env: NodeJS.ProcessEnv;
  exec: AgyExecFile;
  promise: Promise<AIModel[]>;
}>();

export function resolveAgyBinaryPath(options?: {
  enhancedPath?: string | null;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fileExists?: (candidate: string) => boolean;
}): string | null {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? os.homedir();
  const check = options?.fileExists ?? existsSync;
  const exeName = platform === 'win32' ? 'agy.exe' : 'agy';

  const candidates: string[] = [];

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    candidates.push(
      path.join(localAppData, 'agy', 'bin', exeName),
      path.join(home, '.agy', 'bin', exeName),
      path.join(home, '.local', 'bin', exeName),
    );
  } else {
    candidates.push(
      path.join(home, '.agy', 'bin', exeName),
      path.join(home, '.local', 'bin', exeName),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    );
  }

  const searchPath = options?.enhancedPath || env.PATH || '';
  const delimiter = platform === 'win32' ? ';' : ':';
  for (const entry of searchPath.split(delimiter)) {
    const trimmed = entry.trim().replace(/^"(.*)"$/, '$1');
    if (trimmed) {
      candidates.push(path.join(trimmed, exeName));
    }
  }

  for (const candidate of candidates) {
    try {
      if (check(candidate)) return candidate;
    } catch {
      // Unreadable path -- keep searching.
    }
  }

  return null;
}

/**
 * `agy models` lists one id per model and effort (`gemini-4-carbon-low`,
 * `-medium`, `-high`). A family of two or more effort-suffixed ids becomes one
 * row, `gemini-4-carbon`, with the levels it offers; the effort is chosen in
 * the separate effort selector and applied as the session's `thought_level`,
 * whose model values are these family ids. Ids without an effort suffix
 * (`gemini-pro-orchestrator-argon`) and a lone suffixed id stay as listed.
 */
export function parseAgyModels(output: string): AIModel[] {
  const rows: Array<{ key: string; label?: string }> = [];
  const seen = new Set<string>();
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const match = /^(gemini-[\w.-]+)(?:\s+(.+))?$/.exec(line.trim());
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    rows.push({ key: match[1], label: match[2] });
  }

  const families = new Map<string, Array<{ level: EffortLevel; label?: string }>>();
  for (const row of rows) {
    const suffix = AGY_EFFORT_SUFFIX.exec(row.key);
    if (!suffix) continue;
    const members = families.get(suffix[1]) ?? [];
    members.push({ level: suffix[2] as EffortLevel, label: row.label });
    families.set(suffix[1], members);
  }

  const models = new Map<string, AIModel>();
  for (const row of rows) {
    const suffix = AGY_EFFORT_SUFFIX.exec(row.key);
    const family = suffix ? families.get(suffix[1]) : undefined;
    if (suffix && family && family.length >= 2) {
      if (models.has(suffix[1])) continue;
      const label = family.map(member => member.label?.replace(/\s*\((?:low|medium|high|xhigh)\)\s*$/i, '')).find(Boolean);
      models.set(suffix[1], {
        id: `antigravity-gemini-agent:agy/${suffix[1]}`,
        name: `${label ?? suffix[1]} (Antigravity CLI)`,
        provider: 'antigravity-gemini-agent',
        effortLevels: EFFORT_LEVELS.map(entry => entry.key).filter(key => family.some(member => member.level === key)),
      });
      continue;
    }
    const existing = models.get(row.key);
    models.set(row.key, {
      id: `antigravity-gemini-agent:agy/${row.key}`,
      name: `${row.label ?? row.key} (Antigravity CLI)`,
      provider: 'antigravity-gemini-agent',
      ...(existing?.effortLevels ? { effortLevels: existing.effortLevels } : {}),
    });
  }
  return [...models.values()];
}

/** `agy models` gets this long to answer. The process is killed after it. */
export const AGY_MODELS_TIMEOUT_MS = 10_000;

const AGY_ROW_PREFIX = 'antigravity-gemini-agent:agy/';

/** The row that starts agy on its own default model. Every Gemini list begins with it. */
export function agyDefaultModel(): AIModel {
  return {
    id: 'antigravity-gemini-agent:agy/default',
    name: 'Antigravity CLI (default model)',
    provider: 'antigravity-gemini-agent',
  };
}

/** What a saved list keeps of one row that `parseAgyModels` built. */
export function agyRecordFromRow(row: AIModel): DetectedModelRecord {
  return {
    rowId: row.id,
    model: row.id.slice(AGY_ROW_PREFIX.length),
    displayName: row.name,
    ...(row.effortLevels ? { effortLevels: row.effortLevels } : {}),
  };
}

/** The picker row for a record. It equals the row that `parseAgyModels` built. */
export function agyRowFromRecord(record: DetectedModelRecord): AIModel {
  const effortLevels = EFFORT_LEVELS.map(entry => entry.key).filter(key => record.effortLevels?.includes(key));
  return {
    id: record.rowId,
    name: record.displayName,
    provider: 'antigravity-gemini-agent',
    ...(effortLevels.length > 0 ? { effortLevels } : {}),
  };
}

/**
 * The models that `agy models` reports, after the family collapse. The default
 * row (`agyDefaultModel`) is not one of them. A failed call rejects with the
 * error from `execFile`, as it is: its `killed` and `code` tell a timeout from an
 * exit with an error. The caller says what the failure means.
 */
export function listAgyModels(
  command: string,
  env: NodeJS.ProcessEnv,
  exec: AgyExecFile = execFileAsync,
): Promise<AIModel[]> {
  // The same binary can serve different profiles. Only share an equivalent
  // invocation, and never serialize the child environment into a cache key.
  const childEnv = scrubProviderApiKeys({ ...process.env, ...env });
  for (const pending of inFlightAgyModelListings) {
    if (pending.command === command && pending.exec === exec && isDeepStrictEqual(pending.env, childEnv)) {
      return pending.promise;
    }
  }

  const promise = (async () => {
    const { stdout } = await exec(command, ['models'], {
      timeout: AGY_MODELS_TIMEOUT_MS,
      windowsHide: true,
      env: childEnv,
    });
    return parseAgyModels(stdout);
  })().finally(() => {
    inFlightAgyModelListings.delete(listing);
  });

  const listing = { command, env: childEnv, exec, promise };
  inFlightAgyModelListings.add(listing);
  return promise;
}
