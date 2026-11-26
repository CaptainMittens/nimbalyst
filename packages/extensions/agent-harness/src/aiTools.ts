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
 * Import chain: this file loads `import/knownHooks`, which builds its table of ready
 * rules on the first lookup, not at load. A broken template then fails one call with
 * `success: false`, and the rest of the extension still loads. The entry file
 * (`index.tsx`, a later task) must export `aiTools` from here. No editor panel file
 * imports this file.
 */
import type { ExtensionAITool } from '@nimbalyst/extension-sdk';
import { basename, dirname, extname } from 'pathe';
import { z } from 'zod';
import { addImportedRules } from './import/addImportedRules';
import { exactImport } from './import/exactImport';
import { knownHookRule } from './import/knownHooks';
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
}) satisfies z.ZodType<Candidate>;

/** The arguments of `add_imported_rules`: the file text, the exact rules (no tick needed) and the ticked candidates. */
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
  '3. Show the candidates to the user as checkboxes (in Nimbalyst, PromptForUserInput with multiSelect). The exact rules need no tick: add them all and tell the user which ones you add.',
  '4. Call add_imported_rules with all the exact rules and only the candidates the user ticked.',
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

/** The result object that a handler gives back. */
type ToolResult = Awaited<ReturnType<ExtensionAITool['handler']>>;

/**
 * Wraps a handler so that it never throws. A throw inside the handler becomes a
 * failed result with the message of the error.
 *
 * Args:
 *     run::(params: Record<string, unknown>) => ToolResult | Promise<ToolResult>
 *         The work of the handler.
 *
 * Returns:
 *     ExtensionAITool['handler']
 *         A handler that gives `success: false` and the message when `run` throws.
 */
