// @vitest-environment node
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { claudeCacheKey, claudeRowIdFor, createClaudeDetectionSource, type ClaudeDetectorOptions } from '../claudeModelDetector';

const mocks = vi.hoisted(() => ({ query: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mocks.query }));

const opts: ClaudeDetectorOptions = {
  provider: 'claude-code',
  cliPath: '/opt/claude/bin/claude',
  env: { PATH: '/usr/bin', HOME: '/home/someone' },
  authMethod: 'login',
};

const sdk = {
  close: vi.fn(),
  initializationResult: vi.fn(),
  supportedModels: vi.fn(),
  async *[Symbol.asyncIterator]() { /* idle: Claude Code sends no message */ },
};

const queryCall = () => mocks.query.mock.calls[0][0] as { prompt: AsyncIterable<unknown>; options: Options & { cwd: string } };
const detect = (options: ClaudeDetectorOptions = opts) => createClaudeDetectionSource(options).detect();
const after = <T>(ms: number, value: T) => new Promise<T>(resolve => { setTimeout(() => resolve(value), ms); });

/** Resolves once the detector has started its query, which is also when its timer is set. */
function queryStarted() {
  return new Promise<void>(resolve => { mocks.query.mockImplementationOnce(() => { resolve(); return sdk; }); });
}

beforeEach(() => {
  mocks.query.mockReturnValue(sdk);
  sdk.initializationResult.mockResolvedValue({ models: [] });
  sdk.supportedModels.mockResolvedValue([]);
});
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it('maps supportedModels rows and skips default', async () => {
  sdk.supportedModels.mockResolvedValue([
    { value: 'default', displayName: 'Default (recommended)', description: '' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: '', supportedEffortLevels: ['low', 'max'] },
    { value: 'claude-mythos-5-2', displayName: 'Mythos 5.2', description: '' },
  ]);
  expect(await detect()).toEqual([
    { rowId: 'claude-code:opus', model: 'opus', displayName: 'Opus 5.5', description: '', resolvedModel: 'claude-opus-5-5', effortLevels: ['low', 'max'] },
    { rowId: 'claude-code:claude-mythos-5-2', model: 'claude-mythos-5-2', displayName: 'Mythos 5.2', description: '' },
  ]);
});

it('leaves out a field that the SDK row does not carry, so a saved list reads back unchanged', async () => {
  sdk.supportedModels.mockResolvedValue([
    { value: 'claude-mythos-5-2', displayName: 'Mythos 5.2', description: '' },
    { value: 'claude-mythos-5-1', displayName: 'Mythos 5.1' },
  ]);
  const [withDescription, withoutDescription] = await detect();
  expect(withDescription).not.toHaveProperty('resolvedModel');
  expect(withDescription).not.toHaveProperty('effortLevels');
  expect(withoutDescription).not.toHaveProperty('description');
});

it('keeps resolvedModel only on an alias row, where it differs from the model', async () => {
  sdk.supportedModels.mockResolvedValue([
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: '' },
    { value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8', displayName: 'Opus 4.8', description: '' },
  ]);
  const [alias, fullId] = await detect();
  expect(alias).toHaveProperty('resolvedModel', 'claude-opus-5-5');
  expect(fullId).not.toHaveProperty('resolvedModel');
});

it('leaves no timer behind after an answer', async () => {
  vi.useFakeTimers();
  await detect();
  expect(vi.getTimerCount()).toBe(0);
});

it('skips a value that the app cannot use as a model id, and keeps the other rows', async () => {
  sdk.supportedModels.mockResolvedValue([
    { value: 'opus[1m]', displayName: 'Opus (1M context)', description: '' },
    { value: 'sonnet', displayName: 'Sonnet 5.5', description: '' },
  ]);
  expect((await detect()).map(record => record.rowId)).toEqual(['claude-code:sonnet']);
});

it('starts the query isolated, with the session binary and env, in a fresh folder that is gone afterwards', async () => {
  let folderExisted = false;
  sdk.initializationResult.mockImplementation(async () => {
    folderExisted = existsSync(queryCall().options.cwd);
    return { models: [] };
  });
  await detect();
  const { prompt, options } = queryCall();
  expect(options).toMatchObject({
    settingSources: [], strictMcpConfig: true, persistSession: false,
    pathToClaudeCodeExecutable: opts.cliPath, env: opts.env,
  });
  expect(folderExisted).toBe(true);
  expect(existsSync(options.cwd)).toBe(false);
  expect(sdk.close).toHaveBeenCalledOnce();
  // The prompt stream sent nothing, and the check ended it.
  await expect(prompt[Symbol.asyncIterator]().next()).resolves.toEqual({ value: undefined, done: true });
});

