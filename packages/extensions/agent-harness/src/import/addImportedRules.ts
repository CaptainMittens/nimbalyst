/**
 * Adds imported rules and ticked candidates to a harness document.
 *
 * An exact rule comes from `exactImport` and is added as it is. A ticked candidate
 * becomes a placeholder rule: a `before-tool` rule with an empty `if` at strength
 * `log`. No program guesses a condition from the text of the line, so the editor
 * warns about the empty `if`, and the dry run skips the rule until the user fills
 * the `if` in. A guess never becomes a wall.
 *
 * The edits go through `addRule` from `schema.ts`, which uses the `yaml` library,
 * so the comments and the key order of the file stay.
 */
import type { Document } from 'yaml';
import { addRule } from '../schema';
import type { Rule } from '../schema';
import type { Candidate } from './lineCandidates';

/**
 * Makes a lower case dash-joined word out of the file name of a candidate.
 * The folders and the last extension go, and each other run of letters and digits
 * becomes one word. A name with no letters or digits gives `rules`.
 *
 * Args:
 *     file::string
 *         The file name that the candidate came from, for example `rules/pushing.md`.
 *
 * Returns:
 *     string
 *         The word for the id, for example `pushing`.
 */
function fileStem(file: string): string {
  const name = file.split(/[\\/]/).pop() ?? file;
  const stem = name.replace(/\.[^.]*$/, '');
  const words = stem.toLowerCase().match(/[a-z0-9]+/g);
  return words ? words.join('-') : 'rules';
}

/**
 * Finds the ids of the rules that a document already holds.
 *
 * Args:
 *     doc::Document
 *         The document to read.
 *
 * Returns:
 *     Set<string>
 *         Every rule id in the file. Empty when the file has no rules.
 */
function existingIds(doc: Document): Set<string> {
  const data = doc.toJS() as { rules?: unknown } | null;
  const ids = new Set<string>();
  if (Array.isArray(data?.rules)) {
    for (const rule of data.rules) {
      const id = (rule as { id?: unknown } | null)?.id;
      if (typeof id === 'string') ids.add(id);
    }
  }
  return ids;
}

/**
 * Picks an id that no rule uses yet, and marks it as used. The first choice is the
 * wanted id. If it is taken, `-2`, `-3` and so on follow.
 *
 * Args:
 *     wanted::string
 *         The id to try first.
 *     used::Set<string>
 *         The ids that are taken. This value changes: the chosen id is added.
 *
 * Returns:
 *     string
 *         An id that was not in `used`.
 */
function freeId(wanted: string, used: Set<string>): string {
  let id = wanted;
  for (let n = 2; used.has(id); n++) id = `${wanted}-${n}`;
  used.add(id);
  return id;
}

/**
 * Adds exact rules, then ticked candidates, at the end of the rules list. A rule
 * whose id is already in the file, or was added earlier in the same call, gets a
 * `-2`, `-3` suffix. The input document does not change.
 *
 * A candidate becomes `imported-<file name>-<line>` with `when: before-tool`,
 * `if: {}`, `then: deny`, `strength: log`, the line text as the reason and the
 * `file:line` as the source. When the file is parsed later, each such rule gives
 * 1 warning that it never matches until a condition is added.
 *
 * Args:
 *     doc::Document
 *         The document to start from.
 *     input::{ rules: Rule[]; candidates: Candidate[] }
 *         The exact rules to add as they are, and the candidates the user ticked.
 *
 * Returns:
 *     Document
 *         A new document that holds the added rules.
 */
export function addImportedRules(doc: Document, input: { rules: Rule[]; candidates: Candidate[] }): Document {
  const used = existingIds(doc);
  let next = doc.clone();
  for (const rule of input.rules) {
    next = addRule(next, { ...rule, id: freeId(rule.id, used) });
  }
  for (const candidate of input.candidates) {
    const rule: Rule = {
      id: freeId(`imported-${fileStem(candidate.file)}-${candidate.line}`, used),
      when: 'before-tool',
      if: {},
      then: 'deny',
      reason: candidate.text,
      strength: 'log',
      source: candidate.id,
    };
    next = addRule(next, rule);
  }
  return next;
}
