/**
 * The 4 AI tools of the agent harness extension.
 *
 * The chat builder uses these tools to help a user write a `.harness` file: check a
 * file, list the starter templates, find rules in the user's existing files, and add
 * the rules the user picked. No tool writes a file. The AI reads and writes files with
 * its own tools and calls these tools for the harness work only.
 *
 * Each tool follows the SDK `aiTools` contract and returns the same result object as
 * the `datamodellm` tools: `success`, an optional `message`, `data` and `error`.
 * Every tool checks its arguments with `zod` and never throws. A bad call gives
 * `success: false` and a message that names the argument.
 *
 * Import chain: this file loads `import/knownHooks`, which throws at load when its
 * template lacks a rule. The entry file (`index.tsx`, a later task) must export
 * `aiTools` from here. No editor panel file imports this file.
 */
import type { ExtensionAITool } from '@nimbalyst/extension-sdk';
import { basename, dirname } from 'pathe';
import { z } from 'zod';
import { addImportedRules } from './import/addImportedRules';
import { exactImport } from './import/exactImport';
import { KNOWN_HOOK_RULES } from './import/knownHooks';
import { lineCandidates } from './import/lineCandidates';
import type { Candidate } from './import/lineCandidates';
import { parseHarness, RuleSchema, serializeHarness } from './schema';
import type { Rule } from './schema';
import { TEMPLATES } from './templates';

/** The arguments of `validate`: the full text of a harness file. */
const ValidateArgs = z.object({ text: z.string() });

/** The arguments of `import_candidates`: each file with its path and its text. */
const ImportArgs = z.object({ files: z.array(z.object({ path: z.string(), text: z.string() })) });

/** One candidate as `import_candidates` gives it. The arguments of `add_imported_rules` use it. */
const CandidateSchema = z.object({
  id: z.string(),
  file: z.string(),
  line: z.number().int(),
  text: z.string(),
  keyword: z.string(),
});

/** The arguments of `add_imported_rules`: the file text, the exact rules and the ticked candidates. */
const AddArgs = z.object({
  harnessText: z.string(),
  rules: z.array(RuleSchema).optional(),
  candidates: z.array(CandidateSchema).optional(),
});

/**
 * The shared part of the order of use. Two tool descriptions repeat it, so the AI
 * sees the whole order from either tool.
 */
const ORDER_OF_USE = [
  'Order of use:',
  '1. Read the user files with your own file tools.',
  '2. Call import_candidates with the path and text of each file.',
  '3. Show the rules and the candidates to the user as checkboxes (in Nimbalyst, PromptForUserInput with multiSelect).',
  '4. Call add_imported_rules with only the items the user ticked.',
  '5. Write the new text to the .harness file with your own file tools.',
  '6. Call validate on the saved text.',
  'Rule: never add a candidate the user did not tick. No tool writes a file.',
].join('\n');

/**
 * Makes the result object of a failed call.
 *
 * Args:
 *     error::string
 *         What went wrong, in words.
 *     data::unknown
 *         Extra facts for the AI, such as the parse errors. Left out when not given.
 *
 * Returns:
 *     { success: false; error: string; data?: unknown }
 *         The result object.
 */
function failure(error: string, data?: unknown): { success: false; error: string; data?: unknown } {
  return data === undefined ? { success: false, error } : { success: false, error, data };
}

/**
 * Reads the arguments of a call with a `zod` schema.
 *
 * Args:
 *     schema::z.ZodType<T>
 *         The shape that the arguments must have.
 *     params::Record<string, unknown>
 *         The arguments as the host passed them.
 *
 * Returns:
 *     { ok: true; value: T } | { ok: false; error: string }
 *         The checked arguments, or a message that names each bad argument.
 */
function readArgs<T>(
  schema: z.ZodType<T>,
  params: Record<string, unknown>,
): { ok: true; value: T } | { ok: false; error: string } {
  const parsed = schema.safeParse(params);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: `Bad arguments:\n${z.prettifyError(parsed.error)}` };
}

/**
 * Finds the ready rule for a hook file name. Only a name that the table holds itself
 * counts, so a name such as `constructor` finds nothing. The rule is a copy, so no
 * caller can change the shared table.
 *
 * Args:
 *     name::string
 *         The base name of the hook file, such as `model-gate-git.py`.
 *
 * Returns:
 *     Rule | undefined
 *         A copy of the rule, or undefined when the hook has no ready rule.
 */
function knownHookRule(name: string): Rule | undefined {
  return Object.prototype.hasOwnProperty.call(KNOWN_HOOK_RULES, name)
    ? structuredClone(KNOWN_HOOK_RULES[name])
    : undefined;
}

/**
 * Reads the user files and sorts what they hold. A path that ends in `settings.json`
 * goes to `exactImport`. A hook name with a ready rule gives that rule. A `.md` path
 * goes to `lineCandidates`. Any other file goes to `unsupported` with a reason.
 *
 * Args:
 *     files::{ path: string; text: string }[]
 *         The files, each with its full path and its text.
 *
 * Returns:
 *     { rules: Rule[]; unsupported: string[]; candidates: Candidate[] }
 *         The exact rules, one line for each thing that could not be read, and the
 *         lines that sound like a rule. All three lists follow the order of the files.
 */
