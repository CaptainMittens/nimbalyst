/**
 * Reads, checks, saves and edits a `.harness` file.
 *
 * A harness file is YAML. This module keeps the YAML comments and the key order,
 * checks the content with a zod schema, and gives every problem a line number.
 * It has no screen code, so a test can call it with plain text.
 */
import { isMap, isNode, isScalar, isSeq, LineCounter, parseDocument } from 'yaml';
import type { Document, YAMLMap, YAMLSeq } from 'yaml';
import { z } from 'zod';

/** One problem found in a harness file, ready to show next to a line. */
export type Issue = {
  /** What is wrong, in words. */
  message: string;
  /** The line in the file (counted from 1), or null when no line fits. */
  line: number | null;
  /** The route to the field, for example `['rules', 0, 'colour']`. */
  path: (string | number)[];
};

/** A name made of lower case words joined by single dashes, such as `only-opus-git`. */
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A single text value or a list of text values. */
const oneOrMany = z.union([z.string(), z.array(z.string())]);

/** The moments of a session where a rule can apply. */
const WHEN_OTHER = ['after-tool', 'prompt-submit', 'stop', 'child-spawn', 'child-report', 'commit'] as const;

/**
 * The condition keys of a `before-tool` rule. Every key that is present must hold.
 * A missing key places no limit.
 */
const BeforeToolCondition = z.strictObject({
  tool: oneOrMany.optional(),
  command: z.string().optional(),
  path: oneOrMany.optional(),
  phase: oneOrMany.optional(),
  phase_before: z.string().optional(),
  role: z.array(z.string()).optional(),
  role_not: z.array(z.string()).optional(),
});

/** The fields that every rule has, whatever its `when` value is. */
const ruleBase = {
  id: z.string().regex(KEBAB),
  then: z.enum(['allow', 'deny', 'ask', 'inject', 'require']),
  reason: z.string(),
  strength: z.enum(['wall', 'warn', 'log']),
  locked: z.boolean().optional(),
  source: z.string().optional(),
};

/**
 * Runs the checks that depend on one rule alone, and reports each failure on the
 * field that causes it.
 *
 * Args:
 *     rule::{ when: string; then: string; strength: string; if: unknown }
 *         The rule that zod already read with the right shape.
 *     ctx::z.core.$RefinementCtx
 *         Where each failure is reported.
 */
function checkOneRule(
  rule: { when: string; then: string; strength: string; if: unknown },
  ctx: z.core.$RefinementCtx,
): void {
  if (rule.then === 'allow' && rule.strength !== 'wall') {
    ctx.addIssue({ code: 'custom', message: 'A rule with then: allow needs strength: wall', path: ['strength'] });
  }
  if ((rule.then === 'inject' || rule.then === 'require') && rule.when === 'before-tool') {
    ctx.addIssue({
      code: 'custom',
      message: `then: ${rule.then} does not work with when: before-tool`,
      path: ['then'],
    });
  }
  const command = rule.when === 'before-tool' ? (rule.if as { command?: string }).command : undefined;
  if (command !== undefined) {
    try {
      new RegExp(command);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: `command is not a valid regular expression: ${(error as Error).message}`,
        path: ['if', 'command'],
      });
    }
  }
}

/**
 * One rule of a harness: a `before-tool` rule has a checked condition, and a rule
 * for any other moment has an `if` that can hold any map.
 */
export const RuleSchema = z.discriminatedUnion('when', [
  z
    .strictObject({ ...ruleBase, when: z.literal('before-tool'), if: BeforeToolCondition })
    .superRefine(checkOneRule),
  z
    .strictObject({ ...ruleBase, when: z.enum(WHEN_OTHER), if: z.record(z.string(), z.unknown()) })
    .superRefine(checkOneRule),
]);

/** The limits a harness can set. */
const Budgets = z.strictObject({
  children_at_once: z.number().int().min(0).optional(),
  auto_continues_in_a_row: z.number().int().min(0).optional(),
  auto_continues_per_window: z.number().int().min(0).optional(),
  max_turns: z.number().int().min(0).optional(),
  max_cost_usd: z.number().min(0).optional(),
});

/** The settings of one role. */
const Role = z.strictObject({
  model: z.string().optional(),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  tools: z.enum(['read', 'full']).optional(),
});

