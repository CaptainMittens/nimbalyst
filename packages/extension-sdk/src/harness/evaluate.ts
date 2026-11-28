/**
 * The rule checker: decides what a harness would do with one tool call.
 *
 * `evaluateToolCall` reads the `before-tool` rules of a harness in file order, finds
 * the rules whose conditions all hold, and picks one decision by a fixed priority.
 * It has no side effects and no screen code, so a test and the dry run call it with
 * plain values. The engine of a later sub-project imports it too.
 */
import { minimatch } from 'minimatch';
import { basename, isAbsolute, normalize, relative } from 'pathe';
import { RE2JS } from 're2js';
import { parse as parseShellWords } from 'shell-quote';
import { splitShellCommandParts } from '../shellSplit.js';
import type { Harness, Rule } from './schema.js';
import { WRAPPERS, WRAPPERS_WITH_ASSIGNMENTS, optionKind } from './shellWrappers.js';

/** One tool call to check: the tool name, the input the agent gave it and the folder it runs in. */
export interface ToolCall {
  /** The tool name, such as `Bash`, `Edit` or `mcp__github__create_issue`. */
  tool: string;
  /**
   * The input of the call, such as `{ command: 'ls' }` or `{ file_path: 'src/a.ts' }`. The
   * type is `unknown` because a hook payload may hold anything; the checker reads it safely.
   */
  input: unknown;
  /** The folder the tool call runs in. */
  cwd: string;
}

/** What the checker knows about the session. A missing value means "not known". */
export interface EvaluationContext {
  /** The folder of the workspace. An absolute path inside it is made relative before a path glob runs. */
  workspaceRoot?: string;
  /** The current phase of the session, such as `build`. */
  phase?: string;
  /** The role of the session, such as `builder`. */
  role?: string;
}

/** The answer of the checker for one tool call. */
export interface Evaluation {
  /** What the harness would do. `none` means no rule matched. */
  decision: 'deny' | 'ask' | 'allow' | 'warn' | 'log' | 'none';
  /** The id of the rule that gave the decision. Missing when the decision is `none`. */
  ruleId?: string;
  /** The reason of that rule. Missing when the decision is `none`. */
  reason?: string;
  /** Rules the checker could not judge, each with the reason. */
  skipped: { ruleId: string; why: 'phase not known' | 'role not known' | 'rule has no condition' }[];
}

/** A `before-tool` rule of a harness. */
type BeforeToolRule = Extract<Rule, { when: 'before-tool' }>;

/** The condition of a `before-tool` rule. */
type Condition = BeforeToolRule['if'];

/**
 * What one condition key says about one call. `null` means the key is not in the
 * condition, so it places no limit.
 */
type Verdict = 'match' | 'miss' | 'phase not known' | 'role not known' | null;

/** The inputs that every key matcher reads. */
interface Inputs {
  /** The condition of the rule. */
  cond: Condition;
  /** The tool call. */
  call: ToolCall;
  /** The session context. */
  ctx: EvaluationContext;
  /** The phase list of the harness, in order. */
  phases: string[];
  /**
   * Gives the texts of the call's shell command that a command pattern tries: each single
   * command as typed, then its cleaned form (see `cleanCommandPart`). It runs once per call.
   */
  commandParts: (command: string) => string[];
  /** Gives the compiled regular expression for a pattern text. It compiles once per harness. */
  regexOf: (pattern: string) => RE2JS;
}

/**
 * The `minimatch` options for every glob of a rule. A leading `!` and a leading `#` are
 * ordinary characters, not a negation and not a comment.
 */
const GLOB_OPTIONS = { nonegate: true, nocomment: true } as const;

/**
 * Turns a text value or a list of text values into a list.
 *
 * Args:
 *     value::string | string[] | undefined
 *         The value from a condition key.
 *
 * Returns:
 *     string[]
 *         The list. Empty when the value is missing.
 */
