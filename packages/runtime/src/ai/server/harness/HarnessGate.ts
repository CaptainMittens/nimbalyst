/**
 * The harness gate: the one place that decides whether an agent tool call is allowed.
 *
 * Every AI provider adapter (Claude Code, Codex, OpenCode) hands each tool call to
 * `decideWithGate`. The gate answers `deny`, `ask` or `no-decision`. It checks, in this order:
 * the stop flag, the layer stack, the built-in protections (the harness files, the hook files
 * and the extension-dev tools), and then the rules of each layer. A check that throws or runs
 * longer than 10,000 ms ends as a deny, so a broken gate never lets a call through.
 */
import {
  evaluateToolCall,
  findUnreadableShell,
  parseHarness,
  type Evaluation,
  type Harness,
} from '@nimbalyst/extension-sdk/harness';
import { SDK_NATIVE_TOOLS } from '../providers/claudeCode/toolPolicy';
import { MCP_EXTENSION_DEV } from '../services/mcpTopology';
import { selectedHarness, stackHash, type HarnessStack } from './harnessStack';
import { normalizeToolCall, OPENCODE_TOOL_TABLE } from './normalizeToolCall';
import { bashTouchesProtected, isRecord, isProtectedTarget, mcpTouchesProtected, writeTargets } from './protectedTargets';

/** One tool call that an adapter asks the gate about. */
export type HarnessInput = {
  sessionId: string;
  provider: string;
  toolName: string;
  toolInput: unknown;
  cwd: string;
  /**
   * True when the adapter knows the session started with a harness (it read the stored stack at
   * the start of the turn). When the stack cannot be read later, a harnessed session is denied and
   * any other session gets no decision. Left out when the adapter does not know.
   */
  harnessed?: boolean;
};

/** The answer of the gate. `no-decision` means the gate has nothing to say, so the normal flow goes on. */
export type HarnessDecision = { kind: 'deny' | 'ask'; ruleId: string; reason: string } | { kind: 'no-decision' };

/** What the gate needs from the app. Each part is a plain function, so a test can fake it. */
export type HarnessGateDeps = {
  /** Reads the layer stack of a session. */
  getStack(sessionId: string): Promise<HarnessStack>;
  /** Tells if the user stopped the session. */
  isStopped(sessionId: string): boolean;
  /** Called once when the stack of a session cannot be read. */
  onStackBroken(sessionId: string, reason: string): void;
  /** The files that are always protected (the hook scripts and the settings file). */
  getFixedProtectedPaths(): string[];
  /** The path of the workspace default harness file, or null. Read on every call. */
  getWorkspaceDefaultHarnessPath(sessionId: string): Promise<string | null>;
  /** Writes one warn or log line into the session transcript. */
  writeRow(sessionId: string, level: 'warn' | 'log', text: string): Promise<void>;
};

/**
 * The time one check may take, in milliseconds.
 *
 * A normal check ends in a few milliseconds. The limit is only for a check that hangs. It was
 * 2,000 ms, but a busy machine (a package build and a full test run in another worktree) made
 * the database reads of a normal check take longer than that. Every tool call of every
 * harnessed session was then denied, even a Read, for several minutes. 10,000 ms keeps a hung
 * check from stopping a session for long, and gives a slow machine room to answer. The Codex
 * hook script and the OpenCode plugin wait 15,000 ms for the answer, so they must stay above it.
 */
export const GATE_BUDGET_MS = 10_000;

/** The most sessions whose compiled stack the gate keeps. The oldest entry goes first. */
const MAX_CACHED_SESSIONS = 500;

/** The prefix of every tool of the extension-dev MCP server. */
const EXTENSION_DEV_PREFIX = `mcp__${MCP_EXTENSION_DEV}__`;

/**
 * Tools that run code or commands. They stay on the MCP string scan, even though the Claude
 * Code list names them as built in, because the scan is the safer check for a tool that runs
 * what its input says. `Mcp` forwards a call to any MCP tool.
 */
