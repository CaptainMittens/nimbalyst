/**
 * Shapes that every provider's model detection shares: the list a tool reports,
 * the saved copy of it, the record of when each model first appeared, and the
 * status a source shows in Settings and in the picker.
 */

/** One model as a provider's own tool reports it. Providers build their picker rows from these. */
export interface DetectedModelRecord {
  /** Picker id, for example `claude-code:opus` or `openai:gpt-6`. */
  rowId: string;
  /** The tool's own id for the model. */
  model: string;
  displayName: string;
  description?: string;
  /** Claude alias rows only: the model id the alias points at now. */
  resolvedModel?: string;
  effortLevels?: string[];
  /** Codex rows only: the tool lists a fast service tier for the model. */
  supportsCodexFast?: boolean;
}

/** The last good list for one provider, as the store keeps it. */
export interface SavedModelList {
  version: 1;
  provider: string;
  cacheKey: string;
  refreshedAt: number;
  models: DetectedModelRecord[];
}

/** When each model first appeared for one provider. It lives apart from the saved list. */
export interface FirstSeenRecord {
  version: 1;
  provider: string;
  /** rowId to epoch ms. 0 means the id came with the silent first baseline. */
  firstSeen: Record<string, number>;
  /** Ids the user has picked, so their New tag stays cleared. */
  picked: string[];
  /** rowId to the last display name, for "No longer offered" rows. */
  names: Record<string, string>;
}

export type ModelSourceState =
  | 'up-to-date'
  | 'new-models'
  | 'saved-list'
  | 'built-in'
  | 'needs-sign-in'
  | 'cannot-reach'
  | 'check-failed';

export interface ModelSourceStatus {
  provider: string;
  state: ModelSourceState;
  origin: 'fresh' | 'saved' | 'built-in';
  /** A check is running now. */
  checking: boolean;
  /** When the last check or report ended, success or failure. Null before the first one in this run. */
  checkedAt: number | null;
  /** When the list in use was last confirmed by a check. Null while the built-in list is in use. */
  refreshedAt: number | null;
  /** Models in the detected list. 0 while the built-in list is in use. */
  modelCount: number;
  newModelIds: string[];
  /** The list in use is older than 24 h. */
  stale: boolean;
  /** The reason text of the last failed check. */
  message?: string;
}

export type ModelDetectionFailure = 'needs-sign-in' | 'cannot-reach' | 'check-failed';

/** What a source throws when a check fails for a reason that a user can understand. */
export class ModelDetectionError extends Error {
  constructor(
    readonly reason: ModelDetectionFailure,
    message: string
  ) {
    super(message);
    this.name = 'ModelDetectionError';
  }
}

export interface DetectionSource {
  provider: string;
  /**
   * Names the install and login that `detect()` reads. After a check, a saved
   * list under another key is not served.
   */
  getCacheKey(): string | Promise<string>;
  /** Throws `ModelDetectionError`. Any other error counts as `check-failed`. */
  detect(): Promise<DetectedModelRecord[]>;
}
