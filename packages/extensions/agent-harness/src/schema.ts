/**
 * Edits and saves a `.harness` file.
 *
 * A harness file is YAML. The read half (the file reader, the schemas and the types) lives in
 * `@nimbalyst/extension-sdk/harness`, so the app and the extension share one copy. This module
 * re-exports that read half, so the rest of the extension keeps its imports. It adds the edit
 * half: it changes a document and keeps the YAML comments and the key order.
 * It has no screen code, so a test can call it with plain text.
 */
import { isMap, isNode, isScalar, isSeq } from 'yaml';
import type { Document, YAMLMap, YAMLSeq } from 'yaml';
import { BeforeToolCondition } from '@nimbalyst/extension-sdk/harness';
import type { Rule } from '@nimbalyst/extension-sdk/harness';

export { HarnessSchema, RuleSchema, parseHarness } from '@nimbalyst/extension-sdk/harness';
export type { Harness, Rule, Issue, ParseResult } from '@nimbalyst/extension-sdk/harness';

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
