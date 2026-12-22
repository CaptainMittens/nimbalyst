/**
 * Points Electron at a custom user data folder, from `NIMBALYST_USER_DATA_DIR`
 * or `--user-data-dir=`.
 *
 * This runs as a side effect of the import, and `bootstrap.ts` must import it
 * first. ESM evaluates every static import before the importing file's body, and
 * modules under `./index.js` open settings stores while they load. When the
 * folder was set in bootstrap's body, those stores had already opened
 * `app-settings.json` and `feature-usage.json` in the real user data folder.
 */
import { app } from 'electron';
import * as path from 'path';

function getCustomUserDataDir(): string | undefined {
  // Check environment variable first (more reliable for npm scripts)
  if (process.env.NIMBALYST_USER_DATA_DIR) {
    return process.env.NIMBALYST_USER_DATA_DIR;
  }

  // Check command line args
  for (const arg of process.argv) {
    if (arg.startsWith('--user-data-dir=')) {
      return arg.substring('--user-data-dir='.length);
    }
  }

  return undefined;
}

const customUserDataDir = getCustomUserDataDir();

if (customUserDataDir) {
  app.setPath('userData', customUserDataDir);
  // Also set appData to parent directory for consistency
  app.setPath('appData', path.dirname(customUserDataDir));
}
