/**
 * Stamps the harness stack onto a session.
 *
 * A session records which `.harness` files apply to it at the moment it is created,
 * forked or resumed. Later code reads this record (`metadata.harness`) to block tool
 * calls. The file text is copied at stamp time, so a later edit of a file on disk
 * does not change a session that already runs.
 *
 * This module only decides which files apply. `snapshotLayer`, `childStack` and
 * `forkStack` (in `harnessStack.ts`) read, check, order and copy the files.
 */
import type { CreateSessionPayload } from '../../adapters/sessionStore';
import { AISessionsRepository } from '../../../storage/repositories/AISessionsRepository';
import type { SessionData } from '../types';
import { childStack, forkStack, snapshotLayer } from './harnessStack';
import type { HarnessLayer, HarnessStack } from './harnessStack';
import { assertHarnessSupported } from './harnessProviderSupport';

/** What the stamp needs to know besides the session itself. */
export type StampContext = {
  /** The workspace folder of the session. */
  workspacePath: string;
  /** The path of the workspace default `.harness` file. Empty or missing means no default. */
  workspaceDefaultPath?: string;
  /** The session that creates this one. Its layers become `parent` layers. */
  creatorSessionId?: string;
  /** A `.harness` file that only this session uses. It becomes the last layer. */
  sessionLayerPath?: string;
  /** True for a session brought in from outside. An import is stamped and never refused. */
  isImport?: boolean;
  /** The id of the session this one is forked from. A fork copies that session's stack. */
  forkOf?: string;
};

/** The empty stack: no file applies. */
const EMPTY_STACK: HarnessStack = { layers: [] };

/**
 * Reads the stack that is already stored on a session's metadata.
 *
 * Args:
 *     metadata::Record<string, unknown> | undefined
 *         The metadata of a session.
 *
 * Returns:
 *     HarnessStack | null
 *         The stored stack, or null when the metadata holds no stack.
 */
function storedStack(metadata: Record<string, unknown> | undefined): HarnessStack | null {
  const harness = metadata?.harness as { layers?: unknown } | undefined;
  return harness && Array.isArray(harness.layers) ? (harness as HarnessStack) : null;
}

/**
 * Takes a copy of the workspace default file.
 *
 * Args:
 *     ctx::StampContext
 *         The stamp context. An empty or missing `workspaceDefaultPath` means no default.
 *
 * Returns:
 *     Promise<HarnessLayer | null>
 *         The workspace layer, or null when there is no default.
 *
 * Throws:
 *     Error
 *         With the message of `snapshotLayer` when the file is missing or broken.
 */
async function defaultLayer(ctx: StampContext): Promise<HarnessLayer | null> {
  if (!ctx.workspaceDefaultPath) return null;
  return snapshotLayer('workspace', ctx.workspaceDefaultPath);
}

/**
 * Builds the stack that holds only the current workspace default (or nothing).
 *
 * Args:
 *     ctx::StampContext
 *         The stamp context.
 *
 * Returns:
 *     Promise<HarnessStack>
 *         A stack with the workspace layer, or with no layers when there is no default.
 */
async function defaultOnlyStack(ctx: StampContext): Promise<HarnessStack> {
  const layer = await defaultLayer(ctx);
  return layer ? { layers: [layer] } : { layers: [] };
}

/**
 * Builds the stack of a forked session: a copy of the parent's stack. When the
 * parent is not found or holds no stack, the current workspace default applies.
 *
 * Args:
 *     parentId::string
 *         The id of the session that is forked.
 *     ctx::StampContext
 *         The stamp context.
 *
 * Returns:
 *     Promise<HarnessStack>
 *         The new stack.
 */
async function stackForFork(parentId: string, ctx: StampContext): Promise<HarnessStack> {
  const parent = await AISessionsRepository.get(parentId);
  const stored = storedStack(parent?.metadata);
  return stored ? forkStack(stored) : defaultOnlyStack(ctx);
}

/**
 * Builds the stack of a new session that is not a fork. With a creator session,
 * the creator's layers come first, then the workspace default, then the own layer.
 * Without a creator, the order is the workspace default, then the own layer.
 *
 * Args:
 *     ctx::StampContext
 *         The stamp context.
 *
 * Returns:
 *     Promise<HarnessStack>
 *         The new stack.
 */
async function stackForCreate(ctx: StampContext): Promise<HarnessStack> {
  let creatorStack: HarnessStack = EMPTY_STACK;
  if (ctx.creatorSessionId) {
    const creator = await AISessionsRepository.get(ctx.creatorSessionId);
    creatorStack = storedStack(creator?.metadata) ?? EMPTY_STACK;
  }
  const workspaceLayer = await defaultLayer(ctx);
  const ownLayer = ctx.sessionLayerPath ? await snapshotLayer('session', ctx.sessionLayerPath) : null;
  return childStack(creatorStack, workspaceLayer, ownLayer);
}

/**
 * Returns a copy of a create payload with `metadata.harness` set.
 * The stack is `{ layers: [] }` when no file applies. Other metadata keys stay.
 * The input payload does not change.
 *
 * Args:
 *     payload::CreateSessionPayload
 *         The payload for the new session.
 *     ctx::StampContext
 *         Which files apply. With `forkOf`, `creatorSessionId` and `sessionLayerPath` are ignored.
 *
 * Returns:
 *     Promise<CreateSessionPayload>
 *         A new payload with the stamped stack.
 *
 * Throws:
 *     Error
 *         With the message of `snapshotLayer` when a file is missing, broken or uses `extends`.
 *     HarnessUnsupportedError
 *         When the stack has layers, the provider has no harness adapter, and this is not an import.
 */
export async function stampHarnessMetadata(
  payload: CreateSessionPayload,
  ctx: StampContext,
): Promise<CreateSessionPayload> {
  const stack = ctx.forkOf ? await stackForFork(ctx.forkOf, ctx) : await stackForCreate(ctx);
  if (!ctx.isImport) assertHarnessSupported(payload.provider, stack);
  return { ...payload, metadata: { ...payload.metadata, harness: stack } };
}

/**
 * Gives the stack of a session that starts again (resume). A session that already
 * has a stored stack keeps it unchanged. A session with no stack gets the current
 * workspace default.
 *
 * Args:
 *     session::SessionData
 *         The stored session.
 *     ctx::StampContext
 *         The stamp context. Only `workspaceDefaultPath` is used.
 *
 * Returns:
 *     Promise<HarnessStack>
 *         The stack for this session.
 *
 * Throws:
 *     Error
 *         With the message of `snapshotLayer` when the default file is missing or broken.
 */
export async function resumeHarnessMetadata(session: SessionData, ctx: StampContext): Promise<HarnessStack> {
  return storedStack(session.metadata) ?? defaultOnlyStack(ctx);
}