function toList(value: string | string[] | undefined): string[] {
  return value === undefined ? [] : [value].flat();
}

/**
 * Checks the `tool` key: the tool name has to match one entry as a glob. A leading `!`
 * or `#` in the glob is a literal character: `!Bash` does not mean "any tool but Bash".
 *
 * Args:
 *     inputs::Inputs
 *         The condition, the call, the context and the phase list.
 *
 * Returns:
 *     Verdict
 *         `null` when the key is missing, else `match` or `miss`.
 */
function matchTool({ cond, call }: Inputs): Verdict {
  if (cond.tool === undefined) return null;
  return toList(cond.tool).some((glob) => minimatch(call.tool, glob, GLOB_OPTIONS)) ? 'match' : 'miss';
}

/**
 * Cuts a shell command into the single commands it holds, with the text of each part
 * as the user wrote it (`$HOME`, `${NAME}` and the user's own quotes stay). It is
 * `splitShellCommandParts` of the SDK: heredoc bodies go first, a backslash at the end
 * of a line joins the next line, and a part starts at each `&&`, `||`, `;`, new line,
 * `|`, `|&`, `&`, `(`, `)` and `<(`. Empty pieces are dropped.
 *
 * Args:
 *     command::string
 *         The whole shell command.
 *
 * Returns:
 *     string[]
 *         The single commands, in order. Empty when the command holds none.
 */
export function splitCommandParts(command: string): string[] {
  return splitShellCommandParts(command);
}

/** A `NAME=value` word at the start of a command. */
const LEADING_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Reads the words of one single command with `shell-quote`, which removes the quotes. A
 * variable stays as written. A glob gives its pattern. Other operators are dropped.
 *
 * Args:
 *     part::string
 *         One single command, as the splitter gave it.
 *
 * Returns:
 *     string[]
 *         The words. Empty when `shell-quote` cannot read the text.
 */
function wordsOf(part: string): string[] {
  try {
    return parseShellWords(part, (name) => '$' + name).flatMap((token) => {
      if (typeof token === 'string') return [token];
      return 'op' in token && token.op === 'glob' && 'pattern' in token ? [token.pattern as string] : [];
    });
  } catch {
    return [];
  }
}

/**
 * Finds where the real program starts in a list of words: it skips `NAME=value` words and
 * the wrapper words in front (`env`, `command`, `nice`, `nohup`, `exec`, `time`, `sudo`,
 * `timeout` and the others of `shellWrappers.ts`) with their options. Wrappers may nest.
 * An option the table does not list is skipped as one word.
 *
 * Args:
 *     words::string[]
 *         The words of one single command.
 *
 * Returns:
 *     number
 *         The index of the program word, or `words.length` when only prefix words remain.
 */
function programIndex(words: string[]): number {
  let index = 0;
  while (index < words.length) {
    if (LEADING_ASSIGNMENT.test(words[index])) {
      index += 1;
      continue;
    }
    const wrapper = basename(words[index]);
    if (!WRAPPERS.has(wrapper)) return index;
    const skipsAssignments = WRAPPERS_WITH_ASSIGNMENTS.has(wrapper);
    index += 1;
    while (index < words.length) {
      const word = words[index];
      if (skipsAssignments && LEADING_ASSIGNMENT.test(word)) index += 1;
      else if (word === '--') {
        index += 1;
        break;
      } else if (!word.startsWith('-')) break;
      else index += optionKind(wrapper, word) === 'value' ? 2 : 1;
    }
    if (wrapper === 'timeout') index += 1; // the duration, as in `timeout 5 ls`
  }
  return index;
}

/**
 * Gives the cleaned form of one single command, so a rule that starts with the program name
 * (`^git`) also sees `env git push`, `FOO=1 git push`, `/usr/bin/git push` and `"git" push`.
 * The cleaned form has the quotes removed, the leading `NAME=value` words and the wrapper
 * words dropped, the program cut to its base name, and the words joined by single spaces.
 * `command -v rm` becomes `rm`: a known small over-block, in harnessed sessions only.
 *
 * Args:
 *     part::string
 *         One single command, as the splitter gave it.
 *
 * Returns:
 *     string | undefined
 *         The cleaned text, or undefined when nothing is left to test.
 */
