// @vitest-environment node
import { expect, it } from 'vitest';
import { BeforeToolCondition, parseHarness } from '../schema.js';

const RULE = (cmd: string) => ['harness: demo', 'version: 1', 'rules:', '  - id: r1', '    when: before-tool', '    if:', `      command: '${cmd}'`, '    then: deny', '    strength: wall', '    reason: no', ''].join('\n');
it('gives an issue for extends with the text extends is not supported yet', () => {
  const r = parseHarness('harness: demo\nversion: 1\nextends: base.harness\n');
  expect(r.warnings.find((w) => w.path[0] === 'extends')).toMatchObject({ message: 'extends is not supported yet', line: 3 });
});
it('gives an error with its line number for a back-reference pattern', () => {
  const r = parseHarness(RULE('(a)\\1'));
  expect(r.errors[0]).toMatchObject({ line: 7, path: ['rules', 0, 'if', 'command'] });
});
it('parses a valid file', () => expect(parseHarness(RULE('^rm ')).harness?.rules?.[0].id).toBe('r1'));
it('exports BeforeToolCondition with a tool key', () => expect(Object.keys(BeforeToolCondition.shape)).toContain('tool'));
