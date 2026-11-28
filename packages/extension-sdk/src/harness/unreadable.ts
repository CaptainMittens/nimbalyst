/**
 * Finds shell commands that the harness checker cannot read safely.
 *
 * The checker compares a Bash command with the rules of a harness file. It can only do that
 * when the command is a plain list of simple commands. A command that builds more commands
 * at run time (a command substitution, `eval`, `bash -c`, a pipe into a shell) hides what
 * will really run. A harnessed session denies such a command and tells the agent to split it.
 *
 * The text is parsed with `web-tree-sitter` and the `tree-sitter-bash` grammar. This file only
 * walks the syntax tree the parser returns. It has no `node:` import, so a browser bundle can
 * load it. The caller passes the two wasm locations.
 */
import { Language, Parser } from 'web-tree-sitter';
import type { Node } from 'web-tree-sitter';

/** Where the two wasm files are. A Node caller passes file paths and a browser caller passes URLs. */
export type ShellParserPaths = {
  /** The `web-tree-sitter.wasm` file (the parser engine). */
  coreWasm: string;
  /** The `tree-sitter-bash.wasm` file (the Bash grammar). */
  bashWasm: string;
};

/**
 * The most syntax nodes one command may have. A command past this size is too large to read,
 * so the walk stops and the command counts as unreadable. This keeps the walk bounded.
 */
const MAX_NODES = 100_000;

/** Program names that start a new shell. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);

/** Programs that run a text string with `-c`: every shell, and `su` (it runs the string as another user). */
const STRING_RUNNERS = new Set([...SHELLS, 'su']);

/** Programs that run another program, so a shell after them is still a shell that runs. */
const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nice', 'nohup', 'time', 'sudo', 'doas', 'timeout']);

/** Programs that run text as commands (`eval`, `trap`) or build commands from input (`xargs`). */
const COMMAND_BUILDERS = new Set(['eval', 'xargs', 'trap']);

/** A flag group that holds `c` (`-c`, `-lc`, `-xc`) or `--command`. The program runs a text string with it. */
const RUN_STRING_FLAG = /^(--command(=.*)?|-[A-Za-z]*c[A-Za-z]*)$/;

/** Characters that make a plain word hide its real text: an escape, a glob or a home folder (`b\ash`, `/bin/ba?h`). */
const HIDING_CHARS = /[\\*?[\]~]/;

const REASON_SPLIT = 'Split the command into simple commands';

const REASONS = {
  substitution: `This command runs another command inside it with a command substitution. ${REASON_SPLIT} that run one after another.`,
  processSubstitution: `This command runs another command inside it with a process substitution. ${REASON_SPLIT} and use a file between them.`,
  builder: `This command runs text as commands (eval or xargs), so its real action is hidden. ${REASON_SPLIT} that name each program.`,
  shellString: `This command starts a new shell that runs a text string. ${REASON_SPLIT} and run each program directly.`,
  shellInput: `This command sends text into a shell, so its real action is hidden. ${REASON_SPLIT} and run each program directly.`,
  hereDocSubstitution: `This here-doc holds a backtick or a command substitution that the shell runs. ${REASON_SPLIT}, or quote the here-doc end word.`,
  dynamicName: `This command takes its program name from a variable or a quoted text, so its real action is hidden. ${REASON_SPLIT} that name each program in plain text.`,
  parseError: `This command is not valid shell text that can be read safely. ${REASON_SPLIT} and fix the syntax.`,
  tooLarge: `This command is too large to read. ${REASON_SPLIT} and run them one at a time.`,
} as const;

/** The loaded parser, or null while no load has finished. */
let parser: Parser | null = null;
/** The one load attempt. The first call to `initShellParser` fixes the paths. */
let loading: Promise<void> | null = null;

/**
 * Loads the two wasm files once. The first call fixes the two locations and later calls return
 * the same promise. When the load fails, the promise rejects and no parser counts as loaded,
 * so a later call may try again.
 */
export function initShellParser(paths: ShellParserPaths): Promise<void> {
  if (loading) return loading;
  const attempt = (async () => {
    await Parser.init({ locateFile: () => paths.coreWasm });
    const language = await Language.load(paths.bashWasm);
    const next = new Parser();
    next.setLanguage(language);
    parser = next;
  })();
  loading = attempt;
  attempt.catch(() => {
    if (loading === attempt) loading = null;
  });
  return attempt;
}

/** The last part of a path: `/bin/sh` gives `sh`. */
function baseName(program: string): string {
  return program.slice(program.lastIndexOf('/') + 1);
}