it('returns only after the Claude Code process has exited', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 123, stderr: new PassThrough(), kill: vi.fn(), exitCode: null, signalCode: null });
  mocks.spawn.mockReturnValue(child);
  const started = new Promise<AsyncIterable<unknown>>(resolve => {
    mocks.query.mockImplementation(({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Options }) => {
      options.spawnClaudeCodeProcess!({ command: 'claude', args: [], env: {}, signal: new AbortController().signal });
      resolve(prompt);
      return sdk;
    });
  });
  const settled = vi.fn();
  const detecting = detect().then(settled);
  // The prompt stream ends when the check starts to close the query.
  await (await started)[Symbol.asyncIterator]().next();
  expect(settled).not.toHaveBeenCalled();
  expect(sdk.close).not.toHaveBeenCalled();
  child.emit('exit', 0, null);
  await detecting;
  expect(sdk.close).toHaveBeenCalledOnce();
});

it('gives up at the timeout as check-failed, closes the query, and leaves no timer behind', async () => {
  vi.useFakeTimers();
  sdk.initializationResult.mockReturnValue(new Promise(() => { /* never answers */ }));
  const started = queryStarted();
  const outcome = expect(detect()).rejects.toMatchObject({
    name: 'ModelDetectionError', reason: 'check-failed', message: 'Claude Code did not answer within 20 seconds',
  });
  await started;
  await vi.advanceTimersByTimeAsync(19_999);
  expect(sdk.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await outcome;
  expect(sdk.close).toHaveBeenCalledOnce();
  expect(existsSync(queryCall().options.cwd)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('uses one timeout for the whole check, not one for each call', async () => {
  vi.useFakeTimers();
  sdk.initializationResult.mockImplementation(() => after(3_000, { models: [] }));
  sdk.supportedModels.mockImplementation(() => after(3_000, []));
  const started = queryStarted();
  const outcome = expect(detect({ ...opts, timeoutMs: 5_000 })).rejects.toMatchObject({
    reason: 'check-failed', message: 'Claude Code did not answer within 5 seconds',
  });
  await started;
  await vi.advanceTimersByTimeAsync(5_000);
  await outcome;
  expect(sdk.close).toHaveBeenCalledOnce();
});

it.each([
  ['Not logged in · Please run /login', 'needs-sign-in'],
  ['Invalid API key · Fix external API key', 'needs-sign-in'],
  ['Failed to authenticate. API Error: 401 {"error":{"type":"authentication_error"}}', 'needs-sign-in'],
  ['OAuth token has expired. Please obtain a new token or refresh your existing token.', 'needs-sign-in'],
  ['ENOENT: /tmp/401/login-cache.json', 'check-failed'],
  ['Claude Code process exited with code 1', 'check-failed'],
])('reports the error "%s" as %s, with its text, and still cleans up', async (text, reason) => {
  vi.useFakeTimers();
  sdk.initializationResult.mockRejectedValue(new Error(text));
  await expect(detect()).rejects.toMatchObject({ name: 'ModelDetectionError', reason, message: text });
  expect(sdk.close).toHaveBeenCalledOnce();
  expect(existsSync(queryCall().options.cwd)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('reports an error from supportedModels the same way', async () => {
  sdk.supportedModels.mockRejectedValue(new Error('Not logged in · Please run /login'));
  await expect(detect()).rejects.toMatchObject({ reason: 'needs-sign-in' });
});

// Claude Code answers start-up when nobody is signed in. It then lists only the aliases, and its account says `tokenSource: 'none'`.
// An API key in the environment gives the same `tokenSource` and adds `apiKeySource`. That user holds a credential and is not signed out.
const oneRow = [{ value: 'opus', displayName: 'Opus 5.5', description: '' }];

it('reports needs-sign-in when the first-party login is signed out, and still cleans up', async () => {
  sdk.initializationResult.mockResolvedValue({ models: oneRow, account: { tokenSource: 'none', apiProvider: 'firstParty' } });
  sdk.supportedModels.mockResolvedValue(oneRow);
  await expect(detect()).rejects.toMatchObject({ name: 'ModelDetectionError', reason: 'needs-sign-in', message: 'Claude Code is not signed in' });
  expect(sdk.close).toHaveBeenCalledOnce();
  expect(existsSync(queryCall().options.cwd)).toBe(false);
});

const noSignInCases: Array<[string, ClaudeDetectorOptions['authMethod'], Record<string, string> | undefined]> = [
  ['a signed-in account (no tokenSource key)', 'login', { subscriptionType: 'max', apiProvider: 'firstParty' }],
  ['a reply with no account (an older Claude Code)', 'login', undefined],
  ['an API key (the account fields of a signed-out login)', 'api-key', { tokenSource: 'none', apiProvider: 'firstParty' }],
  ['Bedrock', 'login', { tokenSource: 'none', apiProvider: 'bedrock' }],
  ['Vertex', 'login', { tokenSource: 'none', apiProvider: 'vertex' }],
  ['an API key in the environment, or a base URL with one (apiKeySource is set)', 'login', { tokenSource: 'none', apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' }],
  ['a base URL with an auth token (tokenSource names the token variable)', 'login', { tokenSource: 'ANTHROPIC_AUTH_TOKEN', apiProvider: 'firstParty' }],
];
it.each(noSignInCases)('returns the list, and no sign-in error, for %s', async (_name, authMethod, account) => {
  sdk.initializationResult.mockResolvedValue({ models: oneRow, account });
  sdk.supportedModels.mockResolvedValue(oneRow);
  expect((await detect({ ...opts, authMethod })).map(record => record.rowId)).toEqual(['claude-code:opus']);
});

it('removes its folder even when the query cannot start', async () => {
  mocks.query.mockImplementation(() => { throw new Error('cannot start'); });
  await expect(detect()).rejects.toMatchObject({ reason: 'check-failed', message: 'cannot start' });
  expect(existsSync(queryCall().options.cwd)).toBe(false);
});

// The 17 values that Claude Code 2.1.354 reported, plus the pin of an alias.
it.each([
  ['default', null],
  ['opus', 'claude-code:opus'],
  ['fable', 'claude-code:fable'],
  ['sonnet', 'claude-code:sonnet'],
  ['haiku', 'claude-code:haiku'],
  ['claude-fable-5-1', 'claude-code:fable-5-1'],
  ['claude-haiku-4-5-20251001', 'claude-code:haiku-4-5'],
  ['claude-sonnet-5', 'claude-code:sonnet-5'],
  ['claude-opus-5', 'claude-code:opus-5'],
  ['claude-fable-5', 'claude-code:fable-5'],
  ['claude-opus-4-8', 'claude-code:opus-4-8'],
  ['claude-opus-4-7', 'claude-code:opus-4-7'],
  ['claude-opus-4-6', 'claude-code:opus-4-6'],
  ['claude-mythos-5-2', 'claude-code:claude-mythos-5-2'],
  ['claude-mythos-5-1', 'claude-code:claude-mythos-5-1'],
  // The previous generation keeps its own row beside the alias.
  ['claude-opus-5-5', 'claude-code:opus-5-5'],
  ['claude-sonnet-5-5', 'claude-code:sonnet-5-5'],
  // The pin that the `opus` alias has today is not a fixed model: it stays a full id.
  ['claude-opus-5-6', 'claude-code:claude-opus-5-6'],
])('claudeRowIdFor(%s)', (value, id) => {
  expect(claudeRowIdFor('claude-code', value)).toBe(id);
});

it('claudeRowIdFor follows the provider', () => {
  expect(claudeRowIdFor('claude-code-cli', 'opus')).toBe('claude-code-cli:opus');
  expect(claudeRowIdFor('claude-code-cli', 'claude-mythos-5-2')).toBe('claude-code-cli:claude-mythos-5-2');
});

it('changes the cache key with the auth method and Bedrock, not with other env', () => {
  const key = claudeCacheKey(opts);
  expect(key).toBe('/opt/claude/bin/claude|login|first-party');
  expect(claudeCacheKey({ ...opts, authMethod: 'api-key' })).toBe('/opt/claude/bin/claude|api-key|first-party');
  expect(claudeCacheKey({ ...opts, env: { ...opts.env, CLAUDE_CODE_USE_BEDROCK: '1' } })).toBe('/opt/claude/bin/claude|login|bedrock');
  expect(claudeCacheKey({ ...opts, env: { ...opts.env, EDITOR: 'vim' } })).toBe(key);
});

it('keeps the API key out of the cache key', () => {
  const key = claudeCacheKey({ ...opts, authMethod: 'api-key', env: { ANTHROPIC_API_KEY: 'sk-ant-secret' } });
  expect(key).not.toContain('sk-ant-secret');
  expect(key).toBe(claudeCacheKey({ ...opts, authMethod: 'api-key', env: { ANTHROPIC_API_KEY: 'sk-ant-other' } }));
});

it.each([
  [{}, 'first-party'],
  [{ CLAUDE_CODE_USE_BEDROCK: 'true' }, 'bedrock'],
  [{ CLAUDE_CODE_USE_BEDROCK: '0' }, 'first-party'],
  [{ CLAUDE_CODE_USE_VERTEX: '1' }, 'vertex'],
  [{ CLAUDE_CODE_USE_FOUNDRY: '1' }, 'foundry'],
  [{ CLAUDE_CODE_USE_ANTHROPIC_AWS: '1' }, 'anthropic-aws'],
  [{ CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '1' }, 'anthropic-google-cloud'],
  [{ CLAUDE_CODE_USE_MANTLE: '1' }, 'mantle'],
  [{ CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_MANTLE: '1' }, 'bedrock+mantle'],
  [{ ANTHROPIC_BASE_URL: 'https://user:pass@gateway.example.com:8443/v1?token=secret' }, 'gateway:gateway.example.com:8443'],
  [{ ANTHROPIC_BASE_URL: 'not a url' }, 'gateway:'],
])('names the provider behind the env %j as %s', (env, provider) => {
  expect(claudeCacheKey({ ...opts, env })).toBe(`${opts.cliPath}|login|${provider}`);
});

it('is a detection source for its own provider, keyed by claudeCacheKey', async () => {
  const cli = { ...opts, provider: 'claude-code-cli' as const };
  const source = createClaudeDetectionSource(cli);
  expect(source.provider).toBe('claude-code-cli');
  expect(await source.getCacheKey()).toBe(claudeCacheKey(cli));
});
