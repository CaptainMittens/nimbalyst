/**
 * Finds and reads the harness files for the dry run panel.
 *
 * Three folders hold harness files: `.nimbalyst/harnesses` in the project, the
 * workspace root folder itself (where the panel writes a new file), and `harnesses`
 * in the global folder of the extension (the user harnesses). The panel has no file
 * list call, so it asks the shell through `host.exec` (`ls`, `find` and `cat`).
 * On Windows those commands fail, and the list stays empty.
 *
 * The shell commands hold two outside values: a base path from the host and a file
 * name from `ls` or `find`. Each one is checked before it goes into single quotes. A
 * name must match `NAME`, and a path with a single quote is refused. The checks make
 * an escape function unnecessary, and the quote wrap is the only hand-written part (a
 * library `quote` would be a new dependency for two calls). Path joins use `pathe`.
 */
import { isAbsolute, join } from 'pathe';
import type { PanelHost } from '@nimbalyst/extension-sdk';

/** Where a harness file lives: the project folder, the workspace root folder, or the user folder. */
export type HarnessFolder = 'project' | 'workspace' | 'user';

/** One harness file that the picker can show. */
export interface HarnessFileRef {
  /** Which folder the file is in. */
  folder: HarnessFolder;
  /** The folder path: `.nimbalyst/harnesses`, `.` for the workspace root, or the absolute `<global>/harnesses`. */
  dir: string;
  /** The file name, such as `team.harness`. */
  name: string;
}

/** The project folder, relative to the workspace. `host.exec` runs in the workspace folder. */
const PROJECT_DIR = '.nimbalyst/harnesses';

/** The workspace root folder, relative to the workspace. `host.exec` runs in the workspace folder. */
const WORKSPACE_DIR = '.';

/** The shell command that lists the `.harness` files that sit in the workspace root folder, one `./name` per line. */
const WORKSPACE_FIND = "find . -maxdepth 1 -type f -name '*.harness'";

/** A file name that is safe to put into a shell command: plain characters and the `.harness` ending. */
const NAME = /^[A-Za-z0-9._-]+\.harness$/;

/**
 * Tells whether a path can go inside single quotes without an escape.
 *
 * Args:
 *     path::string
 *         The path to check.
 *
 * Returns:
 *     boolean
 *         True when the path has no single quote.
 */
function isQuotable(path: string): boolean {
  return !path.includes("'");
}

/**
 * Lists the harness files of one folder.
 *
 * Args:
 *     host::Pick<PanelHost, 'exec'>
 *         The host that runs the shell command.
 *     folder::HarnessFolder
 *         The folder kind, copied into each entry.
 *     dir::string
 *         The folder path, copied into each entry.
 *     command::string
 *         The `ls` command for that folder, or the `find` command for the workspace
 *         root. A leading `./` on a line (the `find` form) is removed before the check.
 *
 * Returns:
 *     Promise<HarnessFileRef[]>
 *         The entries whose name is valid. Empty when the command ends with a non-zero exit code.
 */
async function listFolder(
  host: Pick<PanelHost, 'exec'>,
  folder: HarnessFolder,
  dir: string,
  command: string,
): Promise<HarnessFileRef[]> {
  const result = await host.exec(command);
  if (result.exitCode !== 0) return [];
  return result.stdout
    .split('\n')
    .map((line) => line.trim().replace(/^\.\//, ''))
    .filter((name) => NAME.test(name))
    .map((name) => ({ folder, dir, name }));
}

/** The harness files that were found, and the reason a folder was left out. */
export interface HarnessFileList {
  /** The project files first, then the workspace root files, then the user files. */
  files: HarnessFileRef[];
  /** Why the user folder was not searched, in words. Null when no folder was left out. */
  skipped: string | null;
}

/**
 * Lists the harness files of the project folder, then of the workspace root folder,
 * and then of the user folder. A folder that fails to list gives no entries. A user
 * folder path with a single quote is refused, its `ls` never runs, and the reason
 * comes back in `skipped`. A file with the same name in two folders gives two
 * entries. The root listing needs no workspace path, because `host.exec` runs in
 * the workspace folder.
 *
 * Args:
 *     host::Pick<PanelHost, 'exec' | 'files'>
 *         The host that runs the shell commands and tells the global folder path.
 *
 * Returns:
 *     Promise<HarnessFileList>
 *         The files, and the reason a folder was left out (or null). The promise
 *         rejects when `exec` or `getGlobalBasePath` itself fails.
 */
export async function findHarnessFiles(host: Pick<PanelHost, 'exec' | 'files'>): Promise<HarnessFileList> {
  const project = await listFolder(host, 'project', PROJECT_DIR, `ls -1 ${PROJECT_DIR}`);
  const workspace = await listFolder(host, 'workspace', WORKSPACE_DIR, WORKSPACE_FIND);
  const userDir = join(await host.files.getGlobalBasePath(), 'harnesses');
  if (!isQuotable(userDir)) {
    return {
      files: [...project, ...workspace],
      skipped: `The user folder was not searched: its path has a single quote (${userDir}).`,
    };
  }
  const user = await listFolder(host, 'user', userDir, `ls -1 -- '${userDir}'`);
  return { files: [...project, ...workspace, ...user], skipped: null };
}

/**
 * Lists the harness files of the project folder, the workspace root folder and the
 * user folder, without the reason a folder was left out. `findHarnessFiles` gives both.
 *
 * Args:
 *     host::Pick<PanelHost, 'exec' | 'files'>
 *         The host that runs the shell commands and tells the global folder path.
 *
 * Returns:
 *     Promise<HarnessFileRef[]>
 *         The project files first, then the workspace root files, then the user
 *         files. The promise rejects when `exec` or `getGlobalBasePath` itself fails.
 */
export async function listHarnessFiles(host: Pick<PanelHost, 'exec' | 'files'>): Promise<HarnessFileRef[]> {
  return (await findHarnessFiles(host)).files;
}

/**
 * Gives the absolute path of a harness file, for a place that cannot use the
 * workspace-relative path (for example, to open the file in an editor).
 *
 * Args:
 *     workspacePath::string
 *         The absolute path of the workspace folder.
 *     ref::HarnessFileRef
 *         The file. A user file has an absolute `dir`; the other kinds have a `dir`
 *         relative to the workspace.
 *
 * Returns:
 *     string
 *         The `dir` of the file when it is absolute, else the workspace path, the
 *         `dir` and the name joined.
 */
export function harnessFilePath(workspacePath: string, ref: HarnessFileRef): string {
  return isAbsolute(ref.dir) ? join(ref.dir, ref.name) : join(workspacePath, ref.dir, ref.name);
}

/**
 * Reads the text of one harness file with `cat`.
 *
 * Args:
 *     host::Pick<PanelHost, 'exec'>
 *         The host that runs the shell command.
 *     ref::HarnessFileRef
 *         The file to read.
 *
 * Returns:
 *     Promise<string>
 *         The file text. The promise rejects when the name is not valid, when the
 *         folder path has a single quote, or when `cat` ends with a non-zero exit code.
 */
export async function readHarnessFile(host: Pick<PanelHost, 'exec'>, ref: HarnessFileRef): Promise<string> {
  const path = join(ref.dir, ref.name);
  if (!NAME.test(ref.name) || !isQuotable(path)) throw new Error(`Cannot read "${ref.name}": the name or the folder is not allowed.`);
  const result = await host.exec(`cat -- '${path}'`);
  if (result.exitCode !== 0) {
    throw new Error(`Cannot read ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }
  return result.stdout;
}
