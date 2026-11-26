// @vitest-environment node
/**
 * Tests for the 4 AI tools of the agent harness extension.
 *
 * Each test calls a tool the way the host does: it finds the tool by name and runs its
 * handler with plain data. The handler gives back the same result object as the
 * `datamodellm` tools (`success`, `message`, `data`, `error`). No file and no screen
 * is involved.
 */
import { describe, expect, it, vi } from 'vitest';
import { aiTools } from '../aiTools';
import { knownHookRule } from '../import/knownHooks';
import { parseHarness } from '../schema';
import type { Issue, Rule } from '../schema';
import { TEMPLATES } from '../templates';
import type { HarnessTemplate } from '../templates';
import type { Candidate } from '../import/lineCandidates';
import { PUSHING_MD } from './fixtures/pushingMd';

/** The solo-build template text, a valid harness with 3 rules. */
const SOLO_BUILD: string = TEMPLATES.find((t) => t.name === 'solo-build')!.text;

/** The files that the routing test hands to `import_candidates`. */
const ROUTED_FILES = [
  { path: '/u/.claude/settings.json', text: '{"permissions":{"deny":["Bash(rm -rf:*)"]}}' },
  { path: '/u/.claude/hooks/model-gate-git.py', text: '' },
  { path: '/u/.claude/rules/pushing.md', text: PUSHING_MD },
];

/**
 * Runs one tool by name, the way the host does.
 *
 * Args:
 *     name::string
 *         The tool name without a prefix, such as `validate`.
 *     args::Record<string, unknown>
 *         The arguments of the call.
 *
 * Returns:
 *     Promise<{ success: boolean; message?: string; data?: unknown; error?: string }>
 *         The result object of the handler.
 */
async function call(name: string, args: Record<string, unknown>) {
  const tool = aiTools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  return tool.handler(args, { extensionContext: {} as never });
}

/**
 * Runs `import_candidates` and gives its data a type.
 *
 * Args:
 *     files::{ path: string; text: string }[]
 *         The files to read.
 *
 * Returns:
 *     Promise<{ rules: Rule[]; unsupported: string[]; candidates: Candidate[] }>
 *         The data part of the result.
 */
async function importFrom(files: { path: string; text: string }[]) {
  const result = await call('import_candidates', { files });
  expect(result.success).toBe(true);
  return result.data as { rules: Rule[]; unsupported: string[]; candidates: Candidate[] };
}