/**
 * Runs the checks that look across the whole file: phases are unique, gates and
 * conditions name real phases and roles, and rule ids are unique.
 *
 * Args:
 *     harness::{ phases?: string[]; roles?: Record<string, unknown>; gates?: { from: string; to: string }[]; rules?: Rule[] }
 *         The harness that zod already read with the right shape.
 *     ctx::z.core.$RefinementCtx
 *         Where each failure is reported.
 */
function checkWholeFile(
  harness: {
    phases?: string[];
    roles?: Record<string, unknown>;
    gates?: { from: string; to: string }[];
    rules?: z.infer<typeof RuleSchema>[];
  },
  ctx: z.core.$RefinementCtx,
): void {
  const phases = harness.phases ?? [];
  const roles = Object.keys(harness.roles ?? {});
  const fail = (message: string, path: (string | number)[]) => ctx.addIssue({ code: 'custom', message, path });
  const needPhase = (name: string, path: (string | number)[]) => {
    if (!phases.includes(name)) fail(`"${name}" is not in phases`, path);
  };
  const needRole = (name: string, path: (string | number)[]) => {
    if (!roles.includes(name)) fail(`"${name}" is not in roles`, path);
  };

  phases.forEach((name, i) => {
    if (!KEBAB.test(name)) fail(`phase "${name}" must be kebab-case`, ['phases', i]);
    if (phases.indexOf(name) !== i) fail(`phase "${name}" appears twice`, ['phases', i]);
  });
  (harness.gates ?? []).forEach((gate, i) => {
    needPhase(gate.from, ['gates', i, 'from']);
    needPhase(gate.to, ['gates', i, 'to']);
  });
  const seen = new Set<string>();
  (harness.rules ?? []).forEach((rule, i) => {
    if (seen.has(rule.id)) fail(`rule id "${rule.id}" is used twice`, ['rules', i, 'id']);
    seen.add(rule.id);
    if (rule.when !== 'before-tool') return;
    const cond = rule.if;
    const phaseNames = cond.phase === undefined ? [] : [cond.phase].flat();
    phaseNames.forEach((name, j) =>
      needPhase(name, typeof cond.phase === 'string' ? ['rules', i, 'if', 'phase'] : ['rules', i, 'if', 'phase', j]),
    );
    if (cond.phase_before !== undefined) needPhase(cond.phase_before, ['rules', i, 'if', 'phase_before']);
    cond.role?.forEach((name, j) => needRole(name, ['rules', i, 'if', 'role', j]));
    cond.role_not?.forEach((name, j) => needRole(name, ['rules', i, 'if', 'role_not', j]));
  });
}

/** The whole `.harness` file: every field, with unknown keys reported by zod. */
export const HarnessSchema = z
  .strictObject({
    harness: z.string().regex(KEBAB),
    version: z.literal(1),
    description: z.string().optional(),
    extends: z.string().optional(),
    roles: z.record(z.string(), Role).optional(),
    budgets: Budgets.optional(),
    phases: z.array(z.string()).optional(),
    gates: z.array(z.strictObject({ from: z.string(), to: z.string(), needs: z.string() })).optional(),
    rules: z.array(RuleSchema).optional(),
    brief: z.array(z.string()).optional(),
    report: z.strictObject({ required: z.array(z.string()) }).optional(),
  })
  .superRefine(checkWholeFile);

/** The typed content of a valid harness file. */
export type Harness = z.infer<typeof HarnessSchema>;

/** One rule of a harness file. */
export type Rule = Harness['rules'] extends (infer R)[] | undefined ? R : never;

/** What `parseHarness` gives back. */
export interface ParseResult {
  /** The YAML document with its comments. Pass it to the edit helpers. */
  doc: Document;
  /** The typed content, or null when the file is empty or has an error. */
  harness: Harness | null;
  /** Problems that make the file unusable. */
  errors: Issue[];
  /** Problems that keep the file usable, such as an unknown key. */
  warnings: Issue[];
}

/**
 * Finds the line of the node at a path, or of the nearest parent that has one.
 *
 * Args:
 *     doc::Document
 *         The parsed YAML document.
 *     lineCounter::LineCounter
 *         The counter that was given to `parseDocument`.
 *     path::(string | number)[]
 *         The route to the field.
 *
 * Returns:
 *     number | null
 *         The line counted from 1. Null when no node on the route has a position.
 */
