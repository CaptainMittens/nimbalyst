import React, { useEffect, useMemo, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { getProviderDisplayName } from '@nimbalyst/runtime/ai/modelLabels';
import { isAgentProvider, type AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import type { ModelSourceState, ModelSourceStatus } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import { useModelSourceStatuses } from '../../../hooks/useModelSourceStatuses';
import { modelCatalogChangeAtom } from '../../../store/atoms/modelCatalogAtoms';
import { settingAtom } from '../../../store/atoms/settingAtomFamily';
import { isOfferedProvider } from '../../../utils/chatProviderVisibility';
import { getRelativeTimeString } from '../../../utils/dateFormatting';
import { settingsRoutes } from '../../Settings/settingsRoutes';
import { createCoalescedReload } from '../../Settings/useProviderPageModelReload';
import { SettingsToggle } from '../SettingsToggle';
import { SMALL_BUTTON, ToneMark, describeSource } from './ModelSourceStatusStrip';
import { plural } from './storage/storageIpc';

/**
 * Settings > All models: where the model list of every provider comes from, how
 * many models it holds, and when it was last checked.
 *
 * The rows are the providers that are on and the extension agents that main lists,
 * the same data that the session picker reads. A status describes a row that
 * exists. A status alone never makes a row: main keeps the saved list of a
 * provider that the user turned off, or of an extension that the user removed.
 *
 * A Check button shows only where a check can run. Copilot has none. An extension
 * agent has one only while the registry says that it runs: after a restart it has a
 * saved list, and it gets a source only when it starts.
 */

type Group = 'Agents' | 'Chat';
const GROUPS: readonly Group[] = ['Agents', 'Chat'];

interface BuiltInSource {
  id: AIProviderType;
  /** How the app asks the provider, in plain words. */
  how: string;
  /** The call itself. It shows on a second line. */
  call: string;
  /** The settings page that the row opens. The default is the page with the id of the provider. */
  page?: string;
  /** False for a provider that has no check of its own. */
  canCheck?: false;
}

/**
 * Every built-in provider that can be on, in the order of the rows. The deprecated
 * `openai-codex-acp` is never on, so it has no row. A provider is in the Agents group
 * when `isAgentProvider` says that it is an agent, and in the Chat group when not.
 */
const BUILT_IN_SOURCES: readonly BuiltInSource[] = [
  { id: 'claude-code', how: 'Asks the Claude Code CLI', call: 'supportedModels()' },
  { id: 'claude-code-cli', how: 'Asks the Claude Code CLI', call: 'supportedModels()', page: 'claude-code' },
  { id: 'openai-codex', how: 'Asks the Codex app server', call: 'model/list' },
  { id: 'opencode', how: 'Asks the OpenCode server', call: 'providers' },
  // Copilot lists its models from the replies of its sessions. Nothing here can ask it.
  { id: 'copilot-cli', how: 'Asks the Copilot CLI when a session starts', call: 'session/new → models', canCheck: false },
  { id: 'grok-build', how: 'Asks the Grok CLI', call: 'grok models' },
  { id: 'cursor-agent', how: 'Asks the Cursor CLI', call: 'cursor-agent --list-models' },
  { id: 'antigravity-gemini-agent', how: 'Asks the Antigravity CLI', call: 'agy models' },
  { id: 'claude', how: 'Anthropic API', call: 'GET /v1/models' },
  { id: 'openai', how: 'OpenAI API, chat models only', call: 'GET /v1/models' },
  { id: 'lmstudio', how: 'Local server, loaded models', call: 'GET /v1/models' },
  { id: 'openai-compatible', how: 'Your server', call: 'GET /v1/models' },
];

interface SourceRow {
  id: string;
  group: Group;
  name: string;
  /** The name that the status wording gives to the tool. Only an extension agent sets it. */
  toolName?: string;
  how: string;
  call?: string;
  /** The settings page that the row opens. */
  page: string;
  /** The page can ask this source for its models. */
  canCheck: boolean;
}

/** What the page reads about which providers are on, and which extension agents run. */
interface ProviderList {
  /** `providers` of `ai:getModels`: which built-in providers are on, as main works it out. */
  enabled: Record<string, { enabled?: boolean }>;
  /** `providerLabels` of `ai:getModels`: the extension agents that main lists, by contribution id, with their labels. */
  extensionNames: Record<string, string>;
  /**
   * The registry status of each extension agent, by the same contribution id
   * (`agent-providers:list`). The status `active` means that the agent runs now.
   */
  agentStatus: Record<string, string>;
}

/** The name that the settings sidebar shows. The Claude Code CLI has no page of its own. */
const providerName = (id: string) =>
  settingsRoutes.find((route) => route.id === id)?.label ?? getProviderDisplayName(id);

function buildRows(list: ProviderList, statuses: Record<string, ModelSourceStatus>): SourceRow[] {
  const builtIn = BUILT_IN_SOURCES.filter((source) =>
    isOfferedProvider(source.id, list.enabled, list.extensionNames),
  ).map(
    (source): SourceRow => ({
      id: source.id,
      group: isAgentProvider(source.id) ? 'Agents' : 'Chat',
      name: providerName(source.id),
      how: source.how,
      call: source.call,
      page: source.page ?? source.id,
      canCheck: source.canCheck !== false,
    }),
  );
  const extensions = Object.entries(list.extensionNames)
    .sort(([, nameA], [, nameB]) => nameA.localeCompare(nameB))
    .map(([id, name]): SourceRow => {
      // An agent that lists its own models has a status. The others show the list of their manifest.
      const asksExtension = statuses[id] !== undefined;
      return {
        id,
        group: 'Agents',
        name,
        toolName: name,
        how: asksExtension ? 'Asks the extension' : "Read from the extension's manifest",
        page: id,
        // A check reaches an agent that runs now. After a restart an agent has a saved list and
        // no source until it starts, so a status alone does not make a check possible.
        canCheck: asksExtension && list.agentStatus[id] === 'active',
      };
    });
  return [...builtIn, ...extensions];
}

/** The states in which the user has to do something. */
const ATTENTION_STATES: ReadonlySet<ModelSourceState> = new Set(['needs-sign-in', 'cannot-reach', 'check-failed']);

const needsAttention = (status: ModelSourceStatus | undefined) =>
  status !== undefined && ATTENTION_STATES.has(status.state);

/** How many models each provider lists now. A model that the tool no longer lists does not count. */
function countListedModels(grouped: Record<string, Array<{ unavailable?: boolean }>>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(grouped).map(([provider, models]) => [
      provider,
      models.filter((model) => !model.unavailable).length,
    ]),
  );
}

/**
 * The models in the list that is in use, the built-in list included. A provider that
 * `ai:getAllModels` does not list (Copilot) falls back to the count of its status,
 * and has no count while that is zero.
 */
function modelCountOf(
  provider: string,
  counts: Record<string, number>,
  status: ModelSourceStatus | undefined,
): number | null {
  if (counts[provider] !== undefined) return counts[provider];
  return status !== undefined && status.modelCount > 0 ? status.modelCount : null;
}

/** The two maps of `ai:getModels` that say which providers are on. Undefined when the read fails. */
async function readOfferedProviders(): Promise<Pick<ProviderList, 'enabled' | 'extensionNames'> | undefined> {
  try {
    const reply = (await window.electronAPI.aiGetModels()) as {
      success?: boolean;
      providers?: Record<string, { enabled?: boolean }>;
      providerLabels?: Record<string, string>;
    };
    if (reply?.success) return { enabled: reply.providers ?? {}, extensionNames: reply.providerLabels ?? {} };
  } catch (error) {
    console.error('Failed to read which providers are on:', error);
  }
  return undefined;
}

/**
 * The registry status of each extension agent. The id is the contribution id: the key
 * that `ai:getModels` uses for `providerLabels`, and both lists leave out a denied
 * agent. Undefined when the read fails.
 */
async function readAgentStatuses(): Promise<Record<string, string> | undefined> {
  try {
    const reply = (await window.electronAPI.invoke('agent-providers:list')) as
      | { success?: boolean; data?: Array<{ id: string; status: string }> }
      | undefined;
    if (reply?.success && Array.isArray(reply.data)) {
      return Object.fromEntries(reply.data.map((agent) => [agent.id, agent.status]));
    }
  } catch (error) {
    console.error('Failed to read which extension agents run:', error);
  }
  return undefined;
}

function lastCheckText(row: SourceRow, status: ModelSourceStatus | undefined): string {
  const at = status?.checkedAt ?? status?.refreshedAt ?? null;
  if (at !== null) return getRelativeTimeString(at).toLowerCase();
  return row.canCheck ? 'never' : '—';
}

interface SourceTableRowProps {
  row: SourceRow;
  status: ModelSourceStatus | undefined;
  count: number | null;
  /** A check of this source runs: one that this page asked for, or one that main runs. */
  checking: boolean;
  /** This page waits for a check, so no other check starts. */
  busy: boolean;
  onOpen: (page: string) => void;
  onCheck: (provider: string) => void;
}

function SourceTableRow({ row, status, count, checking, busy, onOpen, onCheck }: SourceTableRowProps) {
  // The wording of the provider page. The line says what the state is. A source in
  // a problem state also says why, and which list is in use.
  const line = describeSource(row.id, status, checking, row.toolName);
  const problem = needsAttention(status) && line.tone !== 'checking';
  return (
    <tr data-testid={`all-models-row-${row.id}`} className="border-t border-[var(--nim-border)]">
      <td className="py-2.5 pr-3 align-top">
        <button
          type="button"
          className="p-0 border-0 bg-transparent text-left font-medium text-[var(--nim-text)] cursor-pointer hover:text-[var(--nim-primary)] hover:underline"
          onClick={() => onOpen(row.page)}
        >
          {row.name}
        </button>
      </td>
      <td className="py-2.5 pr-3 align-top text-[var(--nim-text-muted)]">
        {row.how}
        {row.call && <code className="block text-[11px] text-[var(--nim-code-text)]">{row.call}</code>}
      </td>
      <td data-testid="all-models-count" className="py-2.5 pr-3 align-top text-right tabular-nums">
        {count ?? '—'}
      </td>
      <td className="py-2.5 pr-3 align-top whitespace-nowrap text-[var(--nim-text-muted)]">
        {lastCheckText(row, status)}
      </td>
      <td className="py-2.5 pr-3 align-top">
        <div className="flex items-start gap-2">
          <span className="mt-1 flex h-3 w-3 shrink-0 items-center justify-center">
            <ToneMark tone={line.tone} />
          </span>
          <span className="min-w-0" aria-live="polite">
            <span className={line.tone === 'checking' ? '' : 'font-semibold'}>{line.lead}</span>
            {problem && line.rest}
            {problem && line.detail && (
              <span className="block text-[11px] text-[var(--nim-text-faint)] mt-0.5">{line.detail}</span>
            )}
          </span>
        </div>
      </td>
      <td className="py-2.5 align-top text-right">
        {row.canCheck && (
          <button
            type="button"
            className={SMALL_BUTTON}
            aria-label={`Check ${row.name} for models`}
            disabled={busy || checking}
            onClick={() => onCheck(row.id)}
          >
            Check
          </button>
        )}
      </td>
    </tr>
  );
}

export interface AllModelsPanelProps {
  /** Open another settings page, as a click in the sidebar does. */
  onNavigateToCategory?: (category: string) => void;
}

export function AllModelsPanel({ onNavigateToCategory }: AllModelsPanelProps) {
  const [autoCheck, setAutoCheck] = useAtom(settingAtom('ai.autoCheckModels'));
  const { statuses, loaded: statusesLoaded, reload: reloadStatuses } = useModelSourceStatuses();

  // Which providers are on, and which extension agents run. The page reads this when it
  // opens, and again after each check, so a provider that turns on while the page is open
  // gets its row. A read that fails keeps what the page shows. The first read that fails
  // leaves the page with no providers, and ends the wait for that read.
  const [providerList, setProviderList] = useState<ProviderList | null>(null);
  const [reloadProviders] = useState(() =>
    createCoalescedReload(async () => {
      const [offered, agentStatus] = await Promise.all([readOfferedProviders(), readAgentStatuses()]);
      setProviderList((last) => ({
        enabled: offered?.enabled ?? last?.enabled ?? {},
        extensionNames: offered?.extensionNames ?? last?.extensionNames ?? {},
        agentStatus: agentStatus ?? last?.agentStatus ?? {},
      }));
    }),
  );
  useEffect(() => {
    void reloadProviders();
  }, [reloadProviders]);

  // How many models each provider lists. One read runs at a time, so a slow read
  // never overwrites a newer one. The read takes what main holds and clears nothing
  // (`fresh: false`). A read with no argument would clear every cache and check every
  // provider again.
  const [counts, setCounts] = useState<Record<string, number> | null>(null);
  const [reloadCounts] = useState(() =>
    createCoalescedReload(async () => {
      let next: Record<string, number> | undefined;
      try {
        const reply = await window.electronAPI.aiGetAllModels({ fresh: false });
        if (reply?.success && reply.grouped) next = countListedModels(reply.grouped);
      } catch (error) {
        console.error('Failed to read the model counts:', error);
      }
      setCounts((last) => next ?? last ?? {});
    }),
  );
  const catalogChange = useAtomValue(modelCatalogChangeAtom);
  useEffect(() => {
    void reloadCounts();
  }, [reloadCounts, catalogChange]);

  // The click that runs now. `{}` is "Check all now". One check runs at a time.
  const [asking, setAsking] = useState<{ provider?: string } | null>(null);
  async function checkSources(provider?: string) {
    setAsking(provider === undefined ? {} : { provider });
    try {
      if (provider === undefined) await window.electronAPI.aiClearModelCache();
      else await window.electronAPI.aiClearModelCache({ provider });
    } catch (error) {
      console.error(`Failed to check ${provider ?? 'every source'} for models:`, error);
    } finally {
      // A cold read of the registry announces nothing, so read the counts, the statuses and
      // the providers again, whether the check worked or not. The line ends after them.
      await Promise.all([reloadCounts(), reloadStatuses(), reloadProviders()]);
      setAsking(null);
    }
  }

  const ready = providerList !== null && counts !== null && statusesLoaded;
  const rows = useMemo(
    () => (providerList ? buildRows(providerList, statuses) : []),
    [providerList, statuses],
  );
  const modelsFound = rows.reduce((sum, row) => sum + (modelCountOf(row.id, counts ?? {}, statuses[row.id]) ?? 0), 0);
  const needAttention = rows.filter((row) => needsAttention(statuses[row.id])).length;
  const summary = [
    plural(rows.length, 'source', 'sources'),
    `${plural(modelsFound, 'model', 'models')} found`,
    plural(needAttention, 'needs attention', 'need attention'),
  ].join(' · ');

  return (
    <div className="all-models-panel">
      <div className="provider-panel-header mb-6 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-2 text-[var(--nim-text)]">
          All models
        </h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">
          Each provider tells Nimbalyst which models it offers. This page shows where each list comes from and when it
          was last checked.
        </p>
      </div>

      <SettingsToggle
        variant="enable"
        testId="all-models-auto-check"
        name="Check for new models automatically"
        description="When Nimbalyst starts, and when a list is more than 1 hour old. Checks run in the background and never block a session."
        checked={autoCheck}
        onChange={setAutoCheck}
      />

      {!ready ? (
        <p className="text-sm text-[var(--nim-text-muted)] py-2">Reading the model sources…</p>
      ) : (
        <>
          <div className="flex items-center justify-between gap-4 mb-3">
            <span className="text-[13px] text-[var(--nim-text-muted)]" data-testid="all-models-summary">
              {summary}
            </span>
            <button
              type="button"
              className={SMALL_BUTTON}
              disabled={asking !== null}
              onClick={() => void checkSources()}
            >
              Check all now
            </button>
          </div>

          {rows.length === 0 ? (
            <p className="text-sm text-[var(--nim-text-muted)] py-2">No providers to show.</p>
          ) : (
            <table className="all-models-table w-full text-[13px] text-[var(--nim-text)] border-collapse">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-[var(--nim-text-faint)]">
                  <th scope="col" className="py-2 pr-3 font-medium">Provider</th>
                  <th scope="col" className="py-2 pr-3 font-medium">How it checks</th>
                  <th scope="col" className="py-2 pr-3 font-medium text-right">Models</th>
                  <th scope="col" className="py-2 pr-3 font-medium">Last check</th>
                  <th scope="col" className="py-2 pr-3 font-medium">Status</th>
                  <th scope="col" className="py-2 font-medium">
                    <span className="sr-only">Check</span>
                  </th>
                </tr>
              </thead>
              {GROUPS.map((group) => {
                const groupRows = rows.filter((row) => row.group === group);
                if (groupRows.length === 0) return null;
                return (
                  <tbody key={group} aria-label={group}>
                    <tr>
                      <th
                        scope="rowgroup"
                        colSpan={6}
                        className="pt-4 pb-1 text-left text-[11px] font-semibold uppercase tracking-wide text-[var(--nim-text-muted)]"
                      >
                        {group}
                      </th>
                    </tr>
                    {groupRows.map((row) => {
                      const status = statuses[row.id];
                      const asked =
                        asking !== null && (asking.provider === undefined ? row.canCheck : asking.provider === row.id);
                      return (
                        <SourceTableRow
                          key={row.id}
                          row={row}
                          status={status}
                          count={modelCountOf(row.id, counts ?? {}, status)}
                          checking={asked || Boolean(status?.checking)}
                          busy={asking !== null}
                          onOpen={(page) => onNavigateToCategory?.(page)}
                          onCheck={(provider) => void checkSources(provider)}
                        />
                      );
                    })}
                  </tbody>
                );
              })}
            </table>
          )}
          <p className="text-[11px] text-[var(--nim-text-faint)] leading-relaxed mt-3">
            Click a provider to open its page, where you turn single models on or off.
          </p>
        </>
      )}
    </div>
  );
}
