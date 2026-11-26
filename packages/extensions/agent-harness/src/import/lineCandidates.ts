/**
 * Finds the lines of a markdown rules file that sound like a rule.
 *
 * A line is a candidate when it holds one of the words never, always, must, only or
 * "do not". The headings and the code fences are left out, because their text is not
 * a rule for the agent. The result is only a list of lines to show the user. A ticked
 * candidate later becomes a placeholder rule with no condition, so no program guesses
 * a condition from the text.
 *
 * The markdown is read by `remark-parse` through `unified`, and `unist-util-visit`
 * walks the tree. Only the keyword regex and the list marker strip are written by hand.
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { visit } from 'unist-util-visit';

/** One line of a markdown file that may be a rule. */
export interface Candidate {
  /** The file name and the line number joined with a colon, for example `rules/a.md:7`. */
  id: string;
  /** The file name that the caller gave. */
  file: string;
  /** The line number in the file. The first line is 1. */
  line: number;
  /** The text of the line, with a leading list marker or quote marker removed. */
  text: string;
  /** The rule word that matched, in lower case. */
  keyword: string;
}

/** The rule words. A line must hold one of them to be a candidate. */
const KEYWORD = /\b(never|always|must|only|do not)\b/i;

/**
 * The leading markers of a line: bullets (`-`, `*`, `+`), numbers (`1.`, `1)`), an
 * optional task box (`[ ]`, `[x]`) and quote marks (`>`). Stacked markers such as
 * `> - ` are removed together.
 */
const LIST_MARKER = /^(?:\s*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?|>\s?))+/;

/**
 * Finds the candidate rule lines in a markdown text.
 *
 * Args:
 *     markdown::string
 *         The text of the markdown file. Unix and Windows line endings both work.
 *     file::string
 *         The file name. It goes into the `file` and `id` of each candidate.
 *
 * Returns:
 *     Candidate[]
 *         One entry for each line that holds a rule word, in file order. Lines in a
 *         heading or a code block never appear.
 */
export function lineCandidates(markdown: string, file: string): Candidate[] {
  const tree = unified().use(remarkParse).parse(markdown);

  const skipped = new Set<number>();
  visit(tree, (node) => {
    if ((node.type === 'code' || node.type === 'heading') && node.position) {
      for (let line = node.position.start.line; line <= node.position.end.line; line++) {
        skipped.add(line);
      }
    }
  });

  const candidates: Candidate[] = [];
  markdown.split(/\r?\n/).forEach((source, index) => {
    const line = index + 1;
    if (skipped.has(line)) return;
    const text = source.replace(LIST_MARKER, '').trim();
    const match = KEYWORD.exec(text);
    if (!match) return;
    candidates.push({ id: `${file}:${line}`, file, line, text, keyword: match[0].toLowerCase() });
  });
  return candidates;
}
