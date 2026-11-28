// @vitest-environment node
/**
 * Test for the Node entry of the harness checker (`../node.ts`).
 *
 * It loads the two real wasm files from the installed packages and checks the shell
 * reader on one unsafe command and one plain command.
 */
import { describe, expect, it } from 'vitest';
import { findUnreadableShell } from '../index.js';
import { initShellParserFromPackages } from '../node.js';

describe('harness Node entry', () => {
  it('loads both wasm files from the packages', async () => {
    await initShellParserFromPackages();
    expect(findUnreadableShell('echo $(whoami)')).toEqual(expect.any(String));
    expect(findUnreadableShell('ls')).toBeNull();
  });
});