function lineAt(doc: Document, lineCounter: LineCounter, path: (string | number)[]): number | null {
  for (let n = path.length; n >= 0; n--) {
    const node = n === 0 ? doc.contents : doc.getIn(path.slice(0, n), true);
    const offset = isNode(node) ? node.range?.[0] : undefined;
    if (offset !== undefined) return lineCounter.linePos(offset).line;
  }
  return null;
}

/**
 * Finds the line of one key inside a map.
 *
 * Args:
 *     doc::Document
 *         The parsed YAML document.
 *     lineCounter::LineCounter
 *         The counter that was given to `parseDocument`.
 *     parent::(string | number)[]
 *         The route to the map that holds the key.
 *     key::string
 *         The key to find.
 *
 * Returns:
 *     number | null
 *         The line of the key. Falls back to the line of the map.
 */
function keyLine(doc: Document, lineCounter: LineCounter, parent: (string | number)[], key: string): number | null {
  const map = parent.length === 0 ? doc.contents : doc.getIn(parent, true);
  if (isMap(map)) {
    const pair = map.items.find((item) => isScalar(item.key) && String(item.key.value) === key);
    const offset = isNode(pair?.key) ? pair.key.range?.[0] : undefined;
    if (offset !== undefined) return lineCounter.linePos(offset).line;
  }
  return lineAt(doc, lineCounter, parent);
}

/**
 * Removes one key from the plain data at a path, so the file can be checked again
 * without that key.
 *
 * Args:
 *     data::unknown
 *         The plain data of the file. This value changes.
 *     parent::(string | number)[]
 *         The route to the map that holds the key.
 *     key::string
 *         The key to remove.
 */
function dropKey(data: unknown, parent: (string | number)[], key: string): void {
  let node: unknown = data;
  for (const step of parent) node = (node as Record<string | number, unknown> | undefined)?.[step];
  if (typeof node === 'object' && node !== null) delete (node as Record<string, unknown>)[key];
}

/**
 * Finds the warnings that zod does not report: `extends` and an empty `if` on a
 * `before-tool` rule.
 *
 * Args:
 *     data::unknown
 *         The plain data of the file.
 *     doc::Document
 *         The parsed YAML document, for line numbers.
 *     lineCounter::LineCounter
 *         The counter that was given to `parseDocument`.
 *
 * Returns:
 *     Issue[]
 *         One warning for each case found.
 */
function extraWarnings(data: unknown, doc: Document, lineCounter: LineCounter): Issue[] {
  const out: Issue[] = [];
  const top = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (top.extends !== undefined) {
    out.push({
      message: 'extends is not checked yet',
      line: lineAt(doc, lineCounter, ['extends']),
      path: ['extends'],
    });
  }
  if (Array.isArray(top.rules)) {
    top.rules.forEach((rule: unknown, i) => {
      const r = (typeof rule === 'object' && rule !== null ? rule : {}) as { when?: unknown; if?: unknown };
      const cond = r.if;
      if (r.when === 'before-tool' && typeof cond === 'object' && cond !== null && Object.keys(cond).length === 0) {
        out.push({
          message: 'This rule never matches until you add a condition',
          line: lineAt(doc, lineCounter, ['rules', i, 'if']),
          path: ['rules', i, 'if'],
        });
      }
    });
  }
  return out;
}

/**
 * Reads harness text into a document and a typed value, with errors and warnings.
 *
 * Broken YAML gives only YAML errors and skips the schema. An empty file, or a file
 * with only comments, gives `harness: null` and no issues. An unknown key is a
 * warning and the file stays usable. YAML that parses but cannot turn into data (an
 * alias with no anchor, or more than 100 aliases) gives one error with `line: null`.
 * This function never throws.
 *
 * Args:
 *     text::string
 *         The full text of the `.harness` file.
 *
 * Returns:
 *     ParseResult
 *         The document, the typed harness (or null), the errors and the warnings.
 */
