/**
 * The sample rules file that the import tests share.
 *
 * It has 14 lines. Line 3 has no rule word. Line 5 is a heading with a rule word.
 * Line 7 is a real rule line. Lines 9 to 12 are a code fence, and line 10 inside it
 * holds a rule word. Line 14 is a list item and a real rule line. So a correct
 * `lineCandidates` returns exactly line 7 and line 14.
 *
 * Type::string
 *     The 14 lines joined with a newline. The 3 backtick characters are plain text here.
 */
export const PUSHING_MD: string = [
  '# Pushing rules',
  '',
  'Ask first before you push to `main`.',
  '',
  '## Never',
  '',
  'Never force-push, and never rewrite history on a shared branch.',
  '',
  '```bash',
  '# never run this',
  'git push --force',
  '```',
  '',
  '- Always run the tests before a push.',
].join('\n');
