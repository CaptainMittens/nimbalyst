/**
 * The wrapper programs of the shell (`env`, `sudo`, `nice`, `timeout` and others) and the options
 * each one takes. Two files read these tables: `unreadable.ts` (it finds the program that a
 * wrapper really runs, to spot a hidden shell) and `evaluate.ts` (it strips the wrappers from a
 * command, so a rule that starts with the program name also sees the program behind a wrapper).
 * One copy keeps the two files in step.
 *
 * This file has no import, so a browser bundle can load it.
 */

/** Programs that run another program, so a shell after them is still a shell that runs. */
export const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nice', 'nohup', 'time', 'sudo', 'doas', 'timeout']);

/**
 * The options of each wrapper that this file knows. `withValue` options take the next word as
 * their value (`sudo -u root`), so that word is not the program. `noValue` options take none.
 * An option that is in neither set makes the program position unknown, and the command is
 * unreadable. Options that start a shell (`sudo -s`, `sudo -i`) are left out on purpose.
 */
export const WRAPPER_OPTIONS = new Map<string, { withValue: Set<string>; noValue: Set<string> }>([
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
export const WRAPPERS_WITH_ASSIGNMENTS = new Set(['env', 'sudo', 'doas']);

/** The `env` option that splits one string into a command (`-S`, `-iS`, `--split-string`). */
export const SPLIT_STRING_OPTION = /^(--split-string(=.*)?|-[A-Za-z]*S.*)$/;

/**
 * Tells how a wrapper treats an option word: it takes the next word as its value, takes none,
 * or is not known.
 *
 * Args:
 *     wrapper::string
 *         The wrapper name, such as `sudo`.
 *     text::string
 *         The option word, such as `-u` or `--user=root`.
 *
 * Returns:
 *     'value' | 'none' | 'unknown'
 *         `value` when the next word is the option value, `none` when the option stands
 *         alone, `unknown` when this file does not list the option.
 */
export function optionKind(wrapper: string, text: string): 'value' | 'none' | 'unknown' {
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