export function cleanCommandPart(part: string): string | undefined {
  const words = wordsOf(part);
  const start = programIndex(words);
  if (start >= words.length) return undefined;
  return [basename(words[start]), ...words.slice(start + 1)].join(' ');
}

/** The compiled command patterns of each harness, by pattern text. */
const PATTERN_CACHE = new WeakMap<Harness, Map<string, RE2JS>>();

/**
 * Gives the compiled regular expression of a command pattern, one compile for each
 * harness and pattern text. The `re2js` engine runs the pattern in time that grows
 * with the length of the command, so a badly written pattern cannot hang the checker.
 * `re2js` refuses a pattern with a back-reference or a look-ahead. The schema refuses
 * such a pattern too, so a bad pattern is not caught here: failing open on a deny wall
 * is worse than a loud error.
 *
 * Args:
 *     harness::Harness
 *         The harness that holds the rule.
 *     pattern::string
 *         The regular expression text, with no flags.
 *
 * Returns:
 *     RE2JS
 *         The compiled expression. `test` on it searches the whole text and keeps no state.
 */
function compiledPattern(harness: Harness, pattern: string): RE2JS {
  let patterns = PATTERN_CACHE.get(harness);
  if (patterns === undefined) PATTERN_CACHE.set(harness, (patterns = new Map()));
  let regex = patterns.get(pattern);
  if (regex === undefined) patterns.set(pattern, (regex = RE2JS.compile(pattern)));
  return regex;
}

/**
 * Checks the `command` key: the tool is `Bash`, the command is text, and the pattern
 * matches at least one single command of it (see `splitCommandParts`) as typed, or the
 * cleaned form of that command (see `cleanCommandPart`). The call's command is split once,
 * and each pattern is compiled once for the harness.
 *
 * Args:
 *     inputs::Inputs
 *         The condition, the call, the context and the phase list.
 *
 * Returns:
 *     Verdict
 *         `null` when the key is missing, else `match` or `miss`.
 */
function matchCommand({ cond, call, commandParts, regexOf }: Inputs): Verdict {
  if (cond.command === undefined) return null;
  const command = inputOf(call).command;
  if (call.tool !== 'Bash' || typeof command !== 'string') return 'miss';
  const regex = regexOf(cond.command);
  return commandParts(command).some((part) => regex.test(part)) ? 'match' : 'miss';
}

/**
 * Reads the input of a call. The input has to be a plain object. A hook payload with no
 * `input`, or with a text, a number, a list or `null` as `input`, gives an empty map, so
 * the matchers never throw on it.
 *
 * Args:
 *     call::ToolCall
 *         The tool call.
 *
 * Returns:
 *     Record<string, unknown>
 *         The input, or an empty map.
 */
