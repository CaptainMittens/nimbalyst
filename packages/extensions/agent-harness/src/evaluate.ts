/**
 * The rule checker: decides what a harness would do with one tool call.
 *
 * `evaluateToolCall` reads the `before-tool` rules of a harness in file order, finds
 * the rules whose conditions all hold, and picks one decision by a fixed priority.
 * It has no side effects and no screen code, so a test and the dry run call it with
 * plain values. The engine of a later sub-project imports it too.
 */
import { minimatch } from 'minimatch';
import { isAbsolute, normalize, relative } from 'pathe';
import { splitOnShellOperators, stripHeredocs } from '@nimbalyst/extension-sdk/shell-split';
import type { Harness, Rule } from './schema';

/** One tool call to check: the tool name and the input the agent gave it. */
export interface ToolCall {
  /** The tool name, such as `Bash`, `Edit` or `mcp__github__create_issue`. */
  tool: string;
  /** The input of the call, such as `{ command: 'ls' }` or `{ file_path: 'src/a.ts' }`. */
  input: Record<string, unknown>;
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
}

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
 * Checks the `tool` key: the tool name has to match one entry as a glob.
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
  return toList(cond.tool).some((glob) => minimatch(call.tool, glob)) ? 'match' : 'miss';
}

/** The words that `splitOnShellOperators` leaves in a part and that still join two commands. */
export const BARE_OPERATORS = new Set(['|', '|&', '&', '(', ')']);

/**
 * Matches one shell word of a re-serialised part: plain characters, backslash pairs,
 * single-quoted text and double-quoted text, glued together. A lone quote mark with no
 * closing partner is a word character too, so a broken command never loops or throws.
 */
export const SHELL_WORD = /(?:[^\s'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*"|['"\\])+/gs;

/**
 * Cuts a shell command into the single commands it holds. The heredoc bodies go first,
 * because they are data. Next a backslash at the end of a line is joined with the next
 * line, because the shell does the same before it reads the command: `git push \`
 * and `--force origin` on two lines is one command. (A backslash and a carriage
 * return are left alone: the shell does not join those.) Then each line is split on
 * `&&`, `||` and `;` by the SDK
 * `splitOnShellOperators`, which keeps quoted text whole. That function leaves `|`,
 * `|&`, `&`, `(` and `)` as their own words, so each part is split again at those
 * words. The last step is hand-written: no library gives a split at these operators
 * and keeps the part text the SDK re-quoted. Empty pieces are dropped.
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
  const pieces: string[] = [];
  for (const line of stripHeredocs(command).replace(/\\\n/g, '').split('\n')) {
    for (const part of splitOnShellOperators(line)) {
      let words: string[] = [];
      const flush = () => {
        if (words.length > 0) pieces.push(words.join(' '));
        words = [];
      };
      for (const word of part.match(SHELL_WORD) ?? []) {
        if (BARE_OPERATORS.has(word)) flush();
        else words.push(word);
      }
      flush();
    }
  }
  return pieces;
}

/**
 * Tests the command regular expression against each single command of a shell command.
 * The schema refuses a pattern that does not compile, so a bad pattern is not caught
 * here: failing open on a deny wall is worse than a loud error.
 *
 * Args:
 *     pattern::string
 *         The regular expression text, with no flags.
 *     command::string
 *         The whole shell command.
 *
 * Returns:
 *     boolean
 *         True when at least one part matches.
 */
function anyPartMatches(pattern: string, command: string): boolean {
  const regex = new RegExp(pattern);
  return splitCommandParts(command).some((part) => regex.test(part));
}

/**
 * Checks the `command` key: the tool is `Bash`, the command is text, and the pattern
 * matches at least one single command of it (see `splitCommandParts`).
 *
 * Args:
 *     inputs::Inputs
 *         The condition, the call, the context and the phase list.
 *
 * Returns:
 *     Verdict
 *         `null` when the key is missing, else `match` or `miss`.
 */
function matchCommand({ cond, call }: Inputs): Verdict {
  if (cond.command === undefined) return null;
  const command = inputOf(call).command;
  if (call.tool !== 'Bash' || typeof command !== 'string') return 'miss';
  return anyPartMatches(cond.command, command) ? 'match' : 'miss';
}

/**
 * Reads the input of a call. A hook payload with no `input` gives an empty map, so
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
  return call.input ?? {};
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
 * Checks the `path` key: the call's path has to match one glob. Dotfiles count.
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
  return toList(cond.path).some((glob) => minimatch(path, glob, { dot: true })) ? 'match' : 'miss';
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

  for (const rule of harness.rules ?? []) {
    if (rule.when !== 'before-tool') continue;
    const judgement = judgeRule({ cond: rule.if, call, ctx: context, phases });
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
