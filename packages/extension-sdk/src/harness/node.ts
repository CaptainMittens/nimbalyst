/**
 * The Node-only entry of the harness checker.
 *
 * The shell reader needs two wasm files. In Node they sit in the installed packages
 * `web-tree-sitter` and `tree-sitter-bash`. This file finds them and loads them, so a Node
 * caller does not have to know where the packages live. Use the `harness` entry in a browser.
 */
import { createRequire } from 'node:module';
import { initShellParser } from './unreadable.js';

/**
 * Loads the shell reader from the wasm files inside the installed packages.
 *
 * The packages may sit in a parent folder (the workspace hoists them), so this asks Node to
 * find each file instead of using a fixed path. The returned promise resolves when the reader
 * is ready for `findUnreadableShell`, and rejects when a file is missing or fails to load.
 */
export async function initShellParserFromPackages(): Promise<void> {
  const require = createRequire(import.meta.url);
  const coreWasm = require.resolve('web-tree-sitter/web-tree-sitter.wasm');
  const bashWasm = require.resolve('tree-sitter-bash/tree-sitter-bash.wasm');
  await initShellParser({ coreWasm, bashWasm });
}