export function parseHarness(text: string): ParseResult {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  if (doc.errors.length > 0) {
    const errors = doc.errors.map((error) => ({
      message: error.message,
      line: error.linePos?.[0].line ?? null,
      path: [],
    }));
    return { doc, harness: null, errors, warnings: [] };
  }
  if (doc.contents === null) return { doc, harness: null, errors: [], warnings: [] };

  let data: unknown;
  try {
    data = doc.toJS();
  } catch (error) {
    // `yaml` throws here for an alias with no anchor and for more than 100 aliases, even
    // when `doc.errors` is empty. Give the message back as an error so no caller throws.
    const message = error instanceof Error ? error.message : String(error);
    return { doc, harness: null, errors: [{ message, line: null, path: [] }], warnings: [] };
  }
  const warnings: Issue[] = [];
  let result = HarnessSchema.safeParse(data);
  if (!result.success) {
    for (const issue of result.error.issues) {
      if (issue.code !== 'unrecognized_keys') continue;
      const parent = issue.path.filter((step): step is string | number => typeof step !== 'symbol');
      for (const key of issue.keys) {
        warnings.push({
          message: `Unknown key "${key}"`,
          line: keyLine(doc, lineCounter, parent, key),
          path: [...parent, key],
        });
        dropKey(data, parent, key);
      }
    }
    // Check again without the unknown keys. The strict schema fails on an unknown key
    // alone, so this second check is the only way a file whose only problem is an
    // unknown key still gives a typed harness.
    if (warnings.length > 0) result = HarnessSchema.safeParse(data);
  }
  warnings.push(...extraWarnings(data, doc, lineCounter));
  if (result.success) return { doc, harness: result.data, errors: [], warnings };
  const errors = result.error.issues.map((issue) => {
    const path = issue.path.filter((step): step is string | number => typeof step !== 'symbol');
    return { message: issue.message, line: lineAt(doc, lineCounter, path), path };
  });
  return { doc, harness: null, errors, warnings };
}

/**
 * Turns a document back into text. Comments and key order stay, and long lines
 * never fold.
 *
 * Args:
 *     doc::Document
 *         The document to save.
 *
 * Returns:
 *     string
 *         The text to write to the `.harness` file.
 */
export function serializeHarness(doc: Document): string {
  return doc.toString({ lineWidth: 0 });
}

/**
 * Adds a rule at the end of the rules list. A file with no `rules` key gets a new
 * list at the end of the file. The input document does not change.
 *
 * Args:
 *     doc::Document
 *         The document to start from.
 *     rule::Rule
 *         The rule to add.
 *
 * Returns:
 *     Document
 *         A new document that holds the rule.
 */
export function addRule(doc: Document, rule: Rule): Document {
  const next = doc.clone();
  const rules = next.get('rules', true);
  if (isSeq(rules)) {
    // An empty list may be written as `[]`. Write the new rule as a block instead.
    if (rules.items.length === 0) rules.flow = false;
    rules.add(next.createNode(rule));
  } else {
    next.set('rules', next.createNode([rule]));
  }
  return next;
}

/**
 * Finds where the rule with an id sits in the rules list of a document. `setRule`
 * uses it, and so does the rule side panel, to check that a rule is still in the file.
 *
 * Args:
 *     doc::Document
 *         The document to search.
 *     id::string
 *         The rule id.
 *
 * Returns:
 *     number
 *         The position in the list, or -1 when no rule has that id.
 */
export function indexOfRule(doc: Document, id: string): number {
  const rules = doc.get('rules', true);
  return isSeq(rules) ? rules.items.findIndex((item) => isMap(item) && item.get('id') === id) : -1;
}

/** The keys of a rule that the `Rule` type knows. `setRule` may remove these, and no other key. */
const RULE_KEYS = ['id', 'when', 'if', 'then', 'reason', 'strength', 'locked', 'source'];

/** The keys of a `before-tool` condition. `setRule` may remove these from `if`, and no other key. */
const CONDITION_KEYS: string[] = Object.keys(BeforeToolCondition.shape);

/**
 * Writes the fields of a new value into an existing YAML map, so the comments and the
 * keys that the new value does not mention stay. A field with the same value stays as
 * it is. A field with a new value gets the new value, and the comment after the old
 * value moves to it. A new field goes at the end. A key in `removable` goes when the
 * new value leaves it out. A map inside a map gets the same treatment.
 *
 * Args:
 *     doc::Document
 *         The document that owns the map. It makes the new YAML nodes.
 *     map::YAMLMap
 *         The existing map. It changes in place.
 *     value::Record<string, unknown>
 *         The new fields.
 *     removable::string[]
 *         The keys that the map may lose when `value` leaves them out.
 *     nested::Record<string, string[]>
 *         For a key that holds a map, the keys that map may lose.
 */
