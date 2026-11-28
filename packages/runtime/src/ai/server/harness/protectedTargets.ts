/**
 * Finds out when a tool call writes to a protected file.
 *
 * The protected files are the harness files themselves, the Codex hook script, the
 * OpenCode plugin file and the settings files. An agent that could edit one of them
 * could switch off the rules that bind it, so the gate denies every such write.
 *
 * Reads are allowed. A Bash command that only reads (`cat`, `head`, `git diff` and so on)
 * may name a protected file; any other command that names one is denied.
 */
import { existsSync, realpathSync } from 'fs';
import { homedir } from 'os';
import path from 'path';
import { parse as parseShellCommand } from 'shell-quote';
import { splitCommandParts } from '@nimbalyst/extension-sdk/harness';
import type { ToolCall } from '@nimbalyst/extension-sdk/harness';
import { parseBashForFileOps } from '../permissions/BashCommandAnalyzer';

/** Tools that write to the one file (or files) named in their own input fields. */
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/**
 * The commands that only read. This is a plain list of names (data, not logic).
 * `git diff`, `git log` and `git show` are handled in `isReadOnlyCommand`.
 */
const READ_ONLY_COMMANDS = new Set(['cat', 'head', 'tail', 'less', 'wc', 'grep', 'rg', 'ls', 'stat', 'diff']);
const READ_ONLY_GIT_SUBCOMMANDS = new Set(['diff', 'log', 'show']);

/**
 * The four lines of an `apply_patch` text that name a file. `*** End of File` and
 * `*** Environment ID:` name none, so they are not here.
 */
const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to):[ \t]*(.+)$/;

/** True when the value is a plain object (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Gives the real path of a file, even when the file does not exist yet. A new file
 * takes the real path of its nearest parent folder that exists, plus the rest of
 * the name. This follows symlinks, so a link to a protected file gives the protected path.
 *
 * Args:
 *     target::string
 *         Any path. A relative path resolves against the process folder.
 *
 * Returns:
 *     string
 *         An absolute path. Never throws.
 */
function realPathOrParent(target: string): string {
  let current = path.resolve(target);
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    rest.unshift(path.basename(current));
    current = parent;
  }
  let base = current;
  try {
    base = realpathSync(current);
  } catch {
    // The folder cannot be read. Keep the path as it is.
  }
  return path.join(base, ...rest);
}

/** Folds letter case on macOS, where `A.txt` and `a.txt` are one file. */
function fold(value: string, platform: NodeJS.Platform): string {
  return platform === 'darwin' ? value.toLowerCase() : value;
}

/**
 * Tells if a path is one of the protected paths.
 *
 * Args:
 *     target::string
 *         The path that a tool call writes to.
 *     protectedPaths::string[]
 *         The protected paths. One of them may not exist yet.
 *     platform::NodeJS.Platform
 *         The platform. On `darwin` the compare ignores letter case.
 *
 * Returns:
 *     boolean
 *         True when both paths lead to the same real file.
 */
export function isProtectedTarget(target: string, protectedPaths: string[], platform: NodeJS.Platform): boolean {
  const real = fold(realPathOrParent(target), platform);
  return protectedPaths.some((p) => p.length > 0 && fold(realPathOrParent(p), platform) === real);
}

/** Reads the file names out of the header lines of an `apply_patch` text. */
function patchTargets(patchText: string): string[] {
  const targets: string[] = [];
  // Each line is trimmed, so a here-doc wrapper (`<<'EOF'` first, `EOF` last) names no file.
  for (const line of patchText.split(/\r?\n/)) {
    const match = PATCH_HEADER.exec(line.trim());
    if (match) targets.push(match[1].trim());
  }
  return targets;
}

/**
 * Lists the files that a tool call may write to.
 *
 * Args:
 *     call::ToolCall
 *         The normalized tool call.
 *
 * Returns:
 *     string[]
 *         Absolute paths. A relative path resolves against `call.cwd`. Empty when the
 *         input is not an object or the tool writes no file.
 */
export function writeTargets(call: ToolCall): string[] {
  const input = call.input;
  if (!isRecord(input)) return [];

  if (call.tool === 'Bash') {
    return typeof input.command === 'string' ? parseBashForFileOps(input.command, call.cwd) : [];
  }

  const raw: string[] = [];
  if (FILE_WRITE_TOOLS.has(call.tool)) {
    for (const value of [input.file_path, input.notebook_path]) {
      if (typeof value === 'string') raw.push(value);
    }
    if (Array.isArray(input.edits)) {
      for (const edit of input.edits) {
        if (isRecord(edit) && typeof edit.file_path === 'string') raw.push(edit.file_path);
      }
    }
  } else if (call.tool === 'apply_patch' && typeof input.patchText === 'string') {
    raw.push(...patchTargets(input.patchText));
  }
  return raw.map((p) => path.resolve(call.cwd, p));
}

