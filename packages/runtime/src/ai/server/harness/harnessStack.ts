/**
 * The harness layer stack.
 *
 * A session follows an ordered list of `.harness` files. This module holds one copy
 * ("snapshot") of each file's text, taken at the moment the session starts. A later
 * edit of the file on disk does not change a running session, because the session
 * keeps the snapshot.
 *
 * The first layer is the weakest and the last layer is the most specific.
 */
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { parseHarness } from '@nimbalyst/extension-sdk/harness';

/** One snapshot of a `.harness` file. */
export type HarnessLayer = {
  /** Where the layer came from: the workspace default, a parent session, or this session. */
  source: 'workspace' | 'parent' | 'session';
  /** The path of the file when the snapshot was taken. */
  path: string;
  /** The sha256 of `text`, as hex. Two layers with the same text have the same value. */
  sha256: string;
  /** The full text of the file when the snapshot was taken. */
  text: string;
  selection?: { mode: 'monitor' | 'enforce'; revision: string; ruleIds: string[]; role?: string };
};

/** The layers of one session, in order. */
export type HarnessStack = { layers: HarnessLayer[]; picker?: unknown };

/** Filter only explicit toolbar layers. An invalid snapshot must never become an empty allow. */
export function selectedHarness(layer: HarnessLayer, parsed: NonNullable<ReturnType<typeof parseHarness>['harness']>) {
  const selection = layer.selection;
  if (!selection) return parsed;
  const { role, ruleIds, mode } = selection;
  if (mode !== 'monitor' && mode !== 'enforce') throw new Error('Invalid harness mode.');
  if (role && !Object.hasOwn(parsed.roles ?? {}, role)) throw new Error('Unknown harness role.');
  const ids = new Set(ruleIds);
  const eligible = (parsed.rules ?? []).filter((rule) => rule.when === 'before-tool');
  if (eligible.some((rule) => rule.locked && !ids.has(rule.id)))
    throw new Error('Include every locked before-tool rule.');
  const rules = eligible.filter((rule) => ids.has(rule.id));
  if (
    !ids.size ||
    ids.size !== ruleIds.length ||
    rules.length !== ids.size ||
    new Set(rules.map((r) => r.id)).size !== ids.size
  )
    throw new Error('Select valid, unique before-tool rules.');
  for (const rule of rules) {
    if (rule.when !== 'before-tool') continue;
    const c = rule.if;
    if (c.phase || c.phase_before) throw new Error('Live checks have no phase. Remove phase-dependent rules.');
    if ((c.role || c.role_not) && !role) throw new Error('Choose a role for role-dependent rules.');
    if (!Object.keys(c).length) throw new Error('Live rules require a condition.');
  }
  return { ...parsed, rules };
}

/** The exact warning text that `parseHarness` gives for an `extends` key. */
const EXTENDS_WARNING = 'extends is not supported yet';

/** The sha256 of a text, as hex. */
function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Reads a `.harness` file, checks it, and keeps a copy of its text.
 *
 * Throws a plain Error when the file cannot be read, when it has an error (the
 * message names the path and the line of the first error), or when it uses
 * `extends`. It never returns an empty or half-checked layer.
 *
 * Args:
 *     source::HarnessLayer['source']
 *         Where the layer comes from.
 *     path::string
 *         The path of the `.harness` file.
 *
 * Returns:
 *     Promise<HarnessLayer>
 *         The snapshot of the file.
 */
export async function snapshotLayer(source: HarnessLayer['source'], path: string): Promise<HarnessLayer> {
  let text: string;
  try {
    text = await fs.readFile(path, 'utf8');
  } catch (error) {
    throw new Error(`Cannot read harness file ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { errors, warnings } = parseHarness(text);
  if (errors.length > 0) {
    // The line number from parseHarness counts from 1, the way a person reads a file.
    const first = errors[0];
    const where = first.line === null ? 'no line' : `line ${first.line}`;
    throw new Error(`Harness file ${path} has an error at ${where}: ${first.message}`);
  }
  if (warnings.some((warning) => warning.message === EXTENDS_WARNING)) {
    throw new Error(`Harness file ${path}: ${EXTENDS_WARNING}`);
  }
  return { source, path, sha256: sha256Of(text), text };
}

/**
 * Builds the stack of a child session: the parent layers first (marked `parent`),
 * then the workspace default when the stack does not hold it yet, then the child's own layer.
 *
 * Args:
 *     parent::HarnessStack
 *         The stack of the parent session. This value does not change.
 *     workspaceDefault::HarnessLayer | null
 *         The workspace default layer, or null when there is none.
 *     own::HarnessLayer | null
 *         The layer the child brings itself, or null when there is none.
 *
 * Returns:
 *     HarnessStack
 *         A new stack.
 */
export function childStack(
  parent: HarnessStack,
  workspaceDefault: HarnessLayer | null,
  own: HarnessLayer | null,
): HarnessStack {
  const layers: HarnessLayer[] = parent.layers.map((layer) => ({ ...layer, source: 'parent' as const }));
  if (workspaceDefault && !layers.some((layer) => !layer.selection && layer.sha256 === workspaceDefault.sha256)) {
    layers.push(workspaceDefault);
  }
  if (own) layers.push(own);
  return { layers };
}

/**
 * Copies a stack for a forked session. The copy keeps each layer as it is.
 *
 * Args:
 *     source::HarnessStack
 *         The stack to copy. This value does not change.
 *
 * Returns:
 *     HarnessStack
 *         A new stack with a new list of layers.
 */
export function forkStack(source: HarnessStack): HarnessStack {
  return { layers: source.layers.map((layer) => ({ ...layer })) };
}

/**
 * Gives one hash for a whole stack. It changes when any layer text changes, when
 * a layer is added or removed, and when the order changes.
 *
 * Args:
 *     stack::HarnessStack
 *         The stack to hash.
 *
 * Returns:
 *     string
 *         The sha256 of the layer hashes in order, as hex.
 */
export function stackHash(stack: HarnessStack): string {
  const hash = createHash('sha256');
  for (const layer of stack.layers) {
    hash.update(layer.sha256).update('\n');
    if (layer.selection) hash.update(JSON.stringify(layer.selection)).update('\n');
  }
  return hash.digest('hex');
}
