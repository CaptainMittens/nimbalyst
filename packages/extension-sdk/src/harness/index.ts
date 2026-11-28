/**
 * The browser-safe entry of the harness checker.
 *
 * A harness is a small file of rules that says what an agent may and may not do. This entry
 * gathers everything a caller needs to read a harness file and to check one tool call against
 * its rules: the file reader and its schemas, the rule checker, and the shell reader that
 * spots Bash commands the checker cannot judge safely.
 *
 * Nothing here loads a Node-only module, so a browser bundle can import this file. The shell
 * reader needs two wasm files. A browser caller passes their URLs to `initShellParser`. A Node
 * caller uses `initShellParserFromPackages` from the `harness/node` entry instead.
 */
export { parseHarness, HarnessSchema, RuleSchema, BeforeToolCondition } from './schema.js';
export type { Harness, Rule, Issue, ParseResult } from './schema.js';
export { evaluateToolCall, splitCommandParts } from './evaluate.js';
export type { ToolCall, EvaluationContext, Evaluation } from './evaluate.js';
export { initShellParser, findUnreadableShell } from './unreadable.js';
export type { ShellParserPaths } from './unreadable.js';
