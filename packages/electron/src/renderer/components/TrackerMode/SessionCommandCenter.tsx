import React, { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { activeWorkspacePathAtom, multiProjectModeAtom, openProjectsAtom } from '../../store/atoms/openProjects';
import { getFileName } from '../../utils/pathUtils';
import { CommandCenterInspector } from './CommandCenterInspector';
import { ScheduledHandoffs } from './ScheduledHandoffs';
import { WorkflowBuilder } from './WorkflowBuilder';
import { CommandCenterTasks, taskStatuses } from './CommandCenterTasks';
import { CommandCenterInbox } from './CommandCenterInbox';
import { CommandCenterRecap } from './CommandCenterRecap';
import { stytchAuthAtom } from '../../store/atoms/stytchAuth';
import { UsageLine, UsageSummary, UsageWindow, usageWindow, type SpendDays } from './CommandCenterUsage';
import {
  statuses,
  matchesStatus,
  taskRepresentatives,
  needsAttention,
  attentionCount,
  type TaskLink,
  type BoardSession,
  type Project,
} from './commandCenterSessions';
import { useLiveCommandCenter } from './useLiveCommandCenter';
import './SessionCommandCenter.css';

const views = [
  'Multi-board',
  'Since my last visit',
  'Work',
  'Workflows',
  'Needs me',
  'Agent workload',
  'Session Map',
  'Overview',
] as const;
type View = (typeof views)[number];

export function SessionCommandCenter({ onBack }: { onBack: () => void }) {
  const rail = useAtomValue(openProjectsAtom);
  const active = useAtomValue(activeWorkspacePathAtom);
  const multi = useAtomValue(multiProjectModeAtom);
  const auth = useAtomValue(stytchAuthAtom);
  const account = auth?.isAuthenticated ? auth.user?.user_id : auth === null ? undefined : null;
  const projects = useMemo(() => {
    const scope = new Map<string, Project>();
    if (multi) for (const project of rail) scope.set(project.path, project);
    if (active && !scope.has(active)) scope.set(active, { path: active, name: getFileName(active) || active });
    return Array.from(scope.values());
  }, [rail, active, multi]);
  // Changing the set of open projects invalidates even a pending inspector read.
  const scopeKey = JSON.stringify({ account, paths: projects.map((p) => p.path).sort() });
  return <Board key={scopeKey} account={account} projects={projects} onBack={onBack} />;
}

function Card({
  row,
  select,
  context = false,
  task,
}: {
  row: BoardSession;
  select: (key: string, taskKey?: string) => void;
  context?: boolean;
  task?: TaskLink;
}) {
  const wait = row.tasks.find((t) => t.waiting.length);
  const reason = task
    ? undefined
    : row.issues[0] ||
      row.tasks.find((t) => t.issues.length)?.issues[0] ||
      (wait && 'Waiting for ' + wait.waiting.join(', '));
  const title = task ? task.title + ' · ' + row.meta.title : row.meta.title;
  const state = task?.state ?? row.activity;
  return (
    <button
      type="button"
      className="cc-card"
      data-state={state}
      data-context={context}
      onClick={() => select(row.key, task?.key)}
      aria-label={[
        title,
        row.project.name,
        state,
        row.meta.controls?.queuePaused && 'queue paused',
        reason,
        context && 'context',
      ]
        .filter(Boolean)
        .join(', ')}
    >
      <span className="cc-state">
        {context ? 'Context · ' : ''}
        {state}
      </span>
      <strong>{task?.title ?? row.meta.title}</strong>
      {task && <small>{row.meta.title}</small>}
      {reason && <small className="cc-warning">{reason}</small>}
      <small>
        {row.project.name} · {row.meta.provider}
        {row.meta.phase && ' · ' + row.meta.phase}
      </small>
      {row.meta.controls?.queuePaused && <small className="cc-warning">Queue paused</small>}
      {!task && <UsageLine rows={[row]} compact />}
    </button>
  );
}

function Board({
  projects,
  onBack,
  account,
}: {
  projects: Project[];
  onBack: () => void;
  account?: string | null;
}) {
  const { snapshot, loading, refresh } = useLiveCommandCenter(projects);
  const [view, setView] = useState<View>('Multi-board');
  const [readyHandoffs, setReadyHandoffs] = useState(0);
  const schedules = React.useRef<HTMLDivElement>(null);
  const [project, setProject] = useState('');
  const [provider, setProvider] = useState('');
  const [status, setStatus] = useState('');
  const [days, setDays] = useState<SpendDays>(1);
  const [groupBy, setGroupBy] = useState('project');
  const [cards, setCards] = useState('session');
  const [taskFilter, setTaskFilter] = useState('');
  const [history, setHistory] = useState<{ key: string; taskKey?: string }[]>([]);
  const [removed, setRemoved] = useState(false);
  const rows = snapshot?.rows ?? [];
  const records = useMemo(() => new Map(rows.map((row) => [row.key, row])), [rows]);
  const focus = history[history.length - 1];
  const selected = focus && records.get(focus.key);
  useEffect(() => {
    if (!history.length) return;
    if (!selected) {
      setHistory([]);
      setRemoved(true);
    } else if (history.some(({ key }) => !records.has(key))) {
      setHistory(history.filter(({ key }) => records.has(key)));
    }
  }, [history, records, selected]);
  const select = (key: string, taskKey?: string) => {
    setRemoved(false);
    setHistory((previous) => [...previous, { key, taskKey }]);
  };
  const card = (row: BoardSession) => <Card key={row.key} row={row} select={select} />;
  const visible = rows.filter(
    (row) =>
      (!project || project === row.project.path) &&
      (!provider || row.meta.provider === provider) &&
      matchesStatus(row, status),
  );
  const pending = visible.filter(needsAttention);
  const representatives = taskRepresentatives(visible);
  const jobs = visible.filter(
    (r) =>
      r.activity !== 'Done' || needsAttention(r) || r.tasks.some((t) => !t.accepted && t.assignments.length > 1),
  );
  const attention = attentionCount(pending) + readyHandoffs;
  const partial =
    snapshot && (snapshot.failed.length > 0 || snapshot.partialSheets.length > 0 || !snapshot.runningKnown);
  const running = visible.filter((row) => row.activity === 'Running');
  const providers = Array.from(new Set(rows.map((r) => r.meta.provider))).sort();
  const show = (name: View) => view === name || view === 'Multi-board';
  const taskMode = show('Work') && cards === 'task';
  const reset = () => {
    setProject('');
    setProvider('');
    setStatus('');
    setTaskFilter('');
  };
  const groups = new Map<string, { name: string; rows: BoardSession[] }>();
  for (const row of visible) {
    const stream = groupBy === 'stream' || view === 'Overview';
    const combined = groupBy === 'none' && !stream;
    const key = combined ? 'all' : JSON.stringify([row.project.path, stream && row.stream?.id]);
    if (!groups.has(key))
      groups.set(key, {
        name: combined
          ? 'All matching sessions'
          : row.project.name + (stream ? ' / ' + (row.stream?.title || 'Independent sessions') : ''),
        rows: [],
      });
    groups.get(key)!.rows.push(row);
  }

  function sessionMap() {
    const matches = new Set(visible.map((s) => s.key));
    const connected = new Set<string>();
    const prerequisites = rows.flatMap((child) =>
      child.tasks.flatMap((task) =>
        (representatives.get(task.key)?.key ?? task.ownerKey) !== child.key
          ? []
          : task.prerequisites.flatMap((link) => {
              const parent = representatives.get(link.key) ?? records.get(link.ownerKey);
              if (!parent || (!matches.has(child.key) && !matches.has(parent.key))) return [];
              connected.add(child.key);
              connected.add(parent.key);
              return [
                <div className="cc-edge cc-required" key={JSON.stringify([link.key, task.key])}>
                  <Card task={link} row={parent} context={!matches.has(parent.key)} select={select} />
                  <span>Required before</span>
                  <Card task={task} row={child} context={!matches.has(child.key)} select={select} />
                </div>,
              ];
            }),
      ),
    );
    const edges = rows.flatMap((child) => {
      const parent = child.launcherKey && records.get(child.launcherKey);
      if (!parent || (!matches.has(child.key) && !matches.has(parent.key))) return [];
      connected.add(child.key);
      connected.add(parent.key);
      return [
        <div className="cc-edge" key={child.key}>
          <Card row={parent} context={!matches.has(parent.key)} select={select} />
          <span>Launched</span>
          <Card row={child} context={!matches.has(child.key)} select={select} />
        </div>,
      ];
    });
    const independent = visible.filter((row) => !connected.has(row.key));
    return (
      <section>
        <h2>Session Map</h2>
        <p>
          Task arrows show required work. Launch arrows show who started a session. Dimmed cards provide context
          and do not count toward totals.
        </p>
        {prerequisites.length > 0 && <h3>Task prerequisites</h3>}
        {prerequisites}
        {edges.length > 0 && <h3>Session launches</h3>}
        {edges}
        {independent.length > 0 && (
          <>
            <h3>No recorded connections</h3>
            <div className="cc-grid">{independent.map(card)}</div>
          </>
        )}
      </section>
    );
  }

  return (
    <div className="session-command-center select-text">
      <header className="cc-line">
        <div>
          <small>AI Command Center · Open projects in this window</small>
          <h1>{projects.find((p) => p.path === project)?.name || 'All projects'}</h1>
        </div>
        <div className="cc-line">
          {snapshot && (
            <small>
              {partial ? 'Partial data' : 'Live'} · {snapshot.updated.toLocaleTimeString()}
            </small>
          )}
          <button disabled={loading || !projects.length} onClick={refresh}>
            Refresh
          </button>
          <button onClick={onBack}>Back to Kanban</button>
        </div>
      </header>
      {!projects.length ? (
        <p>No open projects.</p>
      ) : !snapshot ? (
        <p role="status">Loading open projects…</p>
      ) : (
        <UsageWindow.Provider value={usageWindow(snapshot.updated.getTime(), days)}>
          {partial && (
            <p role="alert">
              {snapshot.partialSheets.length > 0 &&
                'Incomplete task data for ' + snapshot.partialSheets.map((p) => p.name).join(', ') + '. '}
              {snapshot.failed.length > 0 &&
                'Could not load ' +
                  snapshot.failed.map((p) => p.name).join(', ') +
                  '. Totals exclude unavailable projects. '}
              {!snapshot.runningKnown && 'Running status unavailable. '}Retrying automatically.
            </p>
          )}
          {removed && (
            <p role="status">
              The selected session is no longer available.{' '}
              <button onClick={() => setRemoved(false)}>Dismiss</button>
            </p>
          )}
          <div className="cc-stats">
            <div>
              Projects<strong>{new Set(visible.map((s) => s.project.path)).size}</strong>
            </div>
            <div>
              Sessions<strong>{visible.length}</strong>
            </div>
            <div>
              Running<strong>{snapshot.runningKnown ? running.length : 'Unknown'}</strong>
            </div>
            <div>
              Needs me<strong>{attention}</strong>
            </div>
          </div>
          <UsageSummary rows={visible} days={days} setDays={setDays} />
          <nav aria-label="Command Center views" className="cc-line">
            {views.map((name) => (
              <button key={name} aria-pressed={name === view} onClick={() => setView(name)}>
                {name}
                {name === 'Needs me' && ' · ' + attention}
              </button>
            ))}
          </nav>
          <div className="cc-line cc-filters">
            <label>
              Project
              <select value={project} onChange={(e) => setProject(e.target.value)}>
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option key={p.path} value={p.path} title={p.path}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Provider
              <select value={provider} onChange={(e) => setProvider(e.target.value)}>
                <option value="">All providers</option>
                {Array.from(new Set([...providers, ...(provider ? [provider] : [])])).map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
            <label>
              {taskMode ? 'Session status' : 'Status'}
              <select value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All sessions</option>
                {[...statuses, 'Waiting', 'Blocked', 'Queue paused'].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            {show('Work') && (
              <>
                <label>
                  Cards
                  <select value={cards} onChange={(e) => setCards(e.target.value)}>
                    <option value="session">Sessions</option>
                    <option value="task">Tasks</option>
                  </select>
                </label>
                {taskMode && (
                  <label>
                    Task status
                    <select value={taskFilter} onChange={(e) => setTaskFilter(e.target.value)}>
                      <option value="">All tasks</option>
                      {taskStatuses.map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </select>
                  </label>
                )}
                <label>
                  Group by
                  <select value={groupBy} onChange={(e) => setGroupBy(e.target.value)}>
                    <option value="project">Project</option>
                    <option value="stream">Workstream</option>
                    <option value="none">None</option>
                  </select>
                </label>
              </>
            )}
            {(project || provider || status || (taskMode && taskFilter)) && (
              <button onClick={reset}>Clear filters</button>
            )}
            <small role="status">
              {loading ? 'Refreshing…' : visible.length + ' of ' + rows.length + ' sessions'}
            </small>
          </div>
          <WorkflowBuilder
            active={view === 'Workflows'}
            visible={visible}
            records={records}
            select={select}
            refresh={refresh}
          />
          <div ref={schedules}>
            <ScheduledHandoffs
              onReady={setReadyHandoffs}
              records={records}
              inspect={select}
              expanded={view === 'Workflows'}
            />
          </div>
          {view === 'Workflows' ? null : view === 'Since my last visit' ? (
            account === undefined ? (
              <p role="status">Checking account…</p>
            ) : (
              <CommandCenterRecap
                key={JSON.stringify([project, provider, status])}
                account={account}
                snapshot={snapshot}
                visible={visible}
                select={select}
              />
            )
          ) : !visible.length ? (
            <p>
              {!rows.length ? 'No sessions loaded.' : 'No matching sessions. Clear filters to see all projects.'}
            </p>
          ) : (
            <>
              {(show('Work') || view === 'Overview') && (
                <details open className="cc-board">
                  <summary>{view === 'Overview' ? 'Overview' : 'Work'}</summary>
                  {taskMode && (
                    <p>
                      Drag a task or use Move to change its Planning stage. Task filters leave session totals and
                      usage unchanged.
                    </p>
                  )}
                  {Array.from(groups, ([key, group]) => (
                    <details open key={key} className="cc-group">
                      <summary>
                        {group.name} · {group.rows.length} {group.rows.length === 1 ? 'session' : 'sessions'} ·{' '}
                        {snapshot.runningKnown &&
                          group.rows.filter((r) => r.activity === 'Running').length + ' running · '}
                        {attentionCount(group.rows)} pending
                        <UsageLine rows={group.rows} />
                      </summary>
                      {view === 'Overview' ? (
                        <div className="cc-grid">{group.rows.map(card)}</div>
                      ) : taskMode ? (
                        <CommandCenterTasks
                          rows={group.rows}
                          representatives={representatives}
                          filter={taskFilter}
                          select={select}
                          refresh={refresh}
                        />
                      ) : (
                        <div className="cc-lanes">
                          {statuses.map((state) => {
                            const lane = group.rows.filter((r) => r.activity === state);
                            return (
                              lane.length > 0 && (
                                <div key={state}>
                                  <h3>
                                    {state} · {lane.length}
                                  </h3>
                                  {lane.map(card)}
                                </div>
                              )
                            );
                          })}
                        </div>
                      )}
                    </details>
                  ))}
                </details>
              )}
              {show('Needs me') && (
                <details open className="cc-board">
                  <summary>Needs me · {attention} pending</summary>
                  {readyHandoffs > 0 && (
                    <button
                      onClick={() => schedules.current?.querySelector<HTMLButtonElement>('.cc-primary')?.focus()}
                    >
                      Review scheduled handoffs across this window · {readyHandoffs}
                    </button>
                  )}
                  {(pending.length > 0 || !readyHandoffs) && <CommandCenterInbox rows={pending} select={select} />}
                </details>
              )}
              {show('Agent workload') && (
                <details open className="cc-board">
                  <summary>Agent workload</summary>
                  <p>
                    {jobs.length > 0
                      ? 'Open sessions by provider. Shared tasks appear under each assigned session and count once in Work.'
                      : 'No open assignments match these filters.'}
                  </p>
                  <div className="cc-lanes">
                    {providers.map((name) => {
                      const providerJobs = jobs.filter((r) => r.meta.provider === name);
                      return (
                        providerJobs.length > 0 && (
                          <div key={name}>
                            <h3>
                              {name} · {providerJobs.length} open
                            </h3>
                            {providerJobs.map((row) => (
                              <div className="cc-job" key={row.key}>
                                {card(row)}
                                {row.tasks
                                  .filter(
                                    (t) => !t.accepted && t.assignments.some((a) => a.key === row.key && a.label),
                                  )
                                  .map((task) => (
                                    <button
                                      key={task.key}
                                      className="cc-job-task"
                                      onClick={() => select(row.key, task.key)}
                                      aria-label={task.title + ' · ' + row.meta.title}
                                    >
                                      <small>
                                        {task.assignments.length > 1
                                          ? task.assignments[0].key === row.key
                                            ? 'Shared · Owner · '
                                            : 'Shared · Collaborator · '
                                          : ''}
                                        {task.state}
                                      </small>
                                      <span>{task.title}</span>
                                    </button>
                                  ))}
                              </div>
                            ))}
                          </div>
                        )
                      );
                    })}
                  </div>
                </details>
              )}
              {view === 'Session Map' && sessionMap()}
            </>
          )}
          {selected && (
            <CommandCenterInspector
              taskKey={focus.taskKey}
              refresh={refresh}
              row={selected}
              records={records}
              select={select}
              close={() => setHistory([])}
              back={history.length > 1 ? () => setHistory((h) => h.slice(0, -1)) : undefined}
            />
          )}
        </UsageWindow.Provider>
      )}
    </div>
  );
}