function mergeIntoMap(
  doc: Document,
  map: YAMLMap,
  value: Record<string, unknown>,
  removable: string[],
  nested: Record<string, string[]> = {},
): void {
  for (const [key, fresh] of Object.entries(value)) {
    if (fresh === undefined) continue;
    const old = map.get(key, true);
    if (isMap(old) && isPlainObject(fresh) && key in nested) {
      mergeIntoMap(doc, old, fresh, nested[key]);
    } else if (isNode(old) && JSON.stringify(old.toJS(doc)) === JSON.stringify(fresh)) {
      continue;
    } else if (isSeq(old) && Array.isArray(fresh)) {
      mergeIntoSeq(doc, old, fresh);
    } else {
      const node = doc.createNode(fresh);
      if (isScalar(old) && isScalar(node)) node.comment = old.comment;
      map.set(key, node);
    }
  }
  for (const key of removable) {
    if (value[key] === undefined) map.delete(key);
  }
}

/**
 * Writes a new list into an existing YAML list, so the comments in the list stay. An
 * item with the same value stays as it is, with its comment. An item with a new value
 * gets the new value, and the comment after the old item moves to it. Extra new items
 * go at the end. Old items that the new list does not have go.
 *
 * Args:
 *     doc::Document
 *         The document that owns the list. It makes the new YAML nodes.
 *     seq::YAMLSeq
 *         The existing list. It changes in place.
 *     fresh::unknown[]
 *         The new items.
 */
function mergeIntoSeq(doc: Document, seq: YAMLSeq, fresh: unknown[]): void {
  fresh.forEach((item, i) => {
    const old = seq.items[i];
    if (isNode(old) && JSON.stringify(old.toJS(doc)) === JSON.stringify(item)) return;
    const node = doc.createNode(item);
    if (isScalar(old) && isScalar(node)) node.comment = old.comment;
    seq.items[i] = node;
  });
  seq.items.length = fresh.length;
}

/**
 * Tells a plain object from a list, a text or nothing.
 *
 * Args:
 *     value::unknown
 *         Any value.
 *
 * Returns:
 *     value is Record<string, unknown>
 *         True when the value is a plain object.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Replaces the rule with the given id and keeps its place in the list. The old rule
 * changes in place, so a comment inside it and a key that the form does not know (such
 * as `note: keep this`) stay. A field with the same value stays as it is. A known rule
 * field goes only when the new rule leaves it out. A key in `if` that no form knows
 * stays too. When the old rule is not a map, the new rule takes its place and the
 * comments before and after it move over. A file with no such rule comes back
 * unchanged. The input document does not change.
 *
 * Args:
 *     doc::Document
 *         The document to start from.
 *     id::string
 *         The id of the rule to replace.
 *     rule::Rule
 *         The new rule.
 *
 * Returns:
 *     Document
 *         A new document with the rule replaced.
 */
export function setRule(doc: Document, id: string, rule: Rule): Document {
  const next = doc.clone();
  const index = indexOfRule(next, id);
  if (index === -1) return next;
  const rules = next.get('rules', true);
  if (!isSeq(rules)) return next;
  const old = rules.items[index];
  if (isMap(old)) {
    // A rule with `when` other than `before-tool` keeps every key of its `if`.
    mergeIntoMap(next, old, rule, RULE_KEYS, { if: rule.when === 'before-tool' ? CONDITION_KEYS : [] });
    return next;
  }
  const replacement = next.createNode(rule);
  if (isNode(old)) {
    replacement.commentBefore = old.commentBefore;
    replacement.comment = old.comment;
  }
  rules.items[index] = replacement;
  return next;
}

/**
 * Removes the rule with the given id. The `rules` key stays, as an empty list, when
 * the last rule goes. A file with no such rule comes back unchanged. The input
 * document does not change.
 *
 * Args:
 *     doc::Document
 *         The document to start from.
 *     id::string
 *         The id of the rule to remove.
 *
 * Returns:
 *     Document
 *         A new document without the rule.
 */
export function deleteRule(doc: Document, id: string): Document {
  const next = doc.clone();
  const index = indexOfRule(next, id);
  if (index !== -1) next.deleteIn(['rules', index]);
  return next;
}
