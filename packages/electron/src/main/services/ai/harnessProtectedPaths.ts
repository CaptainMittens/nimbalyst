import { app } from 'electron';
import { createRequire } from 'node:module';
import path from 'node:path';
import { getPackageRoot } from '../../utils/appPaths';
import { getSettingsStorePaths } from '../../utils/store';

/**
 * Builds the path of a file that ships with the app. A packaged app keeps it
 * next to the other resources. A dev build keeps it in the `resources` folder
 * of the electron package.
 *
 * @param fileName The file name inside the resources folder.
 * @returns The absolute path of that file for the current build.
 */
function resourceFilePath(fileName: string): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, fileName)
    : path.join(getPackageRoot(), 'resources', fileName);
}

/**
 * The path of the Codex shell hook script. The file may not exist yet; this
 * function only builds the path.
 *
 * @returns The absolute path of `codex-shell-hook.cjs`.
 */
export function codexHookScriptPath(): string {
  return resourceFilePath('codex-shell-hook.cjs');
}

/**
 * The path of the OpenCode harness plugin file. The file may not exist yet;
 * this function only builds the path.
 *
 * @returns The absolute path of `opencode-harness-plugin.mjs`.
 */
export function openCodePluginPath(): string {
  return resourceFilePath('opencode-harness-plugin.mjs');
}

/**
 * The paths of the two wasm files that the shell parser loads. A packaged app
 * keeps both under its resources folder. A dev build asks Node to find them from
 * the `extension-sdk` package next to the electron package (the workspace may keep
 * them in a parent `node_modules` folder).
 *
 * @returns An object with `coreWasm` (the web-tree-sitter runtime) and
 *   `bashWasm` (the bash grammar), both as absolute paths.
 */
export function shellParserWasmPaths(): { coreWasm: string; bashWasm: string } {
  if (app.isPackaged) {
    return {
      coreWasm: path.join(process.resourcesPath, 'web-tree-sitter.wasm'),
      bashWasm: path.join(process.resourcesPath, 'tree-sitter-bash.wasm'),
    };
  }
  // The workspace hoists both packages, so ask Node to find each file as the `extension-sdk`
  // package would, instead of building a fixed `node_modules` path.
  const sdkRequire = createRequire(path.join(getPackageRoot(), '..', 'extension-sdk', 'package.json'));
  return {
    coreWasm: sdkRequire.resolve('web-tree-sitter/web-tree-sitter.wasm'),
    bashWasm: sdkRequire.resolve('tree-sitter-bash/tree-sitter-bash.wasm'),
  };
}

/**
 * The files an agent must never write, whatever the harness says: the app
 * settings file, the workspace settings file, the Codex hook script and the
 * OpenCode plugin file.
 *
 * @returns A new array of absolute file paths, settings files first.
 */
export function getFixedProtectedPaths(): string[] {
  return [...getSettingsStorePaths(), codexHookScriptPath(), openCodePluginPath()];
}
