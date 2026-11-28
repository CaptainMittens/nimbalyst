/**
 * Finds out when a tool call writes to a protected file.
 *
 * The protected files are the harness files themselves, the Codex hook script, the
 * OpenCode plugin file and the settings files. An agent that could edit one of them
 * could switch off the rules that bind it, so the gate denies every such write.
 *
 * Reads are allowed. A Bash command that only reads (`cat`, `head`, `git diff` and so on)
 * may name a protected file; any other command that names one is denied.
 *
 * Not covered, on purpose (spec Non-Goals): a path that the command builds at run time
 * (a variable, brace expansion), a symlinked folder, an MCP input that splits the folder
 * and the file name, and write-then-run. The change watch is the backstop for those.
 */
import { existsSync, realpathSync } from 'fs';
import { homedir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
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

/** An MCP input nested deeper than this is not a real tool input; the check denies it. */
const MAX_MCP_DEPTH = 32;

/** True when the value is a plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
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

/** Folds letter case on macOS and Windows, where `A.txt` and `a.txt` are one file. */
function fold(value: string, platform: NodeJS.Platform): string {
  return platform === 'darwin' || platform === 'win32' ? value.toLowerCase() : value;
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
 *         The platform. On `darwin` and `win32` the compare ignores letter case.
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

/** Writes a leading `~` or `~/` as the real home folder. (`~user` is not handled.) */
function expandHome(word: string): string {
  const home = homedir();
  if (word === '~') return home;
  if (word.startsWith('~/')) return home + word.slice(1);
  return word;
}

/**
 * What `shell-quote` puts in place of a variable. `$HOME` becomes the real home folder.
 * Every other variable stays as its own text (`$X` stays `$X`): with no env function,
 * `shell-quote` would replace each one with an empty string and hide it.
 */
function shellEnv(key: string): string {
  return key === 'HOME' ? homedir() : '$' + key;
}

/**
 * `path.matchesGlob` (Node 22 and later; the app needs Node 24) tells if a path fits a glob
 * pattern. This package's `@types/node` is version 18 and does not declare it, so the call
 * goes through a typed cast.
 */
function matchesGlob(filePath: string, pattern: string): boolean {
  return (path as unknown as { matchesGlob(p: string, glob: string): boolean }).matchesGlob(filePath, pattern);
}

/** One glob word of `shell-quote`, such as `{ op: 'glob', pattern: 'a*.cjs' }`. */
type GlobToken = { op: 'glob'; pattern: string };

function isGlobToken(token: unknown): token is GlobToken {
  return isRecord(token) && token.op === 'glob' && typeof token.pattern === 'string';
}

/**
 * Splits a command into plain words and glob patterns. Other operators and comments
 * are dropped.
 */
function shellTokens(command: string): { words: string[]; globs: string[] } {
  try {
    const tokens = parseShellCommand(command, shellEnv);
    return {
      words: tokens.filter((t): t is string => typeof t === 'string'),
      globs: tokens.filter(isGlobToken).map((t) => t.pattern),
    };
  } catch {
    // The command cannot be parsed. Use the whole text so that a name inside it still shows.
    return { words: [command], globs: [] };
  }
}

/** Joins every run of `/` into one `/` and turns each `/./` into `/`, so `/a//./b` reads `/a/b`. */
function collapsePath(text: string): string {
  return text.replace(/\/+/g, '/').replace(/\/(?:\.\/)+/g, '/');
}

/** Every spelling of each protected path that a command may name: as given, and the real path. */
function protectedVariants(protectedPaths: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const p of protectedPaths) {
    if (p.length === 0) continue;
    variants.add(path.resolve(p));
    variants.add(realPathOrParent(p));
  }
  return [...variants];
}

/** True when the text holds the full path of a protected file (after the `/` clean-up). */
function textHasProtectedPath(text: string, variants: readonly string[], platform: NodeJS.Platform): boolean {
  const folded = fold(collapsePath(text), platform);
  return variants.some((v) => folded.includes(fold(v, platform)));
}

/** True when the text of the command names a protected path. */
function commandNamesProtected(command: string, cwd: string, protectedPaths: readonly string[]): boolean {
  const platform = process.platform;
  const paths = [...protectedPaths];
  const variants = protectedVariants(paths);
  const cwdFolders = new Set([fold(path.resolve(cwd), platform), fold(realPathOrParent(cwd), platform)]);
  const { words, globs } = shellTokens(command);

  // The whole text first: it also shows a path that the word split broke apart.
  if (textHasProtectedPath(command, variants, platform)) return true;

  for (const raw of words) {
    const word = expandHome(raw);
    if (word.length === 0) continue;
    // The full path, anywhere in the word (it may sit inside a `python -c "..."` text).
    if (textHasProtectedPath(word, variants, platform) || textHasProtectedPath(path.normalize(word), variants, platform)) {
      return true;
    }
    // A relative word, or one that points at a protected file through a link, resolves here.
    if (isProtectedTarget(path.resolve(cwd, word), paths, platform)) return true;
    // The file name alone, when the command runs in the folder of the file.
    const foldedWord = fold(word, platform);
    for (const v of variants) {
      if (cwdFolders.has(fold(path.dirname(v), platform)) && foldedWord.includes(fold(path.basename(v), platform))) {
        return true;
      }
    }
  }

  // A glob word (`hook.cj*`) names a protected file when the pattern matches its path.
  // `shell-quote` marks only `*` and `?` as globs, so a word with `[` (`hook.c[j]s`) is tried too.
  for (const pattern of [...globs, ...words.filter((w) => w.includes('['))]) {
    const fullPattern = fold(path.resolve(cwd, expandHome(pattern)), platform);
    if (variants.some((v) => matchesGlob(fold(v, platform), fullPattern))) return true;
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
    tokens = parseShellCommand(part, shellEnv);
  } catch {
    return false;
  }
  // `<` reads a file and a glob is only a name pattern. Any other operator may write.
  const hasWriteOperator = tokens.some((t) => typeof t === 'object' && 'op' in t && t.op !== 'glob' && t.op !== '<');
  if (hasWriteOperator) return false;

  const words = tokens.filter((t): t is string => typeof t === 'string');
  if (words.length === 0) return false;
  // `rg --pre <program>` runs that program on each file it searches, so it is not a read.
  if (words.some((w) => w === '--pre' || w.startsWith('--pre='))) return false;
  if (words[0] === 'git') {
    return READ_ONLY_GIT_SUBCOMMANDS.has(words[1] ?? '') && !words.some((w) => w.startsWith('--output'));
  }
  return READ_ONLY_COMMANDS.has(words[0]);
}

/**
 * Reads a part that is exactly `cd <one plain word>` and gives the folder it moves to.
 * Any other form (a variable, a glob, `cd -`, `~user`, extra words) gives `null`, and
 * the folder stays as it was.
 */
function cdTarget(part: string, folder: string): string | null {
  if (/\$\(|`/.test(part)) return null;
  let tokens;
  try {
    tokens = parseShellCommand(part, shellEnv);
  } catch {
    return null;
  }
  if (tokens.length !== 2 || tokens[0] !== 'cd' || typeof tokens[1] !== 'string') return null;
  const target = expandHome(tokens[1]);
  if (target === '' || target.startsWith('-') || target.startsWith('~') || target.includes('$')) return null;
  return path.resolve(folder, target);
}

/**
 * Tells if a Bash command writes to a protected path, or may do so.
 *
 * It is true when a write target of the command is protected, or when the text names a
 * protected path and any part of the command is not read-only. The second rule catches
 * `python -c`, `node -e`, `perl -i`, `ln`, `dd` and `git checkout`, which no list of
 * write forms would cover. The parts run in order: a part that is exactly `cd <folder>`
 * moves the folder for the parts after it, so `cd /res && echo x > hook.cjs` is seen.
 * A `cd` to a plain folder only moves, so it counts as read-only.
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
  const writesProtected = (text: string, folder: string): boolean =>
    parseBashForFileOps(text, folder).some((t) => isProtectedTarget(t, paths, process.platform));

  if (writesProtected(command, cwd)) return true;
  let named = commandNamesProtected(command, cwd, paths);
  let allReadOnly = true;
  let folder = cwd;
  for (const part of splitCommandParts(command)) {
    const moved = cdTarget(part, folder);
    if (moved !== null) {
      folder = moved;
      continue;
    }
    if (writesProtected(part, folder)) return true;
    named = named || commandNamesProtected(part, folder, paths);
    allReadOnly = allReadOnly && isReadOnlyCommand(part);
  }
  return named && !allReadOnly;
}

/**
 * Adds every string value found anywhere inside a JSON value to `out`.
 * Returns true when the value is nested deeper than `MAX_MCP_DEPTH`: the walk stops
 * there and the caller denies, because a walk that stops early could miss a path.
 */
function collectStrings(value: unknown, out: string[], depth = 0): boolean {
  if (typeof value === 'string') {
    out.push(value);
    return false;
  }
  if (typeof value !== 'object' || value === null) return false;
  if (depth >= MAX_MCP_DEPTH) return true;
  return Object.values(value).some((v) => collectStrings(v, out, depth + 1));
}

/**
 * Tells if the input of an MCP tool call holds a protected path. It checks every string
 * value, because a file server that the user added may take its path in any field. A
 * value counts when it leads to a protected path (after a trim, a `file://` conversion
 * and a `~`, `$HOME` or `${HOME}` expansion), or when it holds a protected full path anywhere inside its text.
 * An input nested more than 32 levels deep counts as touching a protected path.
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
 *         True when one string value leads to, or holds, a protected path.
 */
export function mcpTouchesProtected(input: unknown, cwd: string, protectedPaths: readonly string[]): boolean {
  const values: string[] = [];
  if (collectStrings(input, values)) return true;
  const paths = [...protectedPaths];
  const variants = protectedVariants(paths);
  const platform = process.platform;

  return values.some((raw) => {
    let value = raw.trim();
    if (value.length === 0) return false;
    if (/^file:/i.test(value)) {
      try {
        value = fileURLToPath(value);
      } catch {
        // Not a valid file URL. Keep the text as it is.
      }
    }
    // A leading `$HOME` or `${HOME}` (then `/` or the end) is the home folder, like `~`.
    value = expandHome(value).replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, () => homedir());
    return textHasProtectedPath(value, variants, platform) || isProtectedTarget(path.resolve(cwd, value), paths, platform);
  });
}