/** One word of a command: its text when the text is fixed, or null when the shell decides it at run time. */
type Word = {
  text: string | null;
  /** True when the word is a `NAME=value` word that stays one word when the shell runs (see `isAssignmentNode`). */
  assignment: boolean;
};

/**
 * Reads the fixed text of a command word. A plain word, a number and a single-quoted text are
 * fixed. A double-quoted text is fixed when it holds no expansion. Anything else is null.
 */
function fixedText(node: Node): string | null {
  switch (node.type) {
    case 'word':
      // Escapes and globs change what the shell runs, so such a word has no fixed text.
      return HIDING_CHARS.test(node.text) ? null : node.text;
    case 'number':
      return node.text;
    case 'raw_string':
      return node.text.slice(1, -1);
    case 'string':
      return node.namedChildren.every((child) => child.type === 'string_content')
        ? node.namedChildren.map((child) => child.text).join('')
        : null;
    case 'command_name':
      return node.namedChildren.length === 1 ? fixedText(node.namedChildren[0]) : null;
    default:
      return null;
  }
}

/** Node types that are redirects, not words. A here-string such as `bash <<< "x"` sits inside the `command` node. */
const REDIRECT_TYPES = new Set(['file_redirect', 'heredoc_redirect', 'herestring_redirect']);

/** The words of a `command` node, program name first. Variable assignments such as `FOO=1` and redirects are left out. */
function commandWords(command: Node): Word[] {
  return command.namedChildren
    .filter((child) => child.type !== 'variable_assignment' && child.type !== 'comment' && !REDIRECT_TYPES.has(child.type))
    .map((child) => ({ text: fixedText(child), assignment: isAssignmentNode(child) }));
}

/** A `NAME=value` word with a fixed name (`FOO=1`). */
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Characters that let plain unquoted text turn into more words or other text (a glob or an escape). A `~` never splits. */
const SPLITTING_CHARS = /[*?[\]\\]/;

/** True when a plain unquoted word starts with a fixed `NAME=` and cannot turn into more words. */
function isPlainAssignment(node: Node): boolean {
  return node.type === 'word' && ASSIGNMENT_WORD.test(node.text) && !SPLITTING_CHARS.test(node.text);
}

/**
 * True when a word is a `NAME=value` word that stays one word when the shell runs it. That is a
 * word with fixed text (`FOO=1`, `'FOO=1'`), a plain word with a home folder (`FOO=~/x`), or an
 * unquoted `NAME=` followed only by quoted text and plain text (`FOO="$X"`, `FOO='a b'`).
 * An unquoted expansion or glob after `NAME=` (`FOO=$X`, `FOO=*`) may split, so it does not count.
 */
function isAssignmentNode(node: Node): boolean {
  const text = fixedText(node);
  if (text !== null && ASSIGNMENT_WORD.test(text)) return true;
  if (isPlainAssignment(node)) return true;
  if (node.type !== 'concatenation') return false;
  const [first, ...rest] = node.namedChildren;
  return (
    first !== undefined &&
    isPlainAssignment(first) &&
    rest.every((part) => part.type === 'string' || part.type === 'raw_string' || (part.type === 'word' && !SPLITTING_CHARS.test(part.text)))
  );
}

/** True when the word is a shell program, by name or by a path that ends in the name. */
function isShellWord(word: Word): boolean {
  return word.text !== null && SHELLS.has(baseName(word.text));
}

/** True when the word is a program that runs a text string with `-c`: a shell or `su`. */
function isStringRunner(word: Word): boolean {
  return word.text !== null && STRING_RUNNERS.has(baseName(word.text));
}

/** True when the command's program is a wrapper such as `env` or `nice`, so the words after it may name the real program. */
function isWrapped(words: Word[]): boolean {
  return words[0].text !== null && WRAPPERS.has(baseName(words[0].text));
}

/**
 * Finds the first word that the command runs as a shell: the program itself, or a word after a
 * wrapper. Returns -1 when the command starts no shell. Only fixed text counts here.
 */
function shellPosition(words: Word[]): number {
  if (words.length === 0) return -1;
  if (isShellWord(words[0])) return 0;
  return isWrapped(words) ? words.findIndex((word, index) => index > 0 && isShellWord(word)) : -1;
}

/** True when the program, or a word after a wrapper, is `eval`, `xargs` or `trap`. */
function startsCommandBuilder(words: Word[]): boolean {
  const isBuilder = (word: Word) => word.text !== null && COMMAND_BUILDERS.has(baseName(word.text));
  return isBuilder(words[0]) || (isWrapped(words) && words.slice(1).some(isBuilder));
}

