// @vitest-environment node
import { createHash } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterAll, describe, expect, it } from 'vitest';
import { childStack, forkStack, snapshotLayer, stackHash } from '../harnessStack';
import type { HarnessLayer, HarnessStack } from '../harnessStack';

/** The smallest valid harness text (same shape the SDK tests use). */
const OK = 'harness: demo\nversion: 1\n';

/** A temp folder for the harness files these tests write. Removed after the run. */
const dir = mkdtempSync(join(tmpdir(), 'harness-stack-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Writes a file into the temp folder.
 *
 * Args:
 *     name::string
 *         The file name.
 *     text::string
 *         The text to write.
 *
 * Returns:
 *     string
 *         The full path of the new file.
 */
function file(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

/**
 * Builds a layer with a known sha256 value, so a test can tell layers apart.
 *
 * Args:
 *     source::HarnessLayer['source']
 *         Where the layer came from.
 *     tag::string
 *         A short word that makes the text, the path and the hash unique.
 *
 * Returns:
 *     HarnessLayer
 *         The layer.
 */
function layer(source: HarnessLayer['source'], tag: string): HarnessLayer {
  const text = `harness: ${tag}\nversion: 1\n`;
  return { source, path: `/x/${tag}.harness`, sha256: createHash('sha256').update(text).digest('hex'), text };
}

/** A stack of two layers, as a parent session would hold. */
const P: HarnessStack = { layers: [layer('workspace', 'one'), layer('session', 'two')] };
/** A workspace default layer that is not in `P`. */
const D = layer('workspace', 'default');
/** A layer that a child session brings itself. */
const O = layer('session', 'own');

const pkg = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../../../package.json'), 'utf8'),
) as { exports: Record<string, unknown> };

describe('harness layer stack', () => {
  it('1 snapshotLayer stores a sha256 that matches the text', async () => {
    const l = await snapshotLayer('workspace', file('a.harness', OK));
    expect(l.sha256).toBe(createHash('sha256').update(l.text).digest('hex'));
    expect(l.text).toBe(OK);
  });
  it('2 childStack puts the parent layers first, marked parent', () =>
    expect(childStack(P, null, null).layers.map((l) => l.source)).toEqual(['parent', 'parent']));
  it('3 childStack adds the workspace default when its hash is not in the stack', () =>
    expect(childStack(P, D, null).layers).toHaveLength(3));
  it('4 childStack skips the default when its hash is already there', () =>
    expect(childStack(P, P.layers[0], null).layers).toHaveLength(2));
  it('5 childStack puts the own layer last', () => expect(childStack(P, D, O).layers.at(-1)).toEqual(O));
  it('6 forkStack copies the source layers', () => {
    const f = forkStack(P);
    expect(f).toEqual(P);
    expect(f.layers).not.toBe(P.layers);
  });
  it('7 stackHash changes when one layer text changes', () =>
    expect(stackHash(P)).not.toBe(stackHash({ layers: [{ ...P.layers[0], text: 'x', sha256: 'y' }, P.layers[1]] })));
  it('8 runtime exports hold ./ai/server/harness', () =>
    expect(Object.keys(pkg.exports)).toContain('./ai/server/harness'));
  it('Review Focus 1: a missing file rejects with the path in the message', async () => {
    await expect(snapshotLayer('workspace', '/nope/x.harness')).rejects.toThrow('/nope/x.harness');
  });
  it('Review Focus 1: a YAML error rejects with the file and the line', async () => {
    await expect(snapshotLayer('session', file('bad.harness', 'harness: [\n'))).rejects.toThrow(
      /bad\.harness.*line \d+/s,
    );
  });
});