function inputOf(call: ToolCall): Record<string, unknown> {
  const { input } = call;
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

/**
 * Finds the path of a call: `file_path`, else `path`, else `notebook_path`. The path is
 * tidied with `pathe` (`\` becomes `/`, `.` and `..` steps go). An absolute path inside
 * the workspace folder then becomes relative to that folder.
 *
 * Args:
 *     call::ToolCall
 *         The tool call.
 *     workspaceRoot::string | undefined
 *         The workspace folder, when known.
 *
 * Returns:
 *     string | undefined
 *         The path, or undefined when the call has no text path.
 */
function callPath(call: ToolCall, workspaceRoot: string | undefined): string | undefined {
  const { file_path, path, notebook_path } = inputOf(call);
  const raw = [file_path, path, notebook_path].find((v): v is string => typeof v === 'string' && v !== '');
  if (raw === undefined) return undefined;
  const tidy = normalize(raw);
  if (!workspaceRoot || !isAbsolute(tidy)) return tidy;
  const inside = relative(normalize(workspaceRoot), tidy);
  return inside === '..' || inside.startsWith('../') || isAbsolute(inside) ? tidy : inside;
}

/**
 * Checks the `path` key: the call's path has to match one glob. Dotfiles count. A
 * leading `!` or `#` in the glob is a literal character, not a negation or a comment.
 *
 * Args:
 *     inputs::Inputs
 *         The condition, the call, the context and the phase list.
 *
 * Returns:
 *     Verdict
 *         `null` when the key is missing, else `match` or `miss`.
 */
function matchPath({ cond, call, ctx }: Inputs): Verdict {
  if (cond.path === undefined) return null;
  const path = callPath(call, ctx.workspaceRoot);
  if (path === undefined) return 'miss';
  return toList(cond.path).some((glob) => minimatch(path, glob, { dot: true, ...GLOB_OPTIONS })) ? 'match' : 'miss';
}

/**
 * Checks the `phase` key: the current phase has to be one of the listed phases.
 *
 * Args:
 *     inputs::Inputs
 *         The condition, the call, the context and the phase list.
 *
 * Returns:
 *     Verdict
 *         `null` when the key is missing, `phase not known` when the context has no
 *         phase, else `match` or `miss`.
 */
function matchPhase({ cond, ctx }: Inputs): Verdict {
  if (cond.phase === undefined) return null;
  if (ctx.phase === undefined) return 'phase not known';
  return toList(cond.phase).includes(ctx.phase) ? 'match' : 'miss';
}

/**
 * Checks the `phase_before` key: the current phase has to come earlier in the
 * harness phase list than the named phase.
 *
 * Args:
 *     inputs::Inputs
 *         The condition, the call, the context and the phase list.
 *
 * Returns:
 *     Verdict
 *         `null` when the key is missing, `phase not known` when the context has no
 *         phase, else `match` or `miss`. A phase that is not in the list is a `miss`.
 */
function matchPhaseBefore({ cond, ctx, phases }: Inputs): Verdict {
  if (cond.phase_before === undefined) return null;
  if (ctx.phase === undefined) return 'phase not known';
  const current = phases.indexOf(ctx.phase);
  const limit = phases.indexOf(cond.phase_before);
  return current >= 0 && limit >= 0 && current < limit ? 'match' : 'miss';
}

/**
 * Checks the `role` key: the current role has to be one of the listed roles.
 *
 * Args:
 *     inputs::Inputs
 *         The condition, the call, the context and the phase list.
 *
 * Returns:
 *     Verdict
 *         `null` when the key is missing, `role not known` when the context has no
 *         role, else `match` or `miss`.
 */
function matchRole({ cond, ctx }: Inputs): Verdict {
  if (cond.role === undefined) return null;
  if (ctx.role === undefined) return 'role not known';
  return cond.role.includes(ctx.role) ? 'match' : 'miss';
}

/**
 * Checks the `role_not` key: the current role must not be one of the listed roles.
 *
 * Args:
 *     inputs::Inputs
 *         The condition, the call, the context and the phase list.
 *
 * Returns:
 *     Verdict
 *         `null` when the key is missing, `role not known` when the context has no
 *         role, else `match` or `miss`.
 */
function matchRoleNot({ cond, ctx }: Inputs): Verdict {
  if (cond.role_not === undefined) return null;
  if (ctx.role === undefined) return 'role not known';
  return cond.role_not.includes(ctx.role) ? 'miss' : 'match';
}

/** The key matchers, in the order of the spec table. */
const MATCHERS = [matchTool, matchCommand, matchPath, matchPhase, matchPhaseBefore, matchRole, matchRoleNot];

/** What the checker finds out about one rule for one call. */
type Judgement = 'match' | 'miss' | 'rule has no condition' | 'phase not known' | 'role not known';

/**
 * Judges one rule. Every key that is present has to hold. A key that needs a phase
 * or role the context lacks does not decide the rule; the other keys still do.
 *
 * Args:
 *     inputs::Inputs
 *         The condition, the call, the context and the phase list.
 *
 * Returns:
 *     Judgement
 *         `miss` when any known key fails; else `phase not known` or `role not known`
 *         when a key could not be judged; else `match`. An empty condition gives
 *         `rule has no condition`.
 */
function judgeRule(inputs: Inputs): Judgement {
  const verdicts = MATCHERS.map((matcher) => matcher(inputs)).filter((v): v is NonNullable<Verdict> => v !== null);
  if (verdicts.length === 0) return 'rule has no condition';
  if (verdicts.includes('miss')) return 'miss';
  return verdicts.find((v) => v !== 'match') ?? 'match';
}

/**
 * Gives the priority of a rule by the spec table. A lower number wins.
 *
 * Args:
 *     rule::BeforeToolRule
 *         The matched rule.
 *
 * Returns:
 *     number | null
 *         1 deny wall, 2 ask wall, 3 allow wall, 4 any warn, 5 any log. Null for a
 *         combination the schema refuses (for example an allow that is not a wall).
 */
function priorityOf(rule: BeforeToolRule): number | null {
  const { then, strength } = rule;
  if (then === 'allow') return strength === 'wall' ? 3 : null;
  if (then !== 'deny' && then !== 'ask') return null;
  if (strength === 'wall') return then === 'deny' ? 1 : 2;
  return strength === 'warn' ? 4 : 5;
}

/** The decision that each priority number gives. */
const DECISION_BY_PRIORITY: Evaluation['decision'][] = ['none', 'deny', 'ask', 'allow', 'warn', 'log'];

/**
 * Decides what a harness would do with one tool call. It reads each `before-tool`
 * rule in file order, skips a rule with no condition, notes a rule it could not judge
 * for lack of a phase or role, and picks the matched rule with the best priority
 * (deny wall, ask wall, allow wall, warn, log). The first such rule in file order
 * gives `ruleId` and `reason`. An allow never hides a deny.
 *
 * Args:
 *     harness::Harness
 *         The harness to check against.
 *     call::ToolCall
 *         The tool call.
 *     context::EvaluationContext
 *         What is known about the session: workspace folder, phase and role.
 *
 * Returns:
 *     Evaluation
 *         The decision, the rule that gave it, and the rules that were skipped.
 */
export function evaluateToolCall(harness: Harness, call: ToolCall, context: EvaluationContext): Evaluation {
  const phases = harness.phases ?? [];
  const skipped: Evaluation['skipped'] = [];
  let best: { rule: BeforeToolRule; priority: number } | undefined;
  // Split and clean each command text once for this call, whatever the number of command rules
  const splits = new Map<string, string[]>();
  const commandParts = (command: string): string[] => {
    let parts = splits.get(command);
    if (parts === undefined) {
      const typed = splitCommandParts(command);
      const cleaned = typed.map(cleanCommandPart).filter((text): text is string => text !== undefined);
      splits.set(command, (parts = [...typed, ...cleaned]));
    }
    return parts;
  };
  const regexOf = (pattern: string): RE2JS => compiledPattern(harness, pattern);

  for (const rule of harness.rules ?? []) {
    if (rule.when !== 'before-tool') continue;
    const judgement = judgeRule({ cond: rule.if, call, ctx: context, phases, commandParts, regexOf });
    if (judgement === 'miss') continue;
    if (judgement !== 'match') {
      skipped.push({ ruleId: rule.id, why: judgement });
      continue;
    }
    const priority = priorityOf(rule);
    if (priority !== null && (best === undefined || priority < best.priority)) best = { rule, priority };
  }

  if (best === undefined) return { decision: 'none', skipped };
  return { decision: DECISION_BY_PRIORITY[best.priority], ruleId: best.rule.id, reason: best.rule.reason, skipped };
}
