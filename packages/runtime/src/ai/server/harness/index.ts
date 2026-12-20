/**
 * The runtime's harness export (`@nimbalyst/runtime/ai/server/harness`).
 * Later tasks add their re-export line here.
 */
export { selectedHarness, snapshotLayer, childStack, forkStack, stackHash } from './harnessStack';
export type { HarnessLayer, HarnessStack } from './harnessStack';
export { HARNESS_SUPPORTED_PROVIDERS, assertHarnessSupported, HarnessUnsupportedError } from './harnessProviderSupport';
export { writeTargets, isProtectedTarget, bashTouchesProtected, mcpTouchesProtected } from './protectedTargets';
export { normalizeToolCall } from './normalizeToolCall';
export { stampHarnessMetadata, resumeHarnessMetadata, type StampContext } from './stampHarness';
export { getSessionHarness } from './getSessionHarness';
export { HarnessGate, setHarnessGate, getHarnessGate, decideWithGate, type HarnessInput, type HarnessDecision, type HarnessGateDeps } from './HarnessGate';
export { readOpenCodeSession } from './openCodeSessionReader';
export type { OpenCodeHarnessHost } from './openCodeHarnessHostTypes';
