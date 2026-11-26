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

/**
 * Maps a hook file name to its ready rule: `model-gate-git.py` gives `only-opus-git`
 * and `pretool-plan-gate.sh` gives `plan-before-edit`. Any other hook name has no
 * entry. The caller reports "no known rule for hook <name>" for those.
 */
export const KNOWN_HOOK_RULES: Record<string, Rule> = {
  'model-gate-git.py': templateRule('only-opus-git'),
  'pretool-plan-gate.sh': templateRule('plan-before-edit'),
};
