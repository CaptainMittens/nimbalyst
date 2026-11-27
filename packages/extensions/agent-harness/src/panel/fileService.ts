/**
 * The file service of the Agent Harness panel.
 *
 * A panel host has no call that reads or writes a file at an absolute path. Its `files`
 * object only reaches the private data folder of the extension, and its shell (`exec`)
 * is not a safe way to write a file. The host gives `services.filesystem` to the
 * extension once, when it starts (`activate`). This module keeps that one object, so the
 * panel can read and write harness files at absolute paths built from
 * `host.workspacePath`, as `docs/EXTENSION_ARCHITECTURE.md` asks.
 */
import type { ExtensionFileSystemService } from '@nimbalyst/extension-sdk';

/**
 * The three file calls that the panel uses. `ExtensionFileSystemService` from the host
 * has more calls, and it fits this shape. A smaller shape lets a test pass a small fake.
 */
export type HarnessFileService = Pick<ExtensionFileSystemService, 'readFile' | 'writeFile' | 'fileExists'>;

/** The service that `activate` stored, or null before the extension starts and after it stops. */
let service: HarnessFileService | null = null;

/**
 * Stores the file service, or clears it.
 *
 * Args:
 *     next::HarnessFileService | null
 *         The service from the host (`context.services.filesystem`), or null when the
 *         extension stops.
 */
export function setFileService(next: HarnessFileService | null): void {
  service = next;
}

/**
 * Gives the stored file service to the panel.
 *
 * Returns:
 *     HarnessFileService
 *         The service that `activate` stored. The call throws an error with a plain
 *         message when the extension has not started, so a panel never writes into
 *         nothing.
 */
export function getFileService(): HarnessFileService {
  if (service === null) {
    throw new Error('The Agent Harness file service is not ready. Turn the extension off and on, then open the panel again.');
  }
  return service;
}
