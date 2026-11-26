/**
 * Shell command splitting helpers.
 * Split a Bash command on chaining operators (&&, ||, ;) and strip heredoc bodies
 * so rule checks and permission checks see only real shell words.
 */

import { parse as parseShellCommand, quote as quoteShellArgs, type ParseEntry } from 'shell-quote';

/**
 * Check if a command contains shell chaining operators (&&, ||, ;)
 * Uses shell-quote library for proper parsing that handles quotes; heredoc
 * bodies are stripped first because they are data, not shell
 *
 * @param command - The Bash command to check
 * @returns True if command contains chaining operators
 */
export function hasShellChainingOperators(command: string): boolean {
  try {
    const parsed = parseShellCommand(stripHeredocs(command));
    // shell-quote returns operators as { op: '&&' } objects
    return parsed.some(token =>
      typeof token === 'object' &&
      token !== null &&
      'op' in token &&
      ['&&', '||', ';'].includes(token.op)
    );
  } catch {
    // If parsing fails, fall back to simple regex (less accurate but safe)
    return /\s*&&\s*|\s*\|\|\s*|\s*;\s*/.test(command);
  }
}

/**
 * Split a command on shell chaining operators (&&, ||, ;)
 * Uses shell-quote library for proper parsing that handles quotes; heredoc
 * bodies are stripped first so their lines never become sub-commands.
 *
 * Each sub-command is re-serialized with its words re-quoted, so a quoted
 * argument that contains an operator (`sed 's|a||;s|b||'`) stays one
 * argument and the sub-command is not itself mistaken for a compound command.
 *
 * @param command - The Bash command to split
 * @returns Array of individual commands
 */
