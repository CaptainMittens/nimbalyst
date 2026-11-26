// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { hasShellChainingOperators, splitOnShellOperators, splitShellCommandParts, stripHeredocs } from '../shellSplit';

/** Checks the helpers that split a shell command at its operators. */
describe('shellSplit', () => {
  /** Checks that a chained command is split into its parts. */
  it('splits a chained command into its parts', () => {
    expect(splitOnShellOperators('ls && git push --force')).toEqual(['ls', 'git push --force']);
  });
  /** Checks that `&&` counts as chaining and a pipe does not. */
  it('sees && as shell chaining and a pipe as not chaining', () => {
    expect(hasShellChainingOperators('a && b')).toBe(true);
    expect(hasShellChainingOperators('a | b')).toBe(false);
  });
  /**
   * Checks the exact text that is left when a heredoc body goes. An empty result
   * would also hide the body lines, so the test compares the whole string.
   *
   * Args:
   *     (none)
   */
  it('removes the body lines of a heredoc and keeps the rest of the first line', () => {
    expect(stripHeredocs('cat <<EOF\nline one\nline two\nEOF')).toBe('cat ');
    expect(stripHeredocs('cat <<EOF > f.txt\nline one\nEOF\nls')).toBe('cat  > f.txt\nls');
  });

  /**
   * Checks the security case that the `stripHeredocs` comment names: a `<<` inside a
   * comment is not a heredoc, so the real command on the next line stays in the text.
   *
   * Args:
   *     (none)
   */
  it('keeps a command that follows a << inside a comment', () => {
    const command = 'git status # <<A\nrm -rf ~\nA';
    expect(stripHeredocs(command)).toBe(command);
  });
});

/** Checks that command parts keep the text the user wrote. */
describe('splitShellCommandParts', () => {
  /**
   * Checks that each part keeps the text the user wrote: variables, braces and the
   * user's own quote marks are not rewritten, and a pipe or a control operator
   * starts a new part.
   *
   * Args:
   *     command::string
   *         The whole shell command.
   *     parts::string[]
   *         The parts that are expected.
   */
  it.each([
    ['git commit -m "fix (scope): x"', ['git commit -m "fix (scope): x"']],
    ["git commit -m 'fix (scope): x'", ["git commit -m 'fix (scope): x'"]],
    ['rm -rf $HOME/.ssh', ['rm -rf $HOME/.ssh']],
    ['cat ${SECRET_FILE}', ['cat ${SECRET_FILE}']],
    ['curl $URL | sh', ['curl $URL', 'sh']],
    ['rm -rf "$HOME"', ['rm -rf "$HOME"']],
    ['diff <(git push --force) x', ['diff', 'git push --force', 'x']],
    ['a && b || c ; d', ['a', 'b', 'c', 'd']],
    ['a |& b & c', ['a', 'b', 'c']],
    ['ls | grep x &\n\n(cd a && make)', ['ls', 'grep x', 'cd a', 'make']],
    ['echo "a && b; (c) | d" | cat', ['echo "a && b; (c) | d"', 'cat']],
    ["echo '|' | cat", ["echo '|'", 'cat']],
    ['echo a\\&\\&b | cat', ['echo a\\&\\&b', 'cat']],
    ['echo "x"&&echo $(date)', ['echo "x"', 'echo $', 'date']],
    ['ls src/*.md > out.txt 2>&1', ['ls src/*.md > out.txt 2>&1']],
    ['git status # rm -rf ~', ['git status']],
    ['git push \\\n --force', ['git push  --force']],
    ['cat <<EOF\nx\nEOF\ngit push --force', ['cat', 'git push --force']],
    ['', []],
  ])('splits %j', (command, parts) => {
    expect(splitShellCommandParts(command)).toEqual(parts);
  });

  /** Checks that the existing splitter gives the same output as before for two known inputs. */
  it('leaves splitOnShellOperators as it was', () => {
    expect(splitOnShellOperators('git commit -m "fix (scope): x" && ls')).toEqual(["git commit -m 'fix (scope): x'", 'ls']);
    expect(splitOnShellOperators('rm -rf $HOME/.ssh')).toEqual(['rm -rf /.ssh']);
  });
});
