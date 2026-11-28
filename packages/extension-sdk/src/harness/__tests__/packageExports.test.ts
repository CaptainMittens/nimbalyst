// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));

it('exports ./harness at dist/harness/index.js', () =>
  expect(pkg.exports['./harness']).toEqual({ types: './dist/harness/index.d.ts', import: './dist/harness/index.js' }));

it('exports ./harness/node at dist/harness/node.js', () =>
  expect(pkg.exports['./harness/node']).toEqual({ types: './dist/harness/node.d.ts', import: './dist/harness/node.js' }));

it('declares the 7 packages with the pinned versions', () => {
  expect(Object.keys(pkg.dependencies)).toEqual(expect.arrayContaining(['yaml', 'zod', 'minimatch', 'pathe', 're2js', 'web-tree-sitter', 'tree-sitter-bash']));
  expect([pkg.dependencies['re2js'], pkg.dependencies['web-tree-sitter'], pkg.dependencies['tree-sitter-bash']]).toEqual(['2.10.0', '0.27.2', '0.25.1']);
});