/**
 * Writes `~`, `~/`, `$HOME` and `${HOME}` as the real home folder, so a word like
 * `~/.config/a.json` can be compared with a protected path.
 */
function expandHome(word: string): string {
  const home = homedir();
  const withHomeVariable = word.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
  if (withHomeVariable === '~') return home;
  if (withHomeVariable.startsWith('~/')) return home + withHomeVariable.slice(1);
  return withHomeVariable;
}

/**
 * Splits a command into its words. Variables stay as text (`$HOME` stays `$HOME`):
 * with no env function, `shell-quote` would replace each one with an empty string and
 * hide the home folder. Operators, globs and comments are dropped; only words stay.
 */
function shellWords(command: string): string[] {
  try {
    return parseShellCommand(command, (key) => '$' + key).filter((t): t is string => typeof t === 'string');
  } catch {
    // The command cannot be parsed. Use the whole text so that a name inside it still shows.
    return [command];
  }
}

/** True when the text of the command names a protected path. */
function commandNamesProtected(command: string, cwd: string, protectedPaths: readonly string[]): boolean {
  const platform = process.platform;
  const paths = protectedPaths.filter((p) => p.length > 0);
  const cwdFolders = new Set([fold(path.resolve(cwd), platform), fold(realPathOrParent(cwd), platform)]);

  for (const word of shellWords(command).map(expandHome)) {
    // A relative word, or one that points at a protected file through a link, resolves here.
    if (word.length > 0 && isProtectedTarget(path.resolve(cwd, word), paths, platform)) return true;

    const foldedWord = fold(word, platform);
    for (const p of paths) {
      for (const variant of new Set([path.resolve(p), realPathOrParent(p)])) {
        // The full path, anywhere in the word (it may sit inside a `python -c "..."` text).
        if (foldedWord.includes(fold(variant, platform))) return true;
        // The file name alone, when the command runs in the folder of the file.
        if (cwdFolders.has(fold(path.dirname(variant), platform)) && foldedWord.includes(fold(path.basename(variant), platform))) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Tells if one single command (no `&&`, `;` or `|`) only reads.
 * A redirect, a command substitution or an unknown command counts as not read-only.
 */
function isReadOnlyCommand(part: string): boolean {
  if (/\$\(|`|<\(|>\(/.test(part)) return false;
  let tokens;
  try {
    tokens = parseShellCommand(part, (key) => '$' + key);
  } catch {
    return false;
  }
  // `<` reads a file and a glob is only a name pattern. Any other operator may write.
  const hasWriteOperator = tokens.some((t) => typeof t === 'object' && 'op' in t && t.op !== 'glob' && t.op !== '<');
  if (hasWriteOperator) return false;

  const words = tokens.filter((t): t is string => typeof t === 'string');
  if (words.length === 0) return false;
  if (words[0] === 'git') {
    return READ_ONLY_GIT_SUBCOMMANDS.has(words[1] ?? '') && !words.some((w) => w.startsWith('--output'));
  }
  return READ_ONLY_COMMANDS.has(words[0]);
}

/**
 * Tells if a Bash command writes to a protected path, or may do so.
 *
 * It is true when a write target of the command is protected, or when the text names a
 * protected path and any part of the command is not read-only. The second rule catches
 * `python -c`, `node -e`, `perl -i`, `ln`, `dd` and `git checkout`, which no list of
 * write forms would cover.
 *
 * Args:
 *     command::string
 *         The whole shell command.
 *     cwd::string
 *         The folder the command runs in.
 *     protectedPaths::readonly string[]
 *         The protected paths.
 *
 * Returns:
 *     boolean
 *         True when the harness must deny the command.
 */
export function bashTouchesProtected(command: string, cwd: string, protectedPaths: readonly string[]): boolean {
  const paths = [...protectedPaths];
  if (parseBashForFileOps(command, cwd).some((t) => isProtectedTarget(t, paths, process.platform))) return true;
  if (!commandNamesProtected(command, cwd, paths)) return false;
  return !splitCommandParts(command).every(isReadOnlyCommand);
}

/** Adds every string value found anywhere inside a JSON value to `out`. */
function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (typeof value === 'object' && value !== null) Object.values(value).forEach((v) => collectStrings(v, out));
}

/**
 * Tells if the input of an MCP tool call holds a protected path. It checks every string
 * value, because a file server that the user added may take its path in any field.
 *
 * Args:
 *     input::unknown
 *         The input of the call.
 *     cwd::string
 *         The folder that a relative value resolves against.
 *     protectedPaths::readonly string[]
 *         The protected paths.
 *
 * Returns:
 *     boolean
 *         True when one string value leads to a protected path.
 */
export function mcpTouchesProtected(input: unknown, cwd: string, protectedPaths: readonly string[]): boolean {
  const values: string[] = [];
  collectStrings(input, values);
  const paths = [...protectedPaths];
  return values.some((v) => v.length > 0 && isProtectedTarget(path.resolve(cwd, expandHome(v)), paths, process.platform));
}
