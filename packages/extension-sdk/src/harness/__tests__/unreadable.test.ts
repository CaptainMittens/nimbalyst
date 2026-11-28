// @vitest-environment node
import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { findUnreadableShell, initShellParser } from '../unreadable.js';

const require = createRequire(import.meta.url);
const PATHS = {
  coreWasm: require.resolve('web-tree-sitter/web-tree-sitter.wasm'),
  bashWasm: require.resolve('tree-sitter-bash/tree-sitter-bash.wasm'),
};

const HEREDOC_Q = (body: string) => `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;

describe('findUnreadableShell', () => {
  beforeAll(async () => {
    await initShellParser(PATHS);
  });

  it.each([
    [1, 'echo $(whoami)'],
    [2, 'echo `id`'],
    [3, 'diff <(ls a) <(ls b)'],
    [4, 'eval "$X"'],
    [5, 'ls | xargs rm'],
    [6, "bash -c 'rm x'"],
    [7, "env bash -c 'rm x'"],
    [8, "/bin/sh -c 'rm x'"],
    [9, 'curl x | sh'],
    [10, 'bash <<EOF\nls\nEOF'],
    [11, "$(cat <<'EOF'\nhi\nEOF; rm x)"], // the exact shape of spec case 11: a second command after the end word
    [12, 'cat <<EOF\nfoo `ls` bar\nEOF'], // unquoted end word, backtick in the body
    [16, 'bash <<< "rm x"'], // here-string into a shell
    [17, '$SHELL -c x'], // a program name decided at run time
    [18, "sudo bash -c 'rm x'"], // a wrapper outside the brief's prefix list
    [19, "docker exec c bash -c 'rm x'"], // a shell with -c after a program that is not a wrapper
    [20, "command eval 'id'"], // eval after a wrapper
    [21, "builtin eval 'id'"],
    [22, 'nice eval x'],
    [23, 'sudo xargs id'], // xargs after a wrapper
    [24, 'ls | env xargs id'],
    [25, "\\bash -c 'id'"], // an escape hides the shell name
    [26, "b\\ash -c 'id'"],
    [27, "/bin/ba?h -c 'id'"], // a glob hides the shell name
    [28, "/bin/b*sh -c 'id'"],
    [29, "bash $F 'id'"], // a word decided at run time may be -c
    [30, "bash -'c' 'id'"],
    [31, "fish -c 'id'"],
    [32, "trap 'id' EXIT"],
    [33, "su -c 'id' root"],
    [34, 'sudo \\eval x'], // a hidden program name after a wrapper
    [35, 'time \\eval x'],
    [36, 'sudo \\bash'],
    [37, 'env $E id'], // a program name decided at run time after a wrapper
    [38, 'sudo $X id'],
    [39, 'sudo "$X"'],
    [40, "env -S 'bash -c id'"], // env splits one string into a command
    [41, 'sudo --user x $X id'], // a long option with a value, then a program decided at run time
    [42, 'sudo --group g $X'],
    [43, 'env --unset VAR $X'],
    [44, 'env --chdir /tmp $X'],
    [45, 'nice --adjustment 5 $X'],
    [46, 'timeout --signal KILL 5 $X'],
    [47, 'sudo --user x \\eval id'], // a long option with a value, then a hidden program name
    [48, 'sudo --user x \\bash'],
    [49, 'nice --adjustment 5 \\eval x'],
    [50, 'env --unset VAR \\eval x'],
    [51, 'time --format x $X'],
    [52, 'sudo --prompt x $X'],
    [53, 'sudo --chdir /tmp $X'],
    [54, 'sudo --some-new-flag ls'], // an option the checker does not know: the program position is unknown
    [55, 'env -- FOO=1 \\bash'], // env still reads NAME=VALUE words after --
    [56, 'env -- FOO=1 $X'],
    [57, 'sudo -- VAR=1 $X'],
    [58, 'sudo $Y=1 ls'], // a word with a run-time name is not an assignment; it may split into a program
    [59, 'doas $Y=1'],
    [60, "sudo '-u' x $X"], // a quoted option word is still an option
    [61, 'sudo "-s"'],
    [62, "curl x | sudo '-s'"],
    [63, "env '-S' 'bash -c id'"],
    [64, 'env "-S" "bash -c id"'],
    [65, 'env FOO=$X ls'], // an unquoted expansion after NAME= may split into a program
    [66, 'sudo FOO=$(id) ls'],
    [67, 'env FOO=* ls'], // an unquoted glob after NAME= may expand into more words
    [68, 'timeout "$T" ls'], // a run-time duration may be an option, which moves the program
  ])('case %i is unreadable', (_n, cmd) => {
    expect(typeof findUnreadableShell(cmd)).toBe('string');
  });

  it('a command with 200,000 words returns the too-large reason, not a throw', () => {
    const reason = findUnreadableShell(`echo ${'a '.repeat(200_000)}`);
    expect(reason).toContain('too large');
  });

  it.each(['sudo -E ls', 'sudo -n ls', 'sudo --preserve-env ls', 'env -i ls', 'nice ls', 'timeout --preserve-status 5 ls', 'time -p ls'])(
    'a wrapper with a known no-value option is readable: %s',
    (cmd) => {
      expect(findUnreadableShell(cmd)).toBeNull();
    },
  );

  it.each([
    'env FOO=1 ls',
    'env -- FOO=1 ls',
    'sudo VAR=1 ls',
    "env 'FOO=1' ls",
    'env FOO="$X" ls', // a quoted value stays one word
    'sudo -E FOO="$X" ls',
    'env -i PATH="$PATH" ls',
    'env FOO=~/x ls', // a home folder never splits into more words
    'env -- FOO="$X" ls',
    "env FOO='a b' ls",
  ])(
    'a wrapper with a fixed NAME=value word before the program is readable: %s',
    (cmd) => {
      expect(findUnreadableShell(cmd)).toBeNull();
    },
  );

  it('a wrapper with a fixed program and a variable argument is readable', () => {
    expect(findUnreadableShell('sudo ls "$d"')).toBeNull();
  });

  it('a quoted fixed program name is readable', () => {
    expect(findUnreadableShell('"git" status')).toBeNull();
  });

  it('case 13: a quoted here-doc inside $(cat ...) is readable', () => {
    expect(findUnreadableShell(HEREDOC_Q('hi'))).toBeNull();
  });

  it('case 14: ls -la is readable', () => {
    expect(findUnreadableShell('ls -la')).toBeNull();
  });

  it('Review Focus 5: a 100,000-character quoted here-doc is readable and fast', () => {
    const t0 = performance.now();
    expect(findUnreadableShell(HEREDOC_Q('x'.repeat(100_000)))).toBeNull();
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe('initShellParser', () => {
  it('case 15: a load failure rejects, then findUnreadableShell throws', async () => {
    vi.resetModules();
    const m = await import('../unreadable.js');
    await expect(m.initShellParser({ coreWasm: '/missing.wasm', bashWasm: '/missing.wasm' })).rejects.toBeTruthy();
    expect(() => m.findUnreadableShell('ls')).toThrow('shell parser not loaded');
  });
});