/** Checks the AI tools that the extension gives to the host. */
describe('agent harness AI tools', () => {
  /** Checks that a file with a broken list gives a failed result with one error. */
  it('validate on phases: [a gives success false and 1 error', async () => {
    const result = await call('validate', { text: 'phases: [a' });
    const data = result.data as { errors: Issue[]; warnings: Issue[] };
    expect(result.success).toBe(false);
    expect(data.errors).toHaveLength(1);
  });

  /** Checks that a good template gives a successful result with no errors. */
  it('validate on the solo-build text gives success true', async () => {
    const result = await call('validate', { text: SOLO_BUILD });
    const data = result.data as { errors: Issue[]; warnings: Issue[] };
    expect(result.success).toBe(true);
    expect(data.errors).toEqual([]);
  });

  /** Checks that the list of templates holds the 4 starter templates with their text. */
  it('list_templates gives 4 items', async () => {
    const result = await call('list_templates', {});
    const items = result.data as HarnessTemplate[];
    expect(result.success).toBe(true);
    expect(items.map((item) => item.name)).toEqual(TEMPLATES.map((t) => t.name));
    for (const item of items) expect(parseHarness(item.text).errors).toEqual([]);
  });

  /** Checks that each file goes to the reader for its kind, by its name. */
  it('import_candidates routes each file by name', async () => {
    const data = await importFrom(ROUTED_FILES);
    expect(data.rules.map((rule) => rule.id)).toEqual(['settings-deny-1', 'only-opus-git']);
    expect(data.unsupported).toEqual([]);
    expect(data.candidates.map((candidate) => candidate.id)).toEqual([
      '/u/.claude/rules/pushing.md:7',
      '/u/.claude/rules/pushing.md:14',
    ]);
  });

  /** Checks that a settings file that is not JSON is named, and does not stop the call. */
  it('a settings.json that is not JSON goes to unsupported', async () => {
    const data = await importFrom([{ path: '/u/.claude/settings.json', text: '{not json' }]);
    expect(data.rules).toEqual([]);
    expect(data.unsupported).toHaveLength(1);
    expect(data.unsupported[0]).toContain('/u/.claude/settings.json');
  });

  /** Checks that a hook with no ready rule is named, and a name from the object chain is safe. */
  it('a hook name with no known rule gives "no known rule for hook <name>"', async () => {
    const data = await importFrom([
      { path: '/u/.claude/hooks/other-hook.sh', text: '#!/bin/sh' },
      { path: '/u/.claude/hooks/constructor', text: '' },
    ]);
    expect(data.rules).toEqual([]);
    expect(data.unsupported).toEqual(['no known rule for hook other-hook.sh', 'no known rule for hook constructor']);
  });

  /** Checks that a rule from the hook table is a copy, so a caller cannot change the table. */
  it('a rule from a known hook is a copy of the shared table', async () => {
    const data = await importFrom([{ path: '/u/.claude/hooks/model-gate-git.py', text: '' }]);
    const before = structuredClone(data.rules[0]);
    data.rules[0].reason = 'changed by a caller';
    const again = await importFrom([{ path: '/u/.claude/hooks/model-gate-git.py', text: '' }]);
    expect(again.rules[0]).not.toBe(data.rules[0]);
    expect(again.rules[0]).toEqual(before);
    expect(knownHookRule('model-gate-git.py')).toEqual(before);
  });

  /** Checks that a ticked candidate adds exactly one rule and the new text is still valid. */
  it('add_imported_rules on the solo-build text and 1 candidate gives text that validate passes with 1 more rule', async () => {
    const { candidates } = await importFrom(ROUTED_FILES);
    const added = await call('add_imported_rules', { harnessText: SOLO_BUILD, candidates: [candidates[0]] });
    const text = (added.data as { text: string }).text;
    expect(added.success).toBe(true);
    const checked = await call('validate', { text });
    expect(checked.success).toBe(true);
    expect(parseHarness(text).harness?.rules).toHaveLength(4);
  });

  /** Checks that a file that does not parse comes back as errors, with no new text. */
  it('add_imported_rules on text that does not parse returns the parse errors', async () => {
    const result = await call('add_imported_rules', {
      harnessText: 'phases: [a',
      candidates: [{ id: 'r.md:1', file: 'r.md', line: 1, text: 'Never x.', keyword: 'never' }],
    });
    const data = result.data as { errors: Issue[]; text?: string };
    expect(result.success).toBe(false);
    expect(data.errors).toHaveLength(1);
    expect(data.text).toBeUndefined();
  });

  /** Checks that a rule that names roles the file lacks is refused, with the errors and no new text. */
  it('add_imported_rules refuses the hook rule on solo-build: 2 errors that name the roles, no text', async () => {
    const hook = await importFrom([{ path: '/u/.claude/hooks/model-gate-git.py', text: '' }]);
    const result = await call('add_imported_rules', { harnessText: SOLO_BUILD, rules: hook.rules });
    const data = result.data as { errors: Issue[]; warnings: Issue[]; text?: string };
    expect(result.success).toBe(false);
    expect(data.errors).toHaveLength(2);
    expect(data.errors.map((issue) => issue.message).join('\n')).toContain('"lead" is not in roles');
    expect(data.errors.map((issue) => issue.message).join('\n')).toContain('"ship" is not in roles');
    expect(data.text).toBeUndefined();
    expect(result.error).toContain('role');
  });

  /** Checks that a settings file is found by its base name: `settings.local.json` yes, `mysettings.json` no. */
  it('import_candidates routes settings.local.json to rules and mysettings.json to unsupported', async () => {
    const text = '{"permissions":{"deny":["Bash(rm -rf:*)"]}}';
    const local = await importFrom([{ path: '/u/.claude/settings.local.json', text }]);
    expect(local.rules.map((rule) => rule.id)).toEqual(['settings-deny-1']);
    const other = await importFrom([{ path: '/u/.claude/mysettings.json', text }]);
    expect(other.rules).toEqual([]);
    expect(other.unsupported).toHaveLength(1);
    expect(other.unsupported[0]).toContain('/u/.claude/mysettings.json');
  });

  /** Checks that a call with the wrong kind of argument fails with a message, and does not throw. */
  it('a call with a wrong argument gives success false and an error message', async () => {
    const result = await call('add_imported_rules', { harnessText: SOLO_BUILD, rules: 'not a list' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('rules');
  });

  /** Checks that each tool that carries the order of use tells the AI never to add an unticked candidate. */
  it('the descriptions of the tools that carry the order of use say never add a candidate the user did not tick', () => {
    for (const name of ['validate', 'import_candidates', 'add_imported_rules']) {
      const tool = aiTools.find((candidate) => candidate.name === name)!;
      expect(tool.description, name).toContain('never add a candidate the user did not tick');
    }
  });

  /** Checks that no tool needs an open editor: a global tool gets no `filePath` argument from the host. */
  it('every tool has scope global', () => {
    expect(aiTools).toHaveLength(4);
    for (const tool of aiTools) expect(tool.scope, tool.name).toBe('global');
  });

  /** Checks that Windows paths with backslashes route like the same paths with slashes. */
  it('import_candidates routes Windows paths', async () => {
    const data = await importFrom([
      { path: 'C:\\u\\.claude\\settings.json', text: '{"permissions":{"deny":["Bash(rm -rf:*)"]}}' },
      { path: 'C:\\u\\.claude\\hooks\\model-gate-git.py', text: '' },
      { path: 'C:\\u\\.claude\\hooks\\other-hook.sh', text: '' },
    ]);
    expect(data.rules.map((rule) => rule.id)).toEqual(['settings-deny-1', 'only-opus-git']);
    expect(data.unsupported).toEqual(['no known rule for hook other-hook.sh']);
  });

  /** Checks that an upper case `.MD` extension still gives candidates. */
  it('an upper case .MD path gives candidates', async () => {
    const data = await importFrom([{ path: '/u/.claude/rules/PUSHING.MD', text: PUSHING_MD }]);
    expect(data.unsupported).toEqual([]);
    expect(data.candidates.length).toBeGreaterThan(0);
  });

  /**
   * Checks that the rules and candidates from `import_candidates` pass through
   * `add_imported_rules` and parse again. The hook file stays out: its rule names the
   * roles `lead` and `ship`, which the solo-build text does not hold, so the parse
   * reports 2 errors for that rule alone.
   */
  it('rules and candidates from import_candidates pass through add_imported_rules with 0 errors', async () => {
    const { rules, candidates } = await importFrom(ROUTED_FILES.filter((file) => !file.path.includes('hooks')));
    expect(rules).toHaveLength(1);
    const added = await call('add_imported_rules', { harnessText: SOLO_BUILD, rules, candidates });
    expect(added.success).toBe(true);
    const parsed = parseHarness((added.data as { text: string }).text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.harness?.rules).toHaveLength(3 + rules.length + candidates.length);
  });

  /** Checks that a broken template does not stop the import of `aiTools`, and a call reports it as a failed result. */
  it('a template that lacks a rule fails the call, not the import of the module', async () => {
    vi.resetModules();
    vi.doMock('../templates', () => ({ TEMPLATES: [] }));
    try {
      const fresh = await import('../aiTools');
      const tool = fresh.aiTools.find((candidate) => candidate.name === 'import_candidates')!;
      const result = await tool.handler(
        { files: [{ path: '/u/.claude/hooks/model-gate-git.py', text: '' }] },
        { extensionContext: {} as never },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('only-opus-git');
    } finally {
      vi.doUnmock('../templates');
      vi.resetModules();
    }
  });

  /** Checks that a very large `.md` file does not stop the call with a stack error. */
  it('a .md file with 200000 candidate lines gives candidates and does not throw', async () => {
    const text = Array.from({ length: 200000 }, () => 'Never do this.').join('\n');
    const data = await importFrom([{ path: '/u/big.md', text }]);
    expect(data.candidates).toHaveLength(200000);
  });
});
