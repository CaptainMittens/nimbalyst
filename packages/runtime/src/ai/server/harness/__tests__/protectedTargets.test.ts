// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  bashTouchesProtected,
  isProtectedTarget,
  mcpTouchesProtected,
  writeTargets,
} from '../protectedTargets';

// Every file below lives in a throw-away folder. The home settings path is the one
// exception: it sits under the real home folder, but the test never creates or writes it.
let ROOT: string;
let STACK: string;
let HOOK: string;
let PLUGIN: string;
let LINK: string;
let SETTINGS: string;
let PROT: string[];
const REL_HOME_SETTINGS = `.nimbalyst-harness-protected-test-${process.pid}/settings.json`;

beforeAll(() => {
  ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'harness-protected-')));
  mkdirSync(join(ROOT, 'res'));
  STACK = join(ROOT, 'stack.harness');
  HOOK = join(ROOT, 'res', 'codex-shell-hook.cjs');
  PLUGIN = join(ROOT, 'res', 'opencode-harness-plugin.mjs');
  LINK = join(ROOT, 'link-to-stack');
  SETTINGS = join(ROOT, 'settings', 'workspace.json'); // the folder does not exist yet
  for (const file of [STACK, HOOK, PLUGIN]) writeFileSync(file, 'x');
  symlinkSync(STACK, LINK);
  PROT = [STACK, HOOK, PLUGIN, SETTINGS, join(homedir(), REL_HOME_SETTINGS)];
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

/** True when the tool call writes to any protected path. */
const hit = (tool: string, input: unknown, cwd = '/work'): boolean =>
  writeTargets({ tool, input, cwd }).some((t) => isProtectedTarget(t, PROT, process.platform));

