/**
 * The `super_loop_progress_update` tool. An agent calls it at the end of each
 * Super Loop iteration to hand its state to the next one.
 *
 * Only a session that runs an iteration right now sees the tool. In February 2026
 * the tool had its own MCP server, every session got it, and the server was turned
 * off for that reason.
 */

import type { SuperProgressFile } from "../../../shared/types/superLoop";
import { validateProxyArguments } from "../mcpToolProxy";

export const SUPER_LOOP_PROGRESS_TOOL_NAME = "super_loop_progress_update";

type SaveProgress = (progress: SuperProgressFile) => Promise<void>;

/** Sessions that run an iteration now, with the function that saves their progress. */
const activeSessions = new Map<string, SaveProgress>();
const sessionsThatReported = new Set<string>();

/** Give a session the tool. Call this before its agent starts. */
export function registerSuperLoopSession(sessionId: string, saveProgress: SaveProgress): void {
  activeSessions.set(sessionId, saveProgress);
}

/** Take the tool away when the iteration ends. */
export function unregisterSuperLoopSession(sessionId: string): void {
  activeSessions.delete(sessionId);
}

/** Also true when the iteration has ended: the agent can no longer report, so do not remind it. */
export function wasProgressToolCalled(sessionId: string): boolean {
  return sessionsThatReported.has(sessionId) || !activeSessions.has(sessionId);
}

export function clearProgressToolCall(sessionId: string): void {
  sessionsThatReported.delete(sessionId);
}

export const superLoopProgressToolSchema = {
  name: SUPER_LOOP_PROGRESS_TOOL_NAME,
  description:
    "Report progress at the end of a Super Loop iteration. You MUST call this tool as the last thing you do in every Super Loop iteration. It records your learnings, phase transitions, completion signals, and blockers for the next iteration.",
  inputSchema: {
    type: "object" as const,
    properties: {
      phase: {
        type: "string",
        enum: ["planning", "building"],
        description: 'Current phase. Set to "building" after planning is complete.',
      },
      status: {
        type: "string",
        enum: ["running", "completed", "blocked"],
        description: 'Set to "running" if work remains, "completed" if done, "blocked" if stuck.',
      },
      completionSignal: {
        type: "boolean",
        description: "Set to true ONLY when the task is fully complete. This ends the Super Loop.",
      },
      learnings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            iteration: {
              type: "number",
              description: "The current iteration number.",
            },
            summary: {
              type: "string",
              description: "What you accomplished, key decisions, and anything the next iteration needs to know.",
            },
            filesChanged: {
              type: "array",
              items: { type: "string" },
              description: "Files you created or modified.",
            },
          },
          required: ["iteration", "summary", "filesChanged"],
        },
        description: "Append a learning entry for this iteration. Include all previous learnings too.",
      },
      blockers: {
        type: "array",
        items: { type: "string" },
        description: 'List of blockers preventing progress. Only set when status is "blocked".',
      },
      currentIteration: {
        type: "number",
        description: "The current iteration number.",
      },
    },
    required: ["phase", "status", "completionSignal", "learnings", "blockers", "currentIteration"],
  },
};

export function getSuperLoopProgressToolSchemas(sessionId: string | undefined) {
  return sessionId && activeSessions.has(sessionId) ? [superLoopProgressToolSchema] : [];
}

function reply(text: string, isError: boolean) {
  return { content: [{ type: "text", text }], isError };
}

export async function handleSuperLoopProgressUpdate(
  args: Record<string, unknown> | undefined,
  sessionId: string | undefined,
) {
  const saveProgress = sessionId ? activeSessions.get(sessionId) : undefined;
  if (!sessionId || !saveProgress) {
    return reply("Error: this session does not run a Super Loop iteration.", true);
  }

  const validation = validateProxyArguments(superLoopProgressToolSchema.inputSchema, args ?? {});
  if (!validation.valid) return reply(`Error: ${validation.errorMessage}`, true);

  const { phase, status, completionSignal, learnings, blockers, currentIteration } = args as unknown as SuperProgressFile;
  await saveProgress({ currentIteration, phase, status, completionSignal, learnings, blockers });
  sessionsThatReported.add(sessionId);
  return reply(`Progress updated successfully. Phase: ${phase}, Status: ${status}, Completion: ${completionSignal}`, false);
}