export function splitOnShellOperators(command: string): string[] {
  try {
    const parsed = parseShellCommand(stripHeredocs(command));
    const commands: string[] = [];
    let currentTokens: string[] = [];

    for (const token of parsed) {
      if (typeof token === 'object' && token !== null && 'op' in token) {
        // This is an operator
        if (['&&', '||', ';'].includes(token.op)) {
          // Chaining operator - flush current command
          if (currentTokens.length > 0) {
            commands.push(currentTokens.join(' '));
            currentTokens = [];
          }
        } else if (token.op === 'glob' && 'pattern' in token) {
          // Unquoted glob such as src/*.md: keep the pattern, not the token type
          currentTokens.push(token.pattern as string);
        } else {
          // Other operators (|, >, <, etc.) - keep as part of current command
          currentTokens.push(token.op);
        }
      } else if (typeof token === 'string') {
        // Quote only words that would otherwise split or read as operators;
        // quote() also escapes @ = : ~ , which would change the part's pattern
        currentTokens.push(!/[\s;&|<>()'"`\\$#*?]/.test(token)
          ? token
          : token.includes("'") ? quoteShellArgs([token]) : `'${token}'`);
      }
      // Skip other token types (comments, etc.)
    }

    // Don't forget the last command
    if (currentTokens.length > 0) {
      commands.push(currentTokens.join(' '));
    }

    return commands.length > 0 ? commands : [command];
  } catch {
    // If parsing fails, return original command as single element
    return [command];
  }
}

/** The control operators that end one command and start the next. */
const CUT_OPERATORS = new Set(['&&', '||', ';', '|', '|&', '&', '(', ')', '<(']);

/**
 * The `env` function for `shell-quote` `parse`. It keeps a variable as written
 * (`$HOME` stays `$HOME`) instead of the empty text that `parse` gives by default.
 * `${NAME}` and `$NAME` both reach this function as `NAME`.
 *
 * Args:
 *     name::string
 *         The variable name, without the dollar sign.
 *
 * Returns:
 *     string
 *         The variable text, `$` and the name.
 */
const keepVariable = (name: string): string => '$' + name;

/**
 * Gives the text of a `shell-quote` token when that token ends a command part: a
 * control operator, or a comment (which runs to the end of the line).
 *
 * Args:
 *     token::ParseEntry
 *         One token from `parse`.
 *
 * Returns:
 *     string | undefined
 *         The operator text (`&&`, `|`, `<(` ...) or `#` and the comment text. Undefined
 *         for any other token, such as a word, a glob or a redirect like `>`.
 */
function cutTextOf(token: ParseEntry): string | undefined {
  if (typeof token !== 'object' || token === null) return undefined;
  if ('comment' in token) return '#' + token.comment;
  return 'op' in token && CUT_OPERATORS.has(token.op) ? token.op : undefined;
}

/**
 * Finds where in a line the token at a given place begins. `shell-quote` gives no
 * offsets, so each place where the text occurs is tried, and the first one counts
 * whose text before it parses to exactly the tokens before the wanted token. An
 * operator inside quotes fails this test, because the quote is still open there and
 * the last word is cut short.
 *
 * Args:
 *     line::string
 *         The line that was parsed.
 *     text::string
 *         The text of the token to find, such as `&&` or `#` and a comment.
 *     from::number
 *         The index where the search starts.
 *     before::ParseEntry[]
 *         The tokens that come before the wanted token.
 *
 * Returns:
 *     number
 *         The index, or -1 when no place fits.
 */
function findTokenStart(line: string, text: string, from: number, before: ParseEntry[]): number {
  const wanted = JSON.stringify(before);
  for (let at = line.indexOf(text, from); at >= 0; at = line.indexOf(text, at + 1)) {
    if (JSON.stringify(parseShellCommand(line.slice(0, at), keepVariable)) === wanted) return at;
  }
  return -1;
}

/**
 * Splits one line (no line break inside) into its single commands. See
 * `splitShellCommandParts`.
 *
 * Args:
 *     line::string
 *         One line of shell text.
 *
 * Returns:
 *     string[]
 *         The trimmed parts, in order. Empty parts are dropped.
 */
function splitLineIntoParts(line: string): string[] {
  const parts: string[] = [];
  const add = (text: string) => {
    if (text.trim() !== '') parts.push(text.trim());
  };
  try {
    const tokens = parseShellCommand(line, keepVariable);
    let start = 0;
    for (let index = 0; index < tokens.length; index++) {
      const text = cutTextOf(tokens[index]);
      if (text === undefined) continue;
      const at = findTokenStart(line, text, start, tokens.slice(0, index));
      // No place fits: keep the rest of the line whole, so a rule still sees it
      if (at < 0) break;
      add(line.slice(start, at));
      start = at + text.length;
    }
    add(line.slice(start));
  } catch {
    // Parsing failed: the whole line is one part, so a rule still sees every word
    parts.length = 0;
    add(line);
  }
  return parts;
}

/**
 * Cuts a shell command into the single commands it holds, and keeps the text of each
 * part exactly as the user wrote it. A rule pattern can then see `$HOME`, `${NAME}`
 * and the user's own quote marks. `splitOnShellOperators` cannot do this: it writes the
 * words back with its own quotes, and `parse` without an `env` function drops each
 * variable.
 *
 * The heredoc bodies go first, because they are data. A backslash at the end of a
 * line is joined with the next line, as the shell does. Each line is then read with
 * `shell-quote` `parse` (with `keepVariable`). A new part starts at each control operator
 * (`&&`, `||`, `;`, `|`, `|&`, `&`, `(`, `)` and `<(`), and a comment ends the part
 * before it. An operator inside quotes does not cut.
 *
 * `parse` returns words with their quote marks removed, and it gives no offsets. So the
 * part text is not rebuilt from the tokens. Each part is cut from the original line, at
 * the place of each control operator token (found with `findTokenStart`).
 *
 * Args:
 *     command::string
 *         The whole shell command.
 *
 * Returns:
 *     string[]
 *         The single commands, in order, each trimmed. Empty when the command holds none.
 */
export function splitShellCommandParts(command: string): string[] {
  return stripHeredocs(command)
    .replace(/\\\n/g, '')
    .split('\n')
    .flatMap(splitLineIntoParts);
}

/**
 * Strip heredoc body content from a command before parsing.
 * shell-quote doesn't understand heredocs, so content like:
 *   cat << 'EOF' > file.txt
 *   A --> B[Sporting]
 *   EOF
 * would have the body parsed as shell tokens, causing false positives
 * (e.g., --> interpreted as redirect operator, B[Sporting] as a file path).
 *
 * This preserves the first line (command + redirect) and only strips the
 * heredoc body (from the line after << DELIMITER to the closing DELIMITER).
 *
 * A << inside quotes or a comment is not a heredoc, and the lines after it
 * are real commands, so it is left alone. Permission checks rely on this:
 * `git status # <<A` followed by `rm -rf ~` must not hide the rm. After a
 * command substitution ($( or a backtick) quoting is too hard to follow
 * here, so nothing more is stripped; callers then see the extra lines.
 */
export function stripHeredocs(command: string): string {
  // Match: <<[-]? ['"]?WORD['"]? [rest of first line]\n[heredoc body]\nWORD
  // Capture group 1: the delimiter word
  // Capture group 2: the rest of the first line (e.g., "> file.txt")
  // Replace with just the rest of the first line, dropping the heredoc body
  const heredoc = /<<-?\s*['"]?(\w+)['"]?(.*)\n[\s\S]*?\n\s*\1\s*$/gm;
  let quote: '' | "'" | '"' = '';
  let inComment = false;
  let escaped = false;
  let sawSubstitution = false;

  // Track shell quoting state over command[from, to)
  const lex = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const ch = command[i];
      if (inComment) {
        if (ch === '\n') inComment = false;
      } else if (escaped) {
        escaped = false;
      } else if (quote === "'") {
        if (ch === "'") quote = '';
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '`' || (ch === '$' && command[i + 1] === '(')) {
        sawSubstitution = true;
      } else if (quote === '"') {
        if (ch === '"') quote = '';
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === '#' && (i === 0 || /[\s;&|()<>]/.test(command[i - 1]))) {
        inComment = true;
      }
    }
  };

  let result = '';
  let copiedTo = 0;
  let lexedTo = 0;
  let match: RegExpExecArray | null;
  while ((match = heredoc.exec(command)) !== null) {
    lex(lexedTo, match.index);
    lexedTo = match.index;
    const isOperator = !quote && !inComment && !escaped && !sawSubstitution &&
      command[match.index - 1] !== '<' && command[match.index + 2] !== '<';
    if (!isOperator) {
      // Not a heredoc; look for another << further on
      heredoc.lastIndex = match.index + 1;
      continue;
    }
    result += command.slice(copiedTo, match.index) + match[2];
    // Quoting state carries over from the first line; the body is data
    const firstLineEnd = command.indexOf('\n', match.index);
    lex(match.index, firstLineEnd);
    inComment = false;
    escaped = false;
    copiedTo = lexedTo = match.index + match[0].length;
  }
  return result + command.slice(copiedTo);
}
