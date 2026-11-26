/**
 * The rules that stand in for the hooks Joshua already runs.
 *
 * Two hook files have a ready rule. The rule bodies are not copied here. This file
 * reads them from the `lead-and-children` template, so the template and this map
 * can never drift apart.
 */
import type { Rule } from '../schema';
import { parseHarness } from '../schema';
import { TEMPLATES } from '../templates';

/**
 * Finds one rule by id in the `lead-and-children` template.
 *
 * Args:
 *     id::string
 *         The rule id, such as `only-opus-git`.
 *
 * Returns:
 *     Rule
 *         The rule as the template holds it.
 *
 * Raises:
 *     Error
 *         When the template or the rule is missing. This is a build mistake, so it
 *         stops at once rather than give an empty map.
 */
function templateRule(id: string): Rule {
  const template = TEMPLATES.find((t) => t.name === 'lead-and-children');
  const rule = template ? parseHarness(template.text).harness?.rules?.find((r) => r.id === id) : undefined;
  if (!rule) throw new Error(`The lead-and-children template has no rule "${id}"`);
  return rule;
}

/** The table of ready rules. It stays empty until the first lookup builds it. */
let table: Record<string, Rule> | undefined;

/**
 * Finds the ready rule for a hook file name: `model-gate-git.py` gives `only-opus-git`
 * and `pretool-plan-gate.sh` gives `plan-before-edit`. Any other hook name gives
 * `undefined`. The caller reports "no known rule for hook <name>" for those.
 *
 * The table builds on the first call, not when the module loads. A broken template
 * then fails the call that needs it, and the rest of the extension still loads. A
 * failed build leaves no table, so the next call tries again.
 *
 * Args:
 *     name::string
 *         The base name of the hook file, such as `model-gate-git.py`.
 *
 * Returns:
 *     Rule | undefined
 *         A copy of the rule, so no caller can change the shared table. Only a name
 *         that the table holds itself counts, so `constructor` gives `undefined`.
 *
 * Raises:
 *     Error
 *         When the template or one of its rules is missing.
 */
export function knownHookRule(name: string): Rule | undefined {
  table ??= {
    'model-gate-git.py': templateRule('only-opus-git'),
    'pretool-plan-gate.sh': templateRule('plan-before-edit'),
  };
  return Object.prototype.hasOwnProperty.call(table, name) ? structuredClone(table[name]) : undefined;
}
