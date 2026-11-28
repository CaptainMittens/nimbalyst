// @vitest-environment node
import { readdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { expect, it } from 'vitest';

/** The `packages` folder. This file sits in `packages/electron/src/main/services/ai/__tests__`. */
const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');

// 15 calls in 10 files, counted with rg on 2026-11-27; paths start at `packages/`
const CALLS_PER_FILE: Record<string, number> = {
  'runtime/src/ai/server/SessionManager.ts': 2,
  'electron/src/main/services/MetaAgentService.ts': 1,
  'electron/src/main/ipc/BlitzHandlers.ts': 3,
  'electron/src/main/ipc/SessionHandlers.ts': 2,
  'electron/src/main/services/ai/mobileCreateRequestHandlers.ts': 1,
  'electron/src/main/services/SuperLoopService.ts': 1,
  'electron/src/main/services/extensionSessions/extensionSessionsService.ts': 2,
  'electron/src/main/services/voice/VoiceModeService.ts': 1,
  'electron/src/main/services/tutorial/TutorialSessionSeeder.ts': 1,
  'electron/src/main/services/externalSessions/ExternalSessionIngestor.ts': 1,
};
const D4_FILES = Object.keys(CALLS_PER_FILE);

/**
 * Reads a source file under `packages`.
 *
 * Args:
 *     file::string
 *         The path, starting at `packages/`.
 *
 * Returns:
 *     string
 *         The text of the file.
 */
function read(file: string): string {
  return readFileSync(join(PACKAGES, file), 'utf8');
}

/**
 * Counts the matches of a pattern in each non-test source file of `runtime/src` and `electron/src`.
 *
 * Args:
 *     regex::RegExp
 *         A pattern with the `g` flag.
 *
 * Returns:
 *     Record<string, number>
 *         The match count of each file that has at least one match, keyed by path from `packages/`.
 */
function countCallsPerFile(regex: RegExp): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const root of ['runtime/src', 'electron/src']) {
    for (const entry of readdirSync(join(PACKAGES, root), { recursive: true }) as string[]) {
      const parts = entry.split(/[\\/]/);
      if (parts.includes('__tests__') || parts.includes('node_modules') || /\.test\./.test(entry)) continue;
      if (!/\.(ts|tsx)$/.test(entry)) continue;
      const file = `${root}/${parts.join('/')}`;
      const matches = read(file).match(regex);
      if (matches) counts[file] = matches.length;
    }
  }
  return counts;
}

it('the non-test source holds exactly these create calls: the 10 D4 files, with this count in each file', () =>
  expect(countCallsPerFile(/(AISessionsRepository|sessionStore|\bsessions)\.create\(/g)).toEqual(CALLS_PER_FILE));

it('each of the 10 D4 create-site files holds stampHarnessMetadata(', () => {
  for (const f of D4_FILES) expect(read(f)).toContain('stampHarnessMetadata(');
});