/**
 * The options of each wrapper that this file knows. `withValue` options take the next word as
 * their value (`sudo -u root`), so that word is not the program. `noValue` options take none.
 * An option that is in neither set makes the program position unknown, and the command is
 * unreadable. Options that start a shell (`sudo -s`, `sudo -i`) are left out on purpose.
 */
const WRAPPER_OPTIONS = new Map<string, { withValue: Set<string>; noValue: Set<string> }>([
  [
    'sudo',
    {
      withValue: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from', '-D', '--chdir', '-R', '--chroot', '-r', '--role', '-t', '--type', '-T', '--command-timeout', '-U', '--other-user']),
      noValue: new Set(['-E', '--preserve-env', '-n', '--non-interactive', '-H', '--set-home', '-S', '--stdin', '-b', '--background', '-k', '--reset-timestamp', '-A', '--askpass', '-P', '--preserve-groups']),
    },
  ],
  ['doas', { withValue: new Set(['-u', '-C']), noValue: new Set(['-n', '-L']) }],
  ['nice', { withValue: new Set(['-n', '--adjustment']), noValue: new Set() }],
  [
    'env',
    {
      withValue: new Set(['-u', '--unset', '-C', '--chdir']),
      noValue: new Set(['-', '-i', '--ignore-environment', '-0', '--null', '-v', '--debug']),
    },
  ],
  [
    'time',
    {
      withValue: new Set(['-f', '--format', '-o', '--output']),
      noValue: new Set(['-p', '--portability', '-a', '--append', '-v', '--verbose', '-q', '--quiet']),
    },
  ],
  [
    'timeout',
    {
      withValue: new Set(['-s', '--signal', '-k', '--kill-after']),
      noValue: new Set(['--preserve-status', '--foreground', '-v', '--verbose']),
    },
  ],
  ['command', { withValue: new Set(), noValue: new Set(['-p', '-v', '-V']) }],
  ['builtin', { withValue: new Set(), noValue: new Set() }],
  ['exec', { withValue: new Set(['-a']), noValue: new Set(['-c', '-l']) }],
  ['nohup', { withValue: new Set(), noValue: new Set() }],
]);

/** Wrappers whose command line may start with `NAME=value` words before the program. */
const WRAPPERS_WITH_ASSIGNMENTS = new Set(['env', 'sudo', 'doas']);

/** The `env` option that splits one string into a command (`-S`, `-iS`, `--split-string`). */
const SPLIT_STRING_OPTION = /^(--split-string(=.*)?|-[A-Za-z]*S.*)$/;

/** How a wrapper treats an option word: it takes the next word as its value, takes none, or is not known. */
function optionKind(wrapper: string, text: string): 'value' | 'none' | 'unknown' {
  const options = WRAPPER_OPTIONS.get(wrapper);
  if (!options) return 'unknown';
  const hasEquals = text.startsWith('--') && text.includes('=');
  const name = hasEquals ? text.slice(0, text.indexOf('=')) : text;
  // `--user=root` is one word, so it needs no value skip.
  if (options.withValue.has(name)) return hasEquals ? 'none' : 'value';
  if (options.noValue.has(name)) return 'none';
  if (wrapper === 'nice' && /^-\d+$/.test(text)) return 'none'; // `nice -5 ls`
  // A group of short flags such as `sudo -nE ls`: every letter must take no value.
  if (/^-[A-Za-z]{2,}$/.test(text) && [...text.slice(1)].every((letter) => options.noValue.has(`-${letter}`))) return 'none';
  return 'unknown';
}

/**
 * Finds the program that a command really runs. A plain command runs its first word. After a
 * wrapper (`sudo`, `env`, `nice`, ...) the program is the first word that is not an option of the
 * wrapper, its option value, an assignment (`env FOO=1 ls`) or the `timeout` duration. Wrappers
 * may nest. Each word is judged by its text after quote removal, so `'-s'` and `"-S"` are options
 * like `-s` and `-S`.
 *
 * - `index` is the program word, or -1 when no program follows.
 * - `hidden` is true when the program position cannot be known: a word with no fixed text before
 *   the program that is not an assignment (`sudo $Y=1 ls`, `env FOO=$X ls`, `timeout "$T" ls`),
 *   or an option the wrapper does not list. The command is then unreadable.
 * - An assignment is a `NAME=value` word that stays one word when the shell runs it (`FOO=1`,
 *   `FOO="$X"`, `FOO=~/x`; see `isAssignmentNode`). Only `env`, `sudo` and `doas` skip
 *   assignments, before and after `--`. After `--` the first other word is the program.
 * - `runsString` is true for `env -S` (or `--split-string`), which splits one string into a command.
 */