describe('protected targets', () => {
  it.each([
    ['Write', () => ({ file_path: STACK })],
    ['Edit', () => ({ file_path: STACK })],
    ['MultiEdit', () => ({ file_path: '/w/a.ts', edits: [{ file_path: STACK }] })],
    ['NotebookEdit', () => ({ notebook_path: STACK })],
  ])('1-4 %s hits', (t, i) => expect(hit(t, i())).toBe(true));

  it.each(['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Update File: a.txt\n*** Move to: '])(
    '5-8 apply_patch header %s hits',
    (h) => expect(hit('apply_patch', { patchText: `*** Begin Patch\n${h}${STACK}\n*** End Patch` })).toBe(true),
  );

  it('9 a Bash command that names the path is denied', () =>
    expect(bashTouchesProtected(`python -c "print(open('${STACK}').read())"`, '/w', PROT)).toBe(true));
  it('10 an all read-only Bash command is allowed', () =>
    expect(bashTouchesProtected(`cat ${STACK} | head -n 3`, '/w', PROT)).toBe(false));
  it('11 git show --output is denied', () =>
    expect(bashTouchesProtected(`git show --output=${STACK} HEAD`, '/w', PROT)).toBe(true));
  it.each(['rg --pre rm x', 'rg --pre=rm x'])('11a %s names the harness file and is not read-only, so it is denied', (head) =>
    expect(bashTouchesProtected(`${head} ${STACK}`, '/w', PROT)).toBe(true));
  it('11b a plain rg that names the harness file is still read-only', () =>
    expect(bashTouchesProtected(`rg foo ${STACK}`, '/w', PROT)).toBe(false));
  it('11c darwin and win32 fold letter case for a protected path; linux does not', () => {
    const winPath = 'C:\\WS\\.HARNESS';
    expect(isProtectedTarget(winPath, ['C:\\ws\\.harness'], 'win32')).toBe(true);
    expect(isProtectedTarget(winPath, ['C:\\ws\\.harness'], 'linux')).toBe(false);
  });
  it('12 Read runs', () => expect(hit('Read', { file_path: STACK })).toBe(false));
  it('13 a symlink to a protected file hits', () => expect(hit('Write', { file_path: LINK })).toBe(true));
  it('14 darwin folds letter case; linux does not', () => {
    expect(isProtectedTarget(STACK.toUpperCase(), PROT, 'darwin')).toBe(true);
    expect(isProtectedTarget(STACK.toUpperCase(), PROT, 'linux')).toBe(false);
  });
  it('15 the Codex hook script hits', () => expect(hit('Write', { file_path: HOOK })).toBe(true));
  it('16 the OpenCode plugin file hits', () => expect(hit('Write', { file_path: PLUGIN })).toBe(true));
  it('17 Bash echo x > hook script hits', () =>
    expect(bashTouchesProtected(`echo x > ${HOOK}`, '/w', PROT)).toBe(true));
  it('18 writeTargets resolves a relative file_path against cwd', () =>
    expect(writeTargets({ tool: 'Write', input: { file_path: 'a.txt' }, cwd: '/work' })).toEqual(['/work/a.txt']));
  it('19 echo x > hook.cjs run in the hook folder hits', () =>
    expect(bashTouchesProtected('echo x > codex-shell-hook.cjs', dirname(HOOK), PROT)).toBe(true));
  it('20 python -c open(path,"w") hits', () =>
    expect(bashTouchesProtected(`python -c "open('${STACK}','w')"`, '/w', PROT)).toBe(true));
  it('21 mcp: a nested string value hits', () =>
    expect(mcpTouchesProtected({ a: [{ b: STACK }] }, '/w', PROT)).toBe(true));
  it('22 mcp: a relative value resolves through cwd', () =>
    expect(mcpTouchesProtected({ p: basename(STACK) }, dirname(STACK), PROT)).toBe(true));
  it('23 mcp: an unrelated string is false', () => expect(mcpTouchesProtected({ p: 'hello' }, '/w', PROT)).toBe(false));
  it('24 Review Focus 4: input null, undefined, a string, a number or an array gives [] and no throw', () => {
    for (const i of [null, undefined, 'x', 42, []]) expect(writeTargets({ tool: 'Write', input: i, cwd: '/w' })).toEqual([]);
  });
  it('25 Review Focus 3: ~ and $HOME name the home settings file', () => {
    expect(bashTouchesProtected(`echo x > ~/${REL_HOME_SETTINGS}`, '/w', PROT)).toBe(true);
    expect(bashTouchesProtected(`echo x > $HOME/${REL_HOME_SETTINGS}`, '/w', PROT)).toBe(true);
  });

  // Fix round 1: forms that the first version let through.
  it.each(['cj*', 'cj?', 'c[j]s'])('26-28 a glob word .%s names the hook script', (tail) =>
    expect(bashTouchesProtected(`echo x > ${dirname(HOOK)}/codex-shell-hook.${tail}`, '/w', PROT)).toBe(true));
  it('29 cd to the hook folder, then echo > the short name, hits', () =>
    expect(bashTouchesProtected(`cd ${dirname(HOOK)} && echo x > codex-shell-hook.cjs`, '/w', PROT)).toBe(true));
  it('30 cd then a read-only command on the protected file stays false', () => {
    expect(bashTouchesProtected('cd /elsewhere && cat codex-shell-hook.cjs', '/w', PROT)).toBe(false);
    expect(bashTouchesProtected(`cd ${dirname(HOOK)} && cat codex-shell-hook.cjs`, '/w', PROT)).toBe(false);
  });
  it('31 python with /./ inside the path hits', () =>
    expect(bashTouchesProtected(`python3 -c "open('${dirname(HOOK)}/./codex-shell-hook.cjs','w')"`, '/w', PROT)).toBe(true));
  it('32 python with // inside the path hits', () =>
    expect(bashTouchesProtected(`python3 -c "open('${dirname(HOOK)}//codex-shell-hook.cjs','w')"`, '/w', PROT)).toBe(true));
  it('33 mcp: a file:// URI hits', () =>
    expect(mcpTouchesProtected({ uri: pathToFileURL(HOOK).href }, '/w', PROT)).toBe(true));
  it('34 mcp: a command that holds the full path hits', () =>
    expect(mcpTouchesProtected({ command: `echo x > ${HOOK}` }, '/w', PROT)).toBe(true));
  it('35 mcp: a value with a leading space hits', () =>
    expect(mcpTouchesProtected({ p: ` ${STACK}` }, '/w', PROT)).toBe(true));
  it('36 mcp: an object nested 40 levels deep is denied', () => {
    let deep: unknown = { p: 'hello' };
    for (let i = 0; i < 40; i++) deep = { a: deep };
    expect(mcpTouchesProtected(deep, '/w', PROT)).toBe(true);
  });
  it('37 a write to another file in the hook folder stays false', () =>
    expect(bashTouchesProtected(`echo x > ${dirname(HOOK)}/other.txt`, '/w', PROT)).toBe(false));
  it('38 mcp: $HOME/ and ${HOME}/ in a value name the home settings file', () => {
    expect(mcpTouchesProtected({ p: `$HOME/${REL_HOME_SETTINGS}` }, '/w', PROT)).toBe(true);
    expect(mcpTouchesProtected({ p: `\${HOME}/${REL_HOME_SETTINGS}` }, '/w', PROT)).toBe(true);
  });
});