function sortFiles(files: { path: string; text: string }[]): {
  rules: Rule[];
  unsupported: string[];
  candidates: Candidate[];
} {
  const rules: Rule[] = [];
  const unsupported: string[] = [];
  const candidates: Candidate[] = [];
  for (const { path, text } of files) {
    const name = basename(path);
    if (path.endsWith('settings.json')) {
      try {
        const result = exactImport(JSON.parse(text));
        rules.push(...result.rules);
        unsupported.push(...result.unsupported);
      } catch (error) {
        unsupported.push(`${path}: is not valid JSON (${(error as Error).message})`);
      }
    } else if (knownHookRule(name)) {
      rules.push(knownHookRule(name)!);
    } else if (path.endsWith('.md')) {
      candidates.push(...lineCandidates(text, path));
    } else if (dirname(path).split('/').includes('hooks')) {
      unsupported.push(`no known rule for hook ${name}`);
    } else {
      unsupported.push(`${path}: is not a settings.json, a hook or a .md file`);
    }
  }
  return { rules, unsupported, candidates };
}

/**
 * The 4 tools, in the SDK `aiTools` contract. The names have no prefix here. The
 * manifest lists each one as `agent-harness.<name>`. Every tool has
 * `access: { kind: 'filesystem' }`, because none needs an open editor.
 */
export const aiTools: ExtensionAITool[] = [
  {
    name: 'validate',
    access: { kind: 'filesystem' },
    description: `Check the text of a .harness file. Use this after you write or change a harness file.

It returns success true when the file has no errors. Warnings do not make it fail. Each error and warning has a message, a line number and a path to the field.

${ORDER_OF_USE}`,
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The full text of the .harness file.' } },
      required: ['text'],
    },
    handler: async (params) => {
      const args = readArgs(ValidateArgs, params);
      if (!args.ok) return failure(args.error);
      const { errors, warnings } = parseHarness(args.value.text);
      return {
        success: errors.length === 0,
        message: `${errors.length} error(s) and ${warnings.length} warning(s).`,
        data: { errors, warnings },
      };
    },
  },

  {
    name: 'list_templates',
    access: { kind: 'filesystem' },
    description: `List the 4 starter templates for a new .harness file. Each item has a name, a label, a short description and the full text. Use this when the user has no harness file yet and wants a place to start.`,
    inputSchema: { type: 'object', properties: {} },
    handler: async () => ({
      success: true,
      message: `${TEMPLATES.length} templates.`,
      data: TEMPLATES.map(({ name, label, description, text }) => ({ name, label, description, text })),
    }),
  },

  {
    name: 'import_candidates',
    access: { kind: 'filesystem' },
    description: `Find rules in files the user already has. Pass the path and the text of each file. This tool does not read files.

- A path that ends in settings.json gives exact rules from its permission lists.
- The name of a known hook file (model-gate-git.py, pretool-plan-gate.sh) gives its ready rule. The text may be empty.
- A .md path gives candidates: lines that hold never, always, must, only or "do not".

It returns rules, candidates and unsupported. unsupported lists each thing that could not be read, and says why.

${ORDER_OF_USE}`,
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          description: 'The files to read. Each has a full path and its text.',
          items: {
            type: 'object',
            properties: { path: { type: 'string' }, text: { type: 'string' } },
            required: ['path', 'text'],
          },
        },
      },
      required: ['files'],
    },
    handler: async (params) => {
      const args = readArgs(ImportArgs, params);
      if (!args.ok) return failure(args.error);
      const data = sortFiles(args.value.files);
      return {
        success: true,
        message: `${data.rules.length} rule(s), ${data.candidates.length} candidate(s), ${data.unsupported.length} not supported.`,
        data,
      };
    },
  },

  {
    name: 'add_imported_rules',
    access: { kind: 'filesystem' },
    description: `Add the rules the user picked to the text of a .harness file. It returns the new text and does not write a file. Comments and key order stay.

Pass the exact rules and the candidates from import_candidates. A candidate becomes a placeholder rule with an empty condition at strength log, so it never blocks anything until the user adds a condition. Pass only what the user ticked: never add a candidate the user did not tick.

If harnessText does not parse, the result is success false with the parse errors, and no new text.

${ORDER_OF_USE}`,
    inputSchema: {
      type: 'object',
      properties: {
        harnessText: { type: 'string', description: 'The full text of the .harness file to add to.' },
        rules: { type: 'array', description: 'Exact rules from import_candidates that the user ticked.' },
        candidates: { type: 'array', description: 'Candidates from import_candidates that the user ticked.' },
      },
      required: ['harnessText'],
    },
    handler: async (params) => {
      const args = readArgs(AddArgs, params);
      if (!args.ok) return failure(args.error);
      const { harnessText, rules = [], candidates = [] } = args.value;
      // Check the parse errors first: `addImportedRules` reads the document and must
      // never see one that does not parse.
      const { doc, errors, warnings } = parseHarness(harnessText);
      if (errors.length > 0) return failure('harnessText does not parse.', { errors, warnings });
      try {
        const text = serializeHarness(addImportedRules(doc, { rules, candidates }));
        return { success: true, message: `Added ${rules.length + candidates.length} rule(s).`, data: { text } };
      } catch (error) {
        return failure(`Could not add the rules: ${(error as Error).message}`);
      }
    },
  },
];