const KEEP_ON_STRING_SCAN: ReadonlySet<string> = new Set(['Monitor', 'REPL', 'Workflow', 'Mcp']);

/**
 * Built-in names that `SDK_NATIVE_TOOLS` does not list: older Claude Code tools and the Codex
 * `apply_patch` tool. Each one is a plain name, not an MCP tool.
 */
const EXTRA_BUILT_IN_TOOLS: readonly string[] = ['BashOutput', 'KillShell', 'SlashCommand', 'apply_patch'];

/**
 * The names of tools that are not MCP tools. It joins three lists: the Claude Code list
 * (`SDK_NATIVE_TOOLS`, the single source), the extra names above, and every rule name that the
 * OpenCode table maps to. A call to any other name goes through the MCP path check, because
 * OpenCode keeps the bare `server_tool` name of an MCP tool.
 */
const BUILT_IN_TOOLS: ReadonlySet<string> = new Set([
  ...SDK_NATIVE_TOOLS.filter((name) => !KEEP_ON_STRING_SCAN.has(name)),
  ...EXTRA_BUILT_IN_TOOLS,
  ...Object.values(OPENCODE_TOOL_TABLE).filter((name): name is string => name !== null),
]);

/** What the gate keeps for one session: the stack hash and the parsed layers (null = broken). */
type Compiled = { hash: string; harnesses: Harness[] | null };

/** The shorthand for a deny answer. */
function deny(ruleId: string, reason: string): HarnessDecision {
  return { kind: 'deny', ruleId, reason };
}

/** The shorthand for the "nothing to say" answer. */
const NO_DECISION: HarnessDecision = { kind: 'no-decision' };

/** Turns anything that was thrown into text. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The gate. One instance serves every session of the app. */
export class HarnessGate {
  private readonly compiled = new Map<string, Compiled>();
  /** The sessions that this gate saw with at least one layer. The oldest entry goes first. */
  private readonly seenHarnessed = new Set<string>();

  /**
   * Args:
   *     deps::HarnessGateDeps
   *         The app functions the gate reads and calls.
   */
  constructor(private readonly deps: HarnessGateDeps) {}

  /**
   * Tells if a session counts as harnessed: the adapter said so, or this gate saw the session
   * with at least one layer.
   *
   * Args:
   *     input::HarnessInput
   *         The tool call.
   *
   * Returns:
   *     boolean
   *         True when the session has a harness as far as the gate knows.
   */
  private isKnownHarnessed(input: HarnessInput): boolean {
    return input.harnessed === true || this.seenHarnessed.has(input.sessionId);
  }

  /** Remembers a session that has at least one layer. The set keeps the newest 500 sessions. */
  private rememberHarnessed(sessionId: string): void {
    this.seenHarnessed.delete(sessionId);
    this.seenHarnessed.add(sessionId);
    if (this.seenHarnessed.size > MAX_CACHED_SESSIONS) {
      const oldest = this.seenHarnessed.values().next().value;
      if (oldest !== undefined) this.seenHarnessed.delete(oldest);
    }
  }