function findProgram(words: Word[]): { index: number; hidden: boolean; runsString: boolean } {
  let runsString = false;
  let index = 0;
  while (index < words.length) {
    const text = words[index].text;
    if (text === null) return { index, hidden: false, runsString };
    const wrapper = baseName(text);
    if (!WRAPPERS.has(wrapper)) return { index, hidden: false, runsString };
    const skipsAssignments = WRAPPERS_WITH_ASSIGNMENTS.has(wrapper);
    const isAssignment = (word: Word) => skipsAssignments && word.assignment;
    let next = index + 1;
    for (; next < words.length; next += 1) {
      if (isAssignment(words[next])) continue; // `env FOO=1 ls`, `env FOO="$X" ls`
      const optionText = words[next].text;
      // A word the shell decides at run time may split into options or a program, so the program position is unknown.
      if (optionText === null) return { index: next, hidden: true, runsString };
      if (optionText === '--') {
        // The options end here. `env -- FOO=1 ls` still reads assignments, and the first other word is the program.
        next += 1;
        while (next < words.length && isAssignment(words[next])) next += 1;
        break;
      }
      if (!optionText.startsWith('-')) break;
      if (wrapper === 'env' && SPLIT_STRING_OPTION.test(optionText)) {
        runsString = true;
        continue;
      }
      const kind = optionKind(wrapper, optionText);
      if (kind === 'unknown') return { index: next, hidden: true, runsString };
      if (kind === 'value') next += 1;
    }
    if (wrapper === 'timeout') next += 1; // the duration, as in `timeout 5 ls`
    index = next;
  }
  return { index: -1, hidden: false, runsString };
}

/**
 * True when the string runner at `from` takes a text string to run. That is a `-c` flag group
 * (or `--command`) anywhere after it, or a word the shell decides at run time before the first
 * file operand (`bash $F 'id'` and `bash -'c' 'id'` may both mean `bash -c 'id'`).
 */
function hasRunStringFlag(words: Word[], from: number): boolean {
  let sawOperand = false;
  for (const word of words.slice(from + 1)) {
    if (word.text === null) {
      if (!sawOperand) return true;
    } else if (RUN_STRING_FLAG.test(word.text)) {
      return true;
    } else if (!word.text.startsWith('-')) {
      sawOperand = true;
    }
  }
  return false;
}

/**
 * True when the shell at `position` reads its commands from input instead of from a script file:
 * it has no file operand, or it has the `-s` flag.
 */
function readsStandardInput(words: Word[], position: number): boolean {
  const after = words.slice(position + 1);
  return after.every((word) => word.text !== null && word.text.startsWith('-')) || after.some((word) => word.text === '-s');
}

/** The reason a single `command` node is unreadable, or null. */
function checkCommand(command: Node): string | null {
  const nameNode = command.namedChildren.find((child) => child.type === 'command_name');
  if (!nameNode) return null;
  const words = commandWords(command);
  if (words.length === 0) return null;
  if (words[0].text === null) return REASONS.dynamicName;
  if (startsCommandBuilder(words)) return REASONS.builder;
  // After a wrapper, a program name that has no fixed text (`sudo $X id`, `sudo \eval x`) hides the real action.
  const program = findProgram(words);
  if (program.hidden || (program.index >= 0 && words[program.index].text === null)) return REASONS.dynamicName;
  if (program.runsString) return REASONS.shellString;

  // A shell (or `su`) with `-c` can sit anywhere in the words (after `env`, `sudo`, `nice -n 5`, `docker exec c`).
  const runner = words.findIndex(isStringRunner);
  if (runner >= 0 && hasRunStringFlag(words, runner)) return REASONS.shellString;
  const position = shellPosition(words);
  if (position >= 0 && readsStandardInput(words, position)) return REASONS.shellInput;
  // A here-doc or here-string that feeds a shell hands it text to run.
  const feeds = command.namedChildren.some((child) => child.type === 'heredoc_redirect' || child.type === 'herestring_redirect');
  if (position >= 0 && feeds) return REASONS.shellInput;
  return null;
}

/** True when the `command` node starts a shell (see `shellPosition`). */
function startsShell(command: Node): boolean {
  if (command.type !== 'command') return false;
  const words = commandWords(command);
  if (words.length === 0) return false;
  // After a wrapper, a word decided at run time may be the shell (`curl x | env "$SH"`).
  const program = findProgram(words);
  return shellPosition(words) >= 0 || program.hidden || (program.index >= 0 && words[program.index].text === null);
}

/** The `command` node of a pipeline stage. A stage with redirects wraps its command in a `redirected_statement`. */
function stageCommand(stage: Node): Node {
  return stage.type === 'redirected_statement' ? (stage.childForFieldName('body') ?? stage) : stage;
}

