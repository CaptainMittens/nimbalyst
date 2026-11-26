/**
 * Shell command splitting helpers.
 * Split a Bash command on chaining operators (&&, ||, ;) and strip heredoc bodies
 * so rule checks and permission checks see only real shell words.
 */

import { parse as parseShellCommand, quote as quoteShellArgs } from 'shell-quote';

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
