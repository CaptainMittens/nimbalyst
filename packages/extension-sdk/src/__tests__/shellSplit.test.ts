// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { hasShellChainingOperators, splitOnShellOperators, stripHeredocs } from '../shellSplit';

describe('shellSplit', () => {
  it('splits a chained command into its parts', () => {
    expect(splitOnShellOperators('ls && git push --force')).toEqual(['ls', 'git push --force']);
  });
  it('sees && as shell chaining and a pipe as not chaining', () => {
    expect(hasShellChainingOperators('a && b')).toBe(true);
    expect(hasShellChainingOperators('a | b')).toBe(false);
  });
  it('removes the body lines of a heredoc', () => {
    const out = stripHeredocs('cat <<EOF\nline one\nline two\nEOF');
    expect(out).not.toContain('line one');
    expect(out).not.toContain('line two');
  });
});