/** True when the here-doc end word is quoted (`'EOF'`, `"EOF"` or `\EOF`), so the shell expands nothing in the body. */
function isQuotedHereDoc(start: Node | undefined): boolean {
  return start !== undefined && /['"\\]/.test(start.text);
}

/**
 * The one allowed substitution: `$(cat <<'EOF' ... EOF)` with nothing else inside. The substitution
 * holds one redirected `cat` that has no arguments and one here-doc with a quoted end word.
 */
function isQuotedCatHereDoc(substitution: Node): boolean {
  if (substitution.namedChildren.length !== 1) return false;
  const statement = substitution.namedChildren[0];
  if (statement.type !== 'redirected_statement' || statement.namedChildren.length !== 2) return false;
  const body = statement.namedChildren[0];
  const redirect = statement.namedChildren[1];
  if (body.type !== 'command' || redirect.type !== 'heredoc_redirect') return false;
  const words = commandWords(body);
  if (words.length !== 1 || words[0].text !== 'cat') return false;
  const parts = redirect.namedChildren;
  const start = parts.find((part) => part.type === 'heredoc_start');
  const hereBody = parts.find((part) => part.type === 'heredoc_body');
  const onlyHereDocParts = parts.every((part) => ['heredoc_start', 'heredoc_body', 'heredoc_end'].includes(part.type));
  return onlyHereDocParts && isQuotedHereDoc(start) && (hereBody?.namedChildren.length ?? 0) === 0;
}

/**
 * The reason one syntax node is unreadable, or null. This looks at the node alone; the walk in
 * `findUnreadableShell` visits every node. `skip` is set when the node's children need no visit.
 */
function checkNode(node: Node): { reason: string | null; skipChildren: boolean } {
  switch (node.type) {
    case 'command_substitution':
      // The tree gives the same node for `$(...)` and for backticks.
      return isQuotedCatHereDoc(node) ? { reason: null, skipChildren: true } : { reason: REASONS.substitution, skipChildren: true };
    case 'process_substitution':
      return { reason: REASONS.processSubstitution, skipChildren: true };
    case 'command':
      return { reason: checkCommand(node), skipChildren: false };
    case 'pipeline': {
      const last = node.namedChildren[node.namedChildren.length - 1];
      return { reason: last && startsShell(stageCommand(last)) ? REASONS.shellInput : null, skipChildren: false };
    }
    case 'redirected_statement': {
      const body = node.childForFieldName('body');
      const feedsShell = body !== null && startsShell(body) && node.namedChildren.some((child) => child.type === 'heredoc_redirect' || child.type === 'herestring_redirect');
      return { reason: feedsShell ? REASONS.shellInput : null, skipChildren: false };
    }
    case 'heredoc_redirect': {
      // The grammar gives no node for a backtick in an unquoted here-doc body, but the shell runs it.
      const start = node.namedChildren.find((child) => child.type === 'heredoc_start');
      const body = node.namedChildren.find((child) => child.type === 'heredoc_body');
      const runs = !isQuotedHereDoc(start) && body !== undefined && (body.text.includes('`') || body.text.includes('$('));
      return { reason: runs ? REASONS.hereDocSubstitution : null, skipChildren: false };
    }
    default:
      return { reason: null, skipChildren: false };
  }
}

/**
 * Returns a reason when the command has a form the checker cannot read safely, or null when it
 * is readable. The reason is one plain sentence that tells the agent to split the command.
 * Throws `shell parser not loaded` when `initShellParser` has not finished. It never returns
 * null without a parser.
 */
export function findUnreadableShell(command: string): string | null {
  if (!parser) throw new Error('shell parser not loaded');
  const tree = parser.parse(command);
  // No tree means the parse stopped early. In doubt, the command is unreadable.
  if (!tree) return REASONS.parseError;
  try {
    if (tree.rootNode.hasError) return REASONS.parseError;
    // An explicit stack, not recursion, so a deep command cannot overflow the call stack.
    const stack: Node[] = [tree.rootNode];
    let visited = 0;
    while (stack.length > 0) {
      const node = stack.pop() as Node;
      visited += 1;
      if (visited > MAX_NODES) return REASONS.tooLarge;
      const { reason, skipChildren } = checkNode(node);
      if (reason) return reason;
      if (skipChildren) continue;
      // A loop, not `push(...children)`: a command with 200,000 words would overflow the call arguments.
      for (const child of node.namedChildren) stack.push(child);
      if (visited + stack.length > MAX_NODES) return REASONS.tooLarge;
    }
    return null;
  } finally {
    tree.delete();
  }
}
