import React, { useEffect, useMemo, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { workflowBuilderRequestAtom } from '../../store/atoms/commandCenterRequest';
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
import { projectInitials } from '../../../shared/projectAppearance';
import {
  statuses,
  matchesStatus,
  isWaiting,
  taskRepresentatives,
  needsAttention,
  attentionCount,
  type BoardSession,
  type Project,
} from './commandCenterSessions';
import { useLiveCommandCenter } from './useLiveCommandCenter';
import { Card, SessionCounts, ColumnHeaders, Overview, roleOf, SessionColumns, lanesFor } from './CommandCenterCards';
import { CommandCenterMap } from './CommandCenterMap';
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
  const [requestedProject, setRequestedProject] = useAtom(workflowBuilderRequestAtom);
  React.useLayoutEffect(() => {
    if (!requestedProject) return;
    if (!projects.some((p) => p.path === requestedProject)) {
      setRequestedProject(null);
      return;
    }
    setHistory([]);
    setRemoved(false);
    setProject(requestedProject);
    setView('Workflows');
  }, [requestedProject, projects, setRequestedProject]);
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
  const roles = Array.from(new Set(jobs.map(roleOf))).sort((a, b) => a.localeCompare(b));
  const attention = attentionCount(pending) + readyHandoffs;
  const partial =
    snapshot && (snapshot.failed.length > 0 || snapshot.partialSheets.length > 0 || !snapshot.runningKnown);
  const running = visible.filter((row) => row.activity === 'Running');
  const columns = lanesFor(visible);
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
    const stream = groupBy === 'stream' && view !== 'Overview';
    const combined = groupBy === 'none' && view !== 'Overview';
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
          {view !== 'Workflows' && (
            <>
              <UsageSummary rows={visible} days={days} setDays={setDays}>
                <div>
                  Projects<strong>{new Set(visible.map((s) => s.project.path)).size}</strong>
                  <small>In this view</small>
                </div>
                <div>
                  Sessions<strong>{visible.length}</strong>
                  <small>
                    {visible.filter(isWaiting).length} waiting ·{' '}
                    {visible.filter((r) => r.activity === 'Done').length} done
                  </small>
                </div>
                <div>
                  Running<strong>{snapshot.runningKnown ? running.length : 'Unknown'}</strong>
                  <small>
                    {snapshot.runningKnown
                      ? new Set(running.map(roleOf).filter((name) => name !== 'Unassigned')).size + ' active roles'
                      : 'Status unavailable'}
                  </small>
                </div>
                <div>
                  Needs me<strong>{attention}</strong>
                  <small>
                    {pending.filter((r) => r.issues.length).length} blocked ·{' '}
                    {attention - pending.filter((r) => r.issues.length).length} decisions
                  </small>
                </div>
              </UsageSummary>
            </>
          )}
          <nav aria-label="Command Center views" className="cc-line">
            {views.map((name) => (
              <button key={name} aria-pressed={name === view} onClick={() => setView(name)}>
                {name}
                {name === 'Needs me' && ' · ' + attention}
              </button>
            ))}
          </nav>
          {view !== 'Workflows' && (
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
                  {[
                    'Active work',
                    ...statuses,
                    'Waiting',
                    'Blocked',
                    'Queue paused',
                    'Approvals',
                    'Questions',
                  ].map((s) => (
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
          )}
          {view === 'Agent workload' && (
            <div className="cc-line">
              <button className="cc-primary" onClick={() => setView('Workflows')}>
                Build workflow
              </button>
              <small>Connect sessions, split work and preview handoffs.</small>
            </div>
          )}
          <WorkflowBuilder
            active={view === 'Workflows'}
            onStartBlank={
              requestedProject === project && view === 'Workflows' ? () => setRequestedProject(null) : undefined
            }
            projects={projects}
            project={project}
            records={records}
            saved={snapshot?.drafts ?? []}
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
                  {view !== 'Overview' && !taskMode && <ColumnHeaders rows={visible} columns={columns} />}
                  {Array.from(groups)
                    .sort(
                      ([, a], [, b]) => projects.indexOf(a.rows[0].project) - projects.indexOf(b.rows[0].project),
                    )
                    .map(([key, group], index) => (
                      <details
                        open={
                          index === 0 ||
                          view === 'Work' ||
                          visible.length <= 5 ||
                          !!project ||
                          groupBy === 'stream' ||
                          taskMode
                        }
                        key={key}
                        className="cc-group"
                      >
                        <summary>
                          {group.name !== 'All matching sessions' && (
                            <span className="cc-initials" aria-hidden="true">
                              {projectInitials(group.rows[0].project.name)}
                            </span>
                          )}
                          <b>{group.name}</b> · {group.rows.length}{' '}
                          {group.rows.length === 1 ? 'session' : 'sessions'} <SessionCounts rows={group.rows} />
                          <UsageLine rows={group.rows} />
                        </summary>
                        {view === 'Overview' ? (
                          <Overview rows={group.rows} select={select} />
                        ) : taskMode ? (
                          <CommandCenterTasks
                            rows={group.rows}
                            representatives={representatives}
                            filter={taskFilter}
                            select={select}
                            refresh={refresh}
                          />
                        ) : (
                          <SessionColumns
                            rows={group.rows}
                            select={select}
                            columns={columns}
                            showProject={group.name === 'All matching sessions'}
                          />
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
                      ? 'Open sessions by Harness role. Shared tasks appear under each assigned session and count once in Work.'
                      : 'No open assignments match these filters.'}
                  </p>
                  <div className="cc-lanes cc-workload">
                    {roles.map((name) => {
                      const roleJobs = jobs
                        .filter((r) => roleOf(r) === name)
                        .sort((a, b) => Number(b.activity === 'Running') - Number(a.activity === 'Running'));
                      return (
                        roleJobs.length > 0 && (
                          <div key={name}>
                            <h3>
                              {name}{' '}
                              <small>
                                {roleJobs.filter((r) => r.activity === 'Running').length} active ·{' '}
                                {roleJobs.length} open
                              </small>
                            </h3>
                            {roleJobs.map((row) => (
                              <div className="cc-job" key={row.key}>
                                <Card row={row} select={select} variant="job" />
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
              {view === 'Session Map' && (
                <CommandCenterMap
                  visible={visible}
                  records={records}
                  representatives={representatives}
                  select={select}
                />
              )}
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