function guarded(
  run: (params: Record<string, unknown>) => ToolResult | Promise<ToolResult>,
): ExtensionAITool['handler'] {
  return async (params) => {
    try {
      return await run(params);
    } catch (error) {
      return failure(`The tool failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

/**
 * Reads the user files and sorts what they hold. A file named `settings.json` or
 * `settings.local.json` (the name after the last slash) goes to `exactImport`. A hook name with a ready rule gives that rule. A `.md` path
 * (any letter case) goes to `lineCandidates`. Any other file goes to `unsupported`
 * with a reason. The lists grow with plain loops, because a spread into `push` fails
 * on a very large file.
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
    if (name === 'settings.json' || name === 'settings.local.json') {
      try {
        const result = exactImport(JSON.parse(text));
        for (const rule of result.rules) rules.push(rule);
        for (const line of result.unsupported) unsupported.push(line);
      } catch (error) {
        unsupported.push(`${path}: is not valid JSON (${(error as Error).message})`);
      }
      continue;
    }
    const hookRule = knownHookRule(name);
    if (hookRule) {
      rules.push(hookRule);
    } else if (extname(path).toLowerCase() === '.md') {
      for (const candidate of lineCandidates(text, path)) candidates.push(candidate);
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
 * `access: { kind: 'filesystem' }` and `scope: 'global'`, because none needs an open
 * editor. Without `scope: 'global'` the host makes a tool editor-scoped and adds a
 * required `filePath` argument.
 */
export const aiTools: ExtensionAITool[] = [
  {
    name: 'validate',
    scope: 'global' as const,
    access: { kind: 'filesystem' },
    description: `Check the text of a .harness file. Use this after you write or change a harness file.

It returns success true when the file has no errors. Warnings do not make it fail. Each error and warning has a message, a line number and a path to the field.

${ORDER_OF_USE}`,
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The full text of the .harness file.' } },
      required: ['text'],
    },
    /**
     * Checks the text of a harness file and lists its errors and warnings.
     *
     * Args:
     *     params::Record<string, unknown>
     *         The arguments of the call. `text` holds the full text of the file.
     *
     * Returns:
     *     Promise<ToolResult>
     *         `success: true` when the file has no errors, with `data.errors` and
     *         `data.warnings`. A bad argument or a failure gives `success: false`.
     */
    handler: guarded((params) => {
      const args = readArgs(ValidateArgs, params);
      if (!args.ok) return failure(args.error);
      const { errors, warnings } = parseHarness(args.value.text);
      return {
        success: errors.length === 0,
        message: `${errors.length} error(s) and ${warnings.length} warning(s).`,
        data: { errors, warnings },
      };
    }),
  },

  {
    name: 'list_templates',
    scope: 'global' as const,
    access: { kind: 'filesystem' },
    description: `List the 4 starter templates for a new .harness file. Each item has a name, a label, a short description and the full text. Use this when the user has no harness file yet and wants a place to start.`,
    inputSchema: { type: 'object', properties: {} },
    /**
     * Lists the starter templates.
     *
     * Args:
     *     (none)
     *         The tool takes no arguments.
     *
     * Returns:
     *     Promise<ToolResult>
     *         `success: true` and `data` with the name, label, description and full
     *         text of each template.
     */
    handler: guarded(() => ({
      success: true,
      message: `${TEMPLATES.length} templates.`,
      data: TEMPLATES.map(({ name, label, description, text }) => ({ name, label, description, text })),
    })),
  },

  {
    name: 'import_candidates',
    scope: 'global' as const,
    access: { kind: 'filesystem' },
    description: `Find rules in files the user already has. Pass the path and the text of each file. This tool does not read files.

- A file named settings.json or settings.local.json gives exact rules from its permission lists.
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
    /**
     * Finds rules and candidates in the files that the AI passes in.
     *
     * Args:
     *     params::Record<string, unknown>
     *         The arguments of the call. `files` is a list, and each item has a `path`
     *         and the `text` of that file.
     *
     * Returns:
     *     Promise<ToolResult>
     *         `success: true` and `data` with `rules`, `candidates` and `unsupported`.
     *         A bad argument, or a hook template that lacks its rule, gives
     *         `success: false` and a message.
     */
    handler: guarded((params) => {
      const args = readArgs(ImportArgs, params);
      if (!args.ok) return failure(args.error);
      const data = sortFiles(args.value.files);
      return {
        success: true,
        message: `${data.rules.length} rule(s), ${data.candidates.length} candidate(s), ${data.unsupported.length} not supported.`,
        data,
      };
    }),
  },

  {
    name: 'add_imported_rules',
    scope: 'global' as const,
    access: { kind: 'filesystem' },
    description: `Add the rules the user picked to the text of a .harness file. It returns the new text and does not write a file. Comments and key order stay.

Pass all the exact rules from import_candidates (from settings.json and from known hooks). They need no tick: each one is added as it is and keeps its own strength. Pass the candidates from import_candidates too, but only those the user ticked: never add a candidate the user did not tick. A candidate becomes a placeholder rule with an empty condition at strength log, so it never blocks anything until the user adds a condition.

If harnessText does not parse, the result is success false with the parse errors, and no new text.

The tool parses the new text too. If the new text has errors, the result is success false with the errors and the warnings, and no new text. A common cause: a rule names a role (for example lead or ship from the model-gate-git.py hook) that the file does not have. Add the missing roles to the file, or leave that exact rule out and tell the user why, and call again.

${ORDER_OF_USE}`,
    inputSchema: {
      type: 'object',
      properties: {
        harnessText: { type: 'string', description: 'The full text of the .harness file to add to.' },
        rules: {
          type: 'array',
          description: 'All the exact rules from import_candidates that you add. They need no tick from the user.',
          items: { type: 'object', description: 'One rule, exactly as import_candidates gave it.' },
        },
        candidates: {
          type: 'array',
          description: 'Only the candidates from import_candidates that the user ticked. Leave out every candidate the user did not tick.',
          items: {
            type: 'object',
            description: 'One candidate, exactly as import_candidates gave it.',
            properties: {
              id: { type: 'string', description: 'The file name and the line number, joined with a colon.' },
              file: { type: 'string', description: 'The file name of the candidate.' },
              line: { type: 'number', description: 'The line number in the file, a whole number. The first line is 1.' },
              text: { type: 'string', description: 'The text of the line.' },
              keyword: { type: 'string', description: 'The rule word that matched.' },
            },
            required: ['id', 'file', 'line', 'text', 'keyword'],
          },
        },
      },
      required: ['harnessText'],
    },
    /**
     * Adds the exact rules and the ticked candidates to the text of a harness file.
     *
     * Args:
     *     params::Record<string, unknown>
     *         The arguments of the call. `harnessText` is the full file text. `rules`
     *         holds the exact rules (no tick needed). `candidates` holds the candidates
     *         the user ticked. Each may be left out.
     *
     * Returns:
     *     Promise<ToolResult>
     *         `success: true` and `data.text`, the new file text. When `harnessText` does
     *         not parse, `success: false` with the parse errors and no new text. When the
     *         new text does not parse (for example a rule names a role that the file lacks),
     *         `success: false` with the errors and the warnings of the new text, and no text.
     */
    handler: guarded((params) => {
      const args = readArgs(AddArgs, params);
      if (!args.ok) return failure(args.error);
      const { harnessText, rules = [], candidates = [] } = args.value;
      // Check the parse errors first: `addImportedRules` reads the document and must
      // never see one that does not parse.
      const { doc, errors, warnings } = parseHarness(harnessText);
      if (errors.length > 0) return failure('harnessText does not parse.', { errors, warnings });
      try {
        const text = serializeHarness(addImportedRules(doc, { rules, candidates }));
        const checked = parseHarness(text);
        if (checked.errors.length > 0) {
          return failure(
            `The new text has ${checked.errors.length} error(s), so no text is returned. Add the missing roles or phases to the file, or leave out the rule that causes the error, and call again.`,
            { errors: checked.errors, warnings: checked.warnings },
          );
        }
        return { success: true, message: `Added ${rules.length + candidates.length} rule(s).`, data: { text } };
      } catch (error) {
        return failure(`Could not add the rules: ${(error as Error).message}`);
      }
    }),
  },
];