  /**
   * Decides what to do with one tool call. It never throws. An error, or a check that takes
   * longer than 10,000 ms, gives deny `harness:error` for a session that has a harness. A session
   * with no known harness gets no-decision then, so its call goes on through the normal path.
   *
   * Args:
   *     input::HarnessInput
   *         The session, the provider, the tool name and input, and the working folder.
   *
   * Returns:
   *     Promise<HarnessDecision>
   *         `deny`, `ask` or `no-decision`.
   */
  async decide(input: HarnessInput): Promise<HarnessDecision> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The session may turn out harnessed while the check runs, so the timer asks at the end.
    const timeout = new Promise<HarnessDecision>((resolve) => {
      timer = setTimeout(
        () => resolve(this.isKnownHarnessed(input)
          ? deny(
            'harness:error',
            `The harness check took longer than ${GATE_BUDGET_MS} ms, so the harness denied the call. ` +
              'The machine may be busy. Try the call again.',
          )
          : NO_DECISION),
        GATE_BUDGET_MS,
      );
    });
    try {
      return await Promise.race([this.run(input), timeout]);
    } catch (error) {
      return this.isKnownHarnessed(input) ? deny('harness:error', `The harness check failed: ${messageOf(error)}`) : NO_DECISION;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The steps of one check, in the D1 order from the stop check on. */
  private async run(input: HarnessInput): Promise<HarnessDecision> {
    const { sessionId } = input;
    if (this.deps.isStopped(sessionId)) {
      return deny('harness:stopped', 'The user stopped this session. No tool call may run.');
    }
    const stack = await this.deps.getStack(sessionId);
    if (stack.layers.length === 0) return NO_DECISION;
    this.rememberHarnessed(sessionId);

    const call = normalizeToolCall(input.provider, input.toolName, input.toolInput, input.cwd);
    if (call === null) {
      return deny('harness:error', `The harness does not know the tool "${input.toolName}", so it denies the call.`);
    }
    const builtIn = await this.checkBuiltIn(sessionId, stack, call);
    if (builtIn !== null) return builtIn;
    return this.checkLayers(sessionId, stack, call);
  }

  /** Runs the checks that hold whatever the rules say. Gives null when none of them denies. */
  private async checkBuiltIn(
    sessionId: string,
    stack: HarnessStack,
    call: { tool: string; input: unknown; cwd: string },
  ): Promise<HarnessDecision | null> {
    const workspaceDefault = await this.deps.getWorkspaceDefaultHarnessPath(sessionId);
    const protectedPaths = [
      ...stack.layers.map((layer) => layer.path),
      ...(workspaceDefault ? [workspaceDefault] : []),
      ...this.deps.getFixedProtectedPaths(),
    ].filter((p) => p.length > 0);
    const protectedHit = deny('harness:protected', 'This file belongs to the harness. An agent may not change it.');

    const platform = process.platform;
    if (writeTargets(call).some((target) => isProtectedTarget(target, protectedPaths, platform))) return protectedHit;
    if (call.tool.startsWith(EXTENSION_DEV_PREFIX)) {
      return deny('harness:protected', 'The extension-dev tools can change the app while a harness is on.');
    }
    if (!BUILT_IN_TOOLS.has(call.tool) && mcpTouchesProtected(call.input, call.cwd, protectedPaths)) return protectedHit;
    if (call.tool !== 'Bash') return null;

    const command = isRecord(call.input) ? call.input.command : undefined;
    if (typeof command !== 'string') {
      return deny('harness:unreadable-command', 'The Bash call has no command text that the harness can read.');
    }
    if (bashTouchesProtected(command, call.cwd, protectedPaths)) return protectedHit;
    const unreadable = findUnreadableShell(command);
    return unreadable === null ? null : deny('harness:unreadable-command', unreadable);
  }

  /** Reads the rules of each layer. A deny beats an ask. A warn or log writes one row. */
  private async checkLayers(
    sessionId: string,
    stack: HarnessStack,
    call: { tool: string; input: unknown; cwd: string },
  ): Promise<HarnessDecision> {
    const harnesses = this.compile(sessionId, stack);
    if (harnesses === null) return deny('harness:error', 'The harness stack of this session has an error.');

    let ask: HarnessDecision | null = null;
    for (const [index, harness] of harnesses.entries()) {
      const selection = stack.layers[index].selection;
      const result = evaluateToolCall(harness, call, { workspaceRoot: call.cwd, role: selection?.role });
      if (selection?.mode === 'monitor') {
        if (result.ruleId)
          await this.deps.writeRow(
            sessionId,
            'log',
            `Harness monitor · ${result.ruleId} · ${result.decision} · ${call.tool}`,
          );
        continue;
      }
      const ruleId = result.ruleId ?? 'unknown';
      const reason = result.reason ?? '';
      if (result.decision === 'deny') return deny(ruleId, reason);
      if (result.decision === 'ask' && ask === null) ask = { kind: 'ask', ruleId, reason };
      await this.logIfNeeded(sessionId, result, ruleId, reason);
    }
    return ask ?? NO_DECISION;
  }

  /** Writes the transcript row of a warn or log result. */
  private async logIfNeeded(sessionId: string, result: Evaluation, ruleId: string, reason: string): Promise<void> {
    if (result.decision === 'warn' || result.decision === 'log') {
      await this.deps.writeRow(sessionId, result.decision, `Harness ${result.decision} ${ruleId}: ${reason}`);
    }
  }

  /**
   * Parses each layer of the stack once per session and stack hash. A stack that does not
   * parse calls `onStackBroken` once and stays broken until its hash changes.
   */
  private compile(sessionId: string, stack: HarnessStack): Harness[] | null {
    const hash = stackHash(stack);
    const cached = this.compiled.get(sessionId);
    if (cached && cached.hash === hash) return cached.harnesses;

    let harnesses: Harness[] | null = [];
    let brokenReason = '';
    for (const layer of stack.layers) {
      const parsed = parseHarness(layer.text);
      if (parsed.harness === null || parsed.errors.length > 0) {
        harnesses = null;
        brokenReason = `Harness file ${layer.path} has an error: ${parsed.errors[0]?.message ?? 'it is empty'}`;
        break;
      }
      try {
        harnesses.push(selectedHarness(layer, parsed.harness));
      } catch (error) {
        harnesses=null;
        brokenReason = String(error);
        break;
      }
    }
    this.compiled.delete(sessionId);
    this.compiled.set(sessionId, { hash, harnesses });
    if (this.compiled.size > MAX_CACHED_SESSIONS) {
      const oldest = this.compiled.keys().next().value;
      if (oldest !== undefined) this.compiled.delete(oldest);
    }
    if (harnesses === null) this.deps.onStackBroken(sessionId, brokenReason);
    return harnesses;
  }
}

/** The one gate of the app. Null until the app sets it. */
let currentGate: HarnessGate | null = null;

/**
 * Sets the gate that every adapter uses. Pass null to remove it.
 *
 * Args:
 *     gate::HarnessGate | null
 *         The gate, or null.
 */
export function setHarnessGate(gate: HarnessGate | null): void {
  currentGate = gate;
}

/**
 * Gives the gate that the app set.
 *
 * Returns:
 *     HarnessGate | null
 *         The gate, or null when none is set.
 */
export function getHarnessGate(): HarnessGate | null {
  return currentGate;
}

/**
 * The call every adapter makes. With a gate set, the gate decides. With no gate set, a
 * non-empty stack gives deny `harness:error` (a missing gate must not let a call run) and an
 * empty stack gives no-decision. A stack that cannot be read gives deny only when
 * `input.harnessed` is true, else no-decision.
 *
 * Args:
 *     input::HarnessInput
 *         The tool call.
 *     getStack::(sessionId: string) => Promise<HarnessStack>
 *         Reads the stack of a session. Used only when no gate is set.
 *
 * Returns:
 *     Promise<HarnessDecision>
 *         `deny`, `ask` or `no-decision`. It never throws.
 */
export async function decideWithGate(
  input: HarnessInput,
  getStack: (sessionId: string) => Promise<HarnessStack>,
): Promise<HarnessDecision> {
  const gate = getHarnessGate();
  if (gate !== null) return gate.decide(input);
  try {
    const stack = await getStack(input.sessionId);
    if (stack.layers.length === 0) return NO_DECISION;
    return deny('harness:error', 'The harness gate is not running, so the harness denies the call.');
  } catch (error) {
    if (input.harnessed !== true) return NO_DECISION;
    return deny('harness:error', `The harness stack could not be read: ${messageOf(error)}`);
  }
}
