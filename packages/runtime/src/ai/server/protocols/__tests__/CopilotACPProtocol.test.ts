// @vitest-environment node

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import type { ChildProcess } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CopilotACPProtocol, readCopilotModelOptions } from '../CopilotACPProtocol';

function mockAgentPath(): string {
  return fileURLToPath(new URL('./fixtures/mockCopilotAcpAgent.mjs', import.meta.url));
}

function childEnv(auditPath: string): Record<string, string | null> | undefined {
  return fs.readFileSync(auditPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((row) => row.method === 'process:env')?.params;
}

describe('CopilotACPProtocol', () => {
  it('never lets a shell API key reach the spawned agent, built env or fallback', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-acp-env-'));
    const builtAudit = path.join(tempDir, 'built.ndjson');
    const fallbackAudit = path.join(tempDir, 'fallback.ndjson');
    const saved = { openai: process.env.OPENAI_API_KEY, anthropic: process.env.ANTHROPIC_API_KEY };
    // The exact CLAUDE.md incident: unrelated keys sitting in the user's shell.
    process.env.OPENAI_API_KEY = 'sentinel-from-user-shell';
    process.env.ANTHROPIC_API_KEY = 'sentinel-from-user-shell';

    const withBuiltEnv = new CopilotACPProtocol();
    withBuiltEnv.setCommand(process.execPath, [mockAgentPath()]);
    withBuiltEnv.setProcessEnv({
      COPILOT_ACP_TEST_AUDIT_PATH: builtAudit,
      COPILOT_ACP_TEST_PASSTHROUGH: 'delivered',
      // Scrubbing must be the LAST step, so even a key handed in explicitly is
      // dropped rather than surviving as the authoritative value.
      XAI_API_KEY: 'sentinel-from-built-env',
    });

    // The provider returns null whenever it can load neither a shell env nor an
    // enhanced PATH; the protocol then falls back to `process.env`, which is
    // where an unscrubbed shell reaches the child.
    const withFallbackEnv = new CopilotACPProtocol();
    withFallbackEnv.setCommand(process.execPath, [mockAgentPath()]);
    process.env.COPILOT_ACP_TEST_AUDIT_PATH = fallbackAudit;

    try {
      await withBuiltEnv.createSession({ workspacePath: tempDir });
      await withFallbackEnv.createSession({ workspacePath: tempDir });

      // Observed inside the child, not in what the provider assembled: a test on
      // the sanitizing function's return value passes while the key still ships.
      expect(childEnv(builtAudit)).toEqual({
        OPENAI_API_KEY: null,
        ANTHROPIC_API_KEY: null,
        XAI_API_KEY: null,
        COPILOT_ACP_TEST_PASSTHROUGH: 'delivered',
      });
      expect(childEnv(fallbackAudit)).toMatchObject({
        OPENAI_API_KEY: null,
        ANTHROPIC_API_KEY: null,
      });
    } finally {
      withBuiltEnv.destroy();
      withFallbackEnv.destroy();
      delete process.env.COPILOT_ACP_TEST_AUDIT_PATH;
      process.env.OPENAI_API_KEY = saved.openai;
      process.env.ANTHROPIC_API_KEY = saved.anthropic;
      if (saved.openai === undefined) delete process.env.OPENAI_API_KEY;
      if (saved.anthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it('sends initialize again to the new process after the CLI exits', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-acp-restart-'));
    const methodLog = path.join(tempDir, 'methods.log');
    const protocol = new CopilotACPProtocol();
    protocol.setCommand(process.execPath, [mockAgentPath()]);
    protocol.setProcessEnv({ COPILOT_ACP_TEST_METHOD_LOG: methodLog });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await protocol.createSession({ workspacePath: tempDir });

      // The CLI exits between turns (crash, update, idle shutdown).
      const child = (protocol as unknown as { process: ChildProcess }).process;
      await new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill(); });

      await protocol.createSession({ workspacePath: tempDir });

      const byProcess = new Map<string, string[]>();
      for (const line of fs.readFileSync(methodLog, 'utf8').split('\n').filter(Boolean)) {
        const [pid, method] = line.split(' ');
        byProcess.set(pid, [...(byProcess.get(pid) ?? []), method]);
      }
      const [, secondProcess] = [...byProcess.values()];
      expect(secondProcess?.[0]).toBe('initialize');
    } finally {
      protocol.destroy();
      log.mockRestore();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it('rejects pending sessions on a mid-request exit and initializes the replacement once for concurrent callers', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-acp-pending-'));
    const methodLog = path.join(tempDir, 'methods.log');
    const protocol = new CopilotACPProtocol();
    protocol.setCommand(process.execPath, [mockAgentPath()]);
    const create = () => protocol.createSession({ workspacePath: tempDir });
    try {
      protocol.setProcessEnv({ COPILOT_ACP_TEST_EXIT_ON: 'session/new' });
      await expect(create()).rejects.toThrow('Copilot process exited');

      protocol.setProcessEnv({ COPILOT_ACP_TEST_METHOD_LOG: methodLog });
      await Promise.all([create(), create()]);
      await create();
      const methods = fs.readFileSync(methodLog, 'utf8').trim().split('\n').map(line => line.split(' ')[1]);
      expect(methods).toEqual(['initialize', 'session/new', 'session/new', 'session/new']);
    } finally {
      protocol.destroy();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15000);

  it('ends the prompt stream with an error when the child exits before replying', async () => {
    const protocol = new CopilotACPProtocol();
    protocol.setCommand(process.execPath, [mockAgentPath()]);
    protocol.setProcessEnv({ COPILOT_ACP_TEST_EXIT_ON: 'session/prompt' });
    try {
      const session = await protocol.createSession({ workspacePath: os.tmpdir() });
      const events = [];
      for await (const event of protocol.sendMessage(session, { content: 'hello' })) events.push(event);
      expect(events).toEqual([{ type: 'error', error: expect.stringContaining('Copilot process exited') }]);
    } finally {
      protocol.destroy();
    }
  }, 15000);

  it('stops logging about the child once destroy() has killed it', async () => {
    const protocol = new CopilotACPProtocol();
    protocol.setCommand(process.execPath, [mockAgentPath()]);
    await protocol.createSession({ workspacePath: os.tmpdir() });

    // destroy() returns before SIGTERM lands. Anything still listening for the
    // child's exit then fires after the caller has moved on; in a test file
    // that is after the file finished, which vitest reports as an unhandled
    // error when the worker is already closing its rpc.
    const child = (protocol as unknown as { process: ChildProcess }).process;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      protocol.destroy();
      await exited;
      expect(log.mock.calls.map((call) => call.join(' '))).not.toContainEqual(
        expect.stringContaining('[COPILOT-ACP] Process exited'),
      );
    } finally {
      log.mockRestore();
    }
  }, 15000);
});

// The two shapes in which Copilot's `session/new` and `session/load` replies list the models.
const MODEL_SELECT = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'gpt-6',
  options: [
    { value: 'gpt-6', name: 'GPT-6' },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  ],
};
const MODELS_FIELD = {
  currentModelId: 'gpt-6',
  availableModels: [
    { modelId: 'gpt-6', name: 'GPT-6' },
    { modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: 'Anthropic' },
  ],
};

describe('readCopilotModelOptions', () => {
  it('reads models from a configOptions model select', () => {
    expect(readCopilotModelOptions({ sessionId: 's1', configOptions: [MODEL_SELECT] })).toStrictEqual({
      configId: 'model',
      currentValue: 'gpt-6',
      models: [
        { value: 'gpt-6', name: 'GPT-6' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    });
  });

  it('falls back to the models field', () => {
    expect(readCopilotModelOptions({ sessionId: 's1', models: MODELS_FIELD })).toStrictEqual({
      configId: null,
      currentValue: 'gpt-6',
      models: [
        { value: 'gpt-6', name: 'GPT-6' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: 'Anthropic' },
      ],
    });
  });

  it('reads configOptions first when the reply carries both fields', () => {
    const reply = readCopilotModelOptions({ sessionId: 's1', configOptions: [MODEL_SELECT], models: MODELS_FIELD });

    expect(reply?.configId).toBe('model');
  });

  it('returns null when the reply has neither', () => {
    expect(readCopilotModelOptions({ sessionId: 's1' })).toBeNull();
  });

  it.each([
    ['no reply', undefined],
    ['a reply that is not an object', 'text'],
    ['an empty config list', { sessionId: 's1', configOptions: [] }],
    ['only a mode select', {
      sessionId: 's1',
      configOptions: [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'agent', options: [{ value: 'agent', name: 'Agent' }] }],
    }],
    ['a models field without a list', { sessionId: 's1', models: { currentModelId: 'gpt-6' } }],
  ])('returns null for %s', (_label, reply) => {
    expect(readCopilotModelOptions(reply)).toBeNull();
  });

  it('takes the select with category model first, then the select with id model', () => {
    const picker = { id: 'picker', name: 'Picker', category: 'model', type: 'select', currentValue: 'b', options: [{ value: 'b', name: 'B' }] };
    const byId = { id: 'model', name: 'Model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }] };

    expect(readCopilotModelOptions({ configOptions: [byId, picker] })?.configId).toBe('picker');
    expect(readCopilotModelOptions({ configOptions: [byId] })?.configId).toBe('model');
  });

  it('flattens grouped options, keeps descriptions, and lists a value once', () => {
    const grouped = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gpt-6',
      options: [
        { group: 'openai', name: 'OpenAI', options: [{ value: 'gpt-6', name: 'GPT-6', description: 'Fast' }] },
        {
          group: 'anthropic',
          name: 'Anthropic',
          options: [{ value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }, { value: 'gpt-6', name: 'GPT-6 again' }],
        },
      ],
    };

    expect(readCopilotModelOptions({ configOptions: [grouped] })?.models).toStrictEqual([
      { value: 'gpt-6', name: 'GPT-6', description: 'Fast' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ]);
  });

  it('ignores a config entry that is not a select', () => {
    const toggle = { id: 'model', name: 'Model', category: 'model', type: 'boolean', currentValue: true };

    expect(readCopilotModelOptions({ configOptions: [toggle], models: MODELS_FIELD })?.configId).toBeNull();
  });

  it('skips entries that are not usable options and never throws on a malformed reply', () => {
    const messy = {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: 42,
      options: [null, 'gpt-6', { name: 'no value' }, { value: 3 }, { value: '', name: 'empty' }, { value: 'gpt-6' }],
    };

    expect(readCopilotModelOptions({ configOptions: [null, 7, messy] })).toStrictEqual({
      configId: 'model',
      currentValue: null,
      models: [{ value: 'gpt-6', name: 'gpt-6' }],
    });
  });
});

describe('CopilotACPProtocol model pick', () => {
  type Internals = {
    ensureInitialized: () => Promise<void>;
    sendRequest: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  };
  const NEW_SESSION = { sessionId: 's1', configOptions: [MODEL_SELECT] };
  const OPUS = { workspacePath: '/work', model: 'copilot-cli:claude-opus-5-5' };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A protocol with no child process. Each request goes to `reply` (an Error is thrown); the test reads back what was sent. */
  function protocolWith(reply: (method: string, params: Record<string, unknown> | undefined) => unknown) {
    const protocol = new CopilotACPProtocol();
    const internals = protocol as unknown as Internals;
    vi.spyOn(internals, 'ensureInitialized').mockResolvedValue(undefined);
    const sendRequest = vi.spyOn(internals, 'sendRequest').mockImplementation(async (method, params) => {
      const answer = reply(method, params);
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const picks = () => sendRequest.mock.calls.filter(
      ([method]) => method === 'session/set_config_option' || method === 'session/set_model',
    );
    return { protocol, sendRequest, picks };
  }

  it('sends set_config_option for a picked model that the option lists', async () => {
    const { protocol, sendRequest, picks } = protocolWith((method) => (method === 'session/new' ? NEW_SESSION : {}));

    const session = await protocol.createSession(OPUS);

    expect(session.id).toBe('s1');
    expect(picks()).toEqual([
      ['session/set_config_option', { sessionId: 's1', configId: 'model', value: 'claude-opus-5-5' }],
    ]);
    // The pick is sent before the session returns, so before the first prompt.
    expect(sendRequest.mock.calls.map(([method]) => method)).toEqual(['session/new', 'session/set_config_option']);
  });

  it.each([
    ['the default row', 'copilot-cli:default'],
    ['the bare default', 'default'],
    ['an empty model', ''],
    ['no model', undefined],
    ['the model that the session already runs', 'copilot-cli:gpt-6'],
  ])('sends nothing for %s', async (_label, model) => {
    const { protocol, picks } = protocolWith((method) => (method === 'session/new' ? NEW_SESSION : {}));

    await protocol.createSession({ workspacePath: '/work', model });

    expect(picks()).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('sends set_model when the reply has only the models field', async () => {
    const { protocol, picks } = protocolWith((method) => (
      method === 'session/new' ? { sessionId: 's1', models: MODELS_FIELD } : {}
    ));

    await protocol.createSession(OPUS);

    expect(picks()).toEqual([['session/set_model', { sessionId: 's1', modelId: 'claude-opus-5-5' }]]);
  });

  it('warns and sends nothing for a model that the reply does not list', async () => {
    const { protocol, picks } = protocolWith((method) => (method === 'session/new' ? NEW_SESSION : {}));

    const session = await protocol.createSession({ workspacePath: '/work', model: 'copilot-cli:gpt-5' });

    expect(session.id).toBe('s1');
    expect(picks()).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('gpt-5'));
  });

  it('warns and goes on with the default model when the request fails, even when the error reads like a login failure', async () => {
    const { protocol, picks } = protocolWith((method) => (
      method === 'session/new' ? NEW_SESSION : new Error('Forbidden: this model is not enabled for your plan')
    ));

    // A pick that fails must never read as "Copilot is not logged in".
    const session = await protocol.createSession(OPUS);

    expect(session.id).toBe('s1');
    expect(picks()).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('claude-opus-5-5'), expect.any(Error));
  });

  it('applies the pick when a session is loaded again', async () => {
    const loadReply = { configOptions: [MODEL_SELECT] };
    const { protocol, picks } = protocolWith((method) => (method === 'session/load' ? loadReply : {}));

    const session = await protocol.resumeSession('s1', OPUS);

    expect(session.raw).toEqual({ result: loadReply });
    expect(picks()).toEqual([
      ['session/set_config_option', { sessionId: 's1', configId: 'model', value: 'claude-opus-5-5' }],
    ]);
  });

  it('gives up on a pick that Copilot does not answer within 10 seconds, warns once, and goes on', async () => {
    vi.useFakeTimers();
    try {
      const { protocol, picks } = protocolWith((method) => (method === 'session/new' ? NEW_SESSION : new Promise(() => undefined)));

      const creating = protocol.createSession(OPUS);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(await Promise.race([creating, Promise.resolve('waiting')])).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);

      // The session starts with the model that Copilot chose. It does not wait longer for the pick.
      expect(await Promise.race([creating, Promise.resolve('waiting')])).toMatchObject({ id: 's1' });
      expect(picks()).toHaveLength(1);
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('claude-opus-5-5'), expect.any(Error));
    } finally {
      vi.useRealTimers();
    }
  });

  describe('picking Copilot (default)', () => {
    const DEFAULT = { workspacePath: '/work', model: 'copilot-cli:default' };
    const switchTo = (model: string) => ({ workspacePath: '/work', model: `copilot-cli:${model}` });
    /** Copilot's normal answers: a list on `session/new`, "already loaded" on the next `session/load`, the new options for a pick. */
    const liveSession = (listReply: unknown = NEW_SESSION) => protocolWith((method, params) => {
      if (method === 'session/new') return listReply;
      if (method === 'session/load') return new Error('Session s1 is already loaded');
      return { configOptions: [{ ...MODEL_SELECT, currentValue: params?.value }] };
    });
    /** Each pick as the request method and the model that it names. */
    const picked = (picks: () => Array<[method: string, params?: Record<string, unknown>]>) =>
      picks().map(([method, params]) => [method, params?.value ?? params?.modelId]);

    it('sends the first model that the session reported, so a session that the user switched comes back to it', async () => {
      const { protocol, picks } = liveSession();

      await protocol.createSession(switchTo('claude-opus-5-5'));
      await protocol.resumeSession('s1', DEFAULT);

      // The reply to the first pick names Opus as the current model, but the first model stays gpt-6.
      expect(picked(picks)).toEqual([
        ['session/set_config_option', 'claude-opus-5-5'],
        ['session/set_config_option', 'gpt-6'],
      ]);

      // The session runs the default now, so a second default pick sends nothing.
      await protocol.resumeSession('s1', DEFAULT);
      expect(picks()).toHaveLength(2);
    });

    it('sends set_model with the first model when the reply has only the models field', async () => {
      const { protocol, picks } = protocolWith((method) => {
        if (method === 'session/new') return { sessionId: 's1', models: MODELS_FIELD };
        if (method === 'session/load') return new Error('Session s1 is already loaded');
        return {};
      });

      await protocol.createSession(switchTo('claude-opus-5-5'));
      await protocol.resumeSession('s1', DEFAULT);

      expect(picked(picks)).toEqual([
        ['session/set_model', 'claude-opus-5-5'],
        ['session/set_model', 'gpt-6'],
      ]);
    });
  });

  describe('what the protocol remembers of a session', () => {
    const alreadyLoaded = (method: string) => {
      if (method === 'session/new') return { sessionId: 's1', models: MODELS_FIELD };
      if (method === 'session/load') return new Error('Session s1 is already loaded');
      return {};
    };

    it('remembers the model that set_model switched to, so a repeat of the pick is not sent again', async () => {
      const { protocol, picks } = protocolWith(alreadyLoaded);

      await protocol.createSession(OPUS);
      await protocol.resumeSession('s1', OPUS);
      expect(picks()).toEqual([['session/set_model', { sessionId: 's1', modelId: 'claude-opus-5-5' }]]);

      // The memory says Opus, so a switch back to the first model is a real change and is sent.
      await protocol.resumeSession('s1', { workspacePath: '/work', model: 'copilot-cli:gpt-6' });
      expect(picks()).toEqual([
        ['session/set_model', { sessionId: 's1', modelId: 'claude-opus-5-5' }],
        ['session/set_model', { sessionId: 's1', modelId: 'gpt-6' }],
      ]);
    });

    it('forgets the models and the first model of every session when it is destroyed', async () => {
      let loadAnswer: unknown = new Error('Session s1 is already loaded');
      const { protocol, picks } = protocolWith((method) => {
        if (method === 'session/new') return NEW_SESSION;
        if (method === 'session/load') return loadAnswer;
        return {};
      });
      await protocol.createSession(OPUS);
      expect(picks()).toHaveLength(1);

      protocol.destroy();
      vi.mocked(console.warn).mockClear();

      // Nothing is known of the session now: the pick is not checked or sent, and the log says why.
      await protocol.resumeSession('s1', OPUS);
      expect(picks()).toHaveLength(1);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('claude-opus-5-5'));

      // A new Copilot process reports the session again, on Opus. Opus is its first model now,
      // so Copilot (default) has nothing to switch to. The old first model, gpt-6, is gone.
      loadAnswer = { configOptions: [{ ...MODEL_SELECT, currentValue: 'claude-opus-5-5' }] };
      await protocol.resumeSession('s1', { workspacePath: '/work', model: 'copilot-cli:default' });
      expect(picks()).toHaveLength(1);
    });
  });

  describe('a session that Copilot already holds in memory', () => {
    it.each([
      ['the new options', (value: unknown) => ({ configOptions: [{ ...MODEL_SELECT, currentValue: value }] })],
      ['an empty answer', () => ({})],
    ])('follows a model switch between turns when Copilot sends %s', async (_label, answerToPick) => {
      const { protocol, picks } = protocolWith((method, params) => {
        if (method === 'session/new') return NEW_SESSION;
        // The normal answer for the second turn of a session in one app run.
        if (method === 'session/load') return new Error('Session s1 is already loaded');
        return answerToPick(params?.value);
      });
      const turn = (model: string) => protocol.resumeSession('s1', { workspacePath: '/work', model });
      const picked = () => picks().map(([, params]) => params?.value);

      await protocol.createSession({ workspacePath: '/work', model: 'copilot-cli:gpt-6' });
      expect(picked()).toEqual([]);

      const second = await turn('copilot-cli:claude-opus-5-5');
      expect(second.raw).toEqual({ alreadyLoaded: true });
      expect(picked()).toEqual(['claude-opus-5-5']);

      // The session runs Opus now: a switch back must be sent, and a repeat must not.
      await turn('copilot-cli:gpt-6');
      await turn('copilot-cli:gpt-6');
      expect(picked()).toEqual(['claude-opus-5-5', 'gpt-6']);
    });

    it('sends nothing, and says so, when the session never reported a model list', async () => {
      const { protocol, picks } = protocolWith((method) => {
        if (method === 'session/new') return { sessionId: 's1' };
        if (method === 'session/load') return new Error('Session s1 is already loaded');
        return {};
      });

      await protocol.createSession(OPUS);
      vi.mocked(console.warn).mockClear();
      await protocol.resumeSession('s1', OPUS);

      expect(picks()).toEqual([]);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('claude-opus-5-5'));
    });
  });
});
