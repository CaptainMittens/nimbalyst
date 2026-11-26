/**
 * The 4 starter templates for a new `.harness` file.
 *
 * Each template is a plain text file next to this one. Vite's `?raw` suffix loads
 * the file as a string. The `description` of each template comes from the file itself.
 */
import { parseHarness } from '../schema';
import soloBuild from './solo-build.harness?raw';
import leadAndChildren from './lead-and-children.harness?raw';
import readOnlyResearch from './read-only-research.harness?raw';
import untrustedRepo from './untrusted-repo.harness?raw';

/** One starter template, ready to show as a button and to write as a new file. */
export interface HarnessTemplate {
  /** The file stem, such as `solo-build`. */
  name: string;
  /** The button text, such as `Solo build`. */
  label: string;
  /** The `description` field of the template file. */
  description: string;
  /** The full text of the template file. */
  text: string;
}

/**
 * Builds one template entry and reads its description from the file text.
 *
 * Args:
 *     name::string
 *         The file stem.
 *     label::string
 *         The button text.
 *     text::string
 *         The full text of the template file.
 *
 * Returns:
 *     HarnessTemplate
 *         The entry, with `description` taken from the file.
 */
function makeTemplate(name: string, label: string, text: string): HarnessTemplate {
  return { name, label, description: parseHarness(text).harness?.description ?? '', text };
}

/** The templates in button order: solo-build, lead-and-children, read-only-research, untrusted-repo. */
export const TEMPLATES: HarnessTemplate[] = [
  makeTemplate('solo-build', 'Solo build', soloBuild),
  makeTemplate('lead-and-children', 'Lead and children', leadAndChildren),
  makeTemplate('read-only-research', 'Read-only research', readOnlyResearch),
  makeTemplate('untrusted-repo', 'Untrusted repo', untrustedRepo),
];
